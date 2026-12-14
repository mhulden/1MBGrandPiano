/* Live player for Linux: ALSA sequencer in, ALSA PCM out.
 *
 *   pm_play MODEL [-d pcm-device] [-m client:port] [-r rate] [-p period] [-n]
 * -n starts with sympathetic resonance off. Connect a keyboard with -m (see `aconnect -l`), or later with aconnect.
 */
#include <alsa/asoundlib.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "pianomodel.h"

static volatile sig_atomic_t quit;
static void on_signal(int s) { (void)s; quit = 1; }

static void handle(pm_engine *e, const snd_seq_event_t *ev)
{
    switch (ev->type) {
    case SND_SEQ_EVENT_NOTEON:  pm_engine_note_on(e, ev->data.note.note, ev->data.note.velocity); break;
    case SND_SEQ_EVENT_NOTEOFF: pm_engine_note_off(e, ev->data.note.note); break;
    case SND_SEQ_EVENT_CONTROLLER:
        if (ev->data.control.param == 64) pm_engine_sustain(e, ev->data.control.value / 127.0f);
        else if (ev->data.control.param == 66) pm_engine_sostenuto(e, ev->data.control.value >= 64);
        else if (ev->data.control.param == 67) pm_engine_soft(e, ev->data.control.value / 127.0f);
        else if (ev->data.control.param == 120) pm_engine_reset(e);
        else if (ev->data.control.param == 123) pm_engine_all_notes_off(e);
        break;
    default: break;
    }
}

int main(int argc, char **argv)
{
    const char *path = NULL, *device = "default", *from = NULL;
    unsigned rate = 48000;
    int period = 128, resonance = 1;
    for (int i = 1; i < argc; i++) {
        if (!strcmp(argv[i], "-d") && i + 1 < argc) device = argv[++i];
        else if (!strcmp(argv[i], "-m") && i + 1 < argc) from = argv[++i];
        else if (!strcmp(argv[i], "-r") && i + 1 < argc) rate = (unsigned)atoi(argv[++i]);
        else if (!strcmp(argv[i], "-p") && i + 1 < argc) period = atoi(argv[++i]);
        else if (!strcmp(argv[i], "-n")) resonance = 0;
        else path = argv[i];
    }
    if (!path || period < 16 || period > 4096) {
        fprintf(stderr, "usage: pm_play MODEL [-d pcm] [-m client:port] [-r rate] [-p period] [-n]\n");
        return 2;
    }

    snd_pcm_t *pcm;
    snd_seq_t *seq;
    int rc = snd_pcm_open(&pcm, device, SND_PCM_STREAM_PLAYBACK, 0);
    if (rc < 0) { fprintf(stderr, "pm_play: %s: %s\n", device, snd_strerror(rc)); return 1; }
    rc = snd_pcm_set_params(pcm, SND_PCM_FORMAT_FLOAT, SND_PCM_ACCESS_RW_INTERLEAVED, 2, rate, 1,
                            (unsigned)(3.0 * period * 1e6 / rate));
    if (rc < 0) { fprintf(stderr, "pm_play: cannot configure %s: %s\n", device, snd_strerror(rc)); return 1; }

    if ((rc = snd_seq_open(&seq, "default", SND_SEQ_OPEN_INPUT, SND_SEQ_NONBLOCK)) < 0) {
        fprintf(stderr, "pm_play: MIDI: %s\n", snd_strerror(rc));
        return 1;
    }
    snd_seq_set_client_name(seq, "pianomodel");
    int port = snd_seq_create_simple_port(seq, "in", SND_SEQ_PORT_CAP_WRITE | SND_SEQ_PORT_CAP_SUBS_WRITE,
                                          SND_SEQ_PORT_TYPE_MIDI_GENERIC | SND_SEQ_PORT_TYPE_SYNTHESIZER);
    if (from) {
        snd_seq_addr_t a;
        if (snd_seq_parse_address(seq, &a, from) < 0 || snd_seq_connect_from(seq, port, a.client, a.port) < 0)
            fprintf(stderr, "pm_play: cannot connect from %s\n", from);
    }

    char err[200];
    pm_model *model = pm_model_load_file(path, rate, err, sizeof err);
    if (!model) { fprintf(stderr, "pm_play: %s\n", err); return 1; }
    pm_engine *engine = pm_engine_create(model, 64);
    if (!engine) return 1;
    pm_engine_set_param(engine, PM_PARAM_RESONANCE, (float)resonance);
    signal(SIGINT, on_signal);
    signal(SIGTERM, on_signal);
    printf("playing on %s at %u Hz, MIDI port %d:%d. Ctrl-C quits.\n",
           device, rate, snd_seq_client_id(seq), port);
    fflush(stdout);

    float left[4096], right[4096], mix[8192];
    while (!quit) {
        snd_seq_event_t *ev;
        while (snd_seq_event_input(seq, &ev) >= 0 && ev) handle(engine, ev);
        pm_engine_render(engine, left, right, period);
        for (int i = 0; i < period; i++) { mix[2 * i] = left[i]; mix[2 * i + 1] = right[i]; }
        snd_pcm_sframes_t n = snd_pcm_writei(pcm, mix, (snd_pcm_uframes_t)period);
        if (n < 0 && snd_pcm_recover(pcm, (int)n, 1) < 0) {
            fprintf(stderr, "pm_play: audio: %s\n", snd_strerror((int)n));
            break;
        }
    }
    snd_pcm_close(pcm);
    snd_seq_close(seq);
    pm_engine_free(engine);
    pm_model_free(model);
    return 0;
}
