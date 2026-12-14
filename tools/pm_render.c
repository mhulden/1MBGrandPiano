/* Offline renderer: a MIDI file, a single note, or a CPU benchmark.
 *
 *   pm_render MODEL song.mid out.wav
 *   pm_render MODEL --note KEY VELOCITY SECONDS out.wav
 *   pm_render MODEL --bench
 * Options (anywhere): --rate HZ  --voices N  --gain X  --noise X  --resonance LEVEL (0 = off)
 */
#define _POSIX_C_SOURCE 200809L
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include "pianomodel.h"

/* ---- 32-bit float stereo WAV --------------------------------------------- */
static void put32(FILE *f, uint32_t v) { for (int i = 0; i < 4; i++) fputc((v >> (8 * i)) & 255, f); }
static void put16(FILE *f, unsigned v) { fputc(v & 255, f); fputc((v >> 8) & 255, f); }

static void wav_header(FILE *f, int rate, uint32_t frames)
{
    fwrite("RIFF", 1, 4, f); put32(f, 36 + frames * 8); fwrite("WAVEfmt ", 1, 8, f);
    put32(f, 16); put16(f, 3); put16(f, 2); put32(f, (uint32_t)rate); put32(f, (uint32_t)rate * 8);
    put16(f, 8); put16(f, 32); fwrite("data", 1, 4, f); put32(f, frames * 8);
}

/* ---- standard MIDI files -------------------------------------------------- */
typedef struct { uint64_t tick; int order; unsigned char status, a, b; uint32_t tempo; double time; } event;

static int by_tick(const void *x, const void *y)
{
    const event *a = x, *b = y;
    if (a->tick != b->tick) return a->tick < b->tick ? -1 : 1;
    return a->order - b->order;
}

static uint32_t be(const unsigned char *p, int n) { uint32_t v = 0; while (n--) v = v << 8 | *p++; return v; }

static uint32_t varlen(const unsigned char **p, const unsigned char *end)
{
    uint32_t v = 0;
    while (*p < end) {
        unsigned char c = *(*p)++;
        v = v << 7 | (c & 127);
        if (!(c & 128)) break;
    }
    return v;
}

/* Note, controller and tempo events of all tracks, with times in seconds. */
static event *read_midi(const char *path, int *count)
{
    FILE *f = fopen(path, "rb");
    if (!f) return NULL;
    fseek(f, 0, SEEK_END);
    long size = ftell(f);
    fseek(f, 0, SEEK_SET);
    unsigned char *d = malloc(size > 14 ? (size_t)size : 14);
    if (!d || size < 14 || fread(d, 1, (size_t)size, f) != (size_t)size || memcmp(d, "MThd", 4)) {
        fclose(f); free(d); return NULL;
    }
    fclose(f);
    int division = (int)be(d + 12, 2);
    event *ev = NULL;
    int n = 0, cap = 0;
    const unsigned char *chunk = d + 8 + be(d + 4, 4), *file_end = d + size;
    while (chunk + 8 <= file_end) {
        uint32_t len = be(chunk + 4, 4);
        const unsigned char *p = chunk + 8;
        const unsigned char *end = len > (size_t)(file_end - p) ? file_end : p + len;
        if (!memcmp(chunk, "MTrk", 4)) {
            uint64_t tick = 0;
            unsigned char running = 0;
            while (p < end) {
                tick += varlen(&p, end);
                if (p >= end) break;
                unsigned char status = *p & 128 ? *p++ : running;
                event e = { tick, n, status, 0, 0, 0, 0 };
                if (status == 0xff) {                       /* meta */
                    if (p >= end) break;
                    unsigned char type = *p++;
                    uint32_t l = varlen(&p, end);
                    if (l > (size_t)(end - p)) break;
                    if (type == 0x51 && l == 3) e.tempo = be(p, 3);
                    p += l;
                    if (!e.tempo) continue;
                } else if (status == 0xf0 || status == 0xf7) {
                    uint32_t l = varlen(&p, end);
                    p += l > (size_t)(end - p) ? (size_t)(end - p) : l;
                    continue;
                } else if (status & 128) {
                    int bytes = (status >> 4) == 12 || (status >> 4) == 13 ? 1 : 2;
                    if (end - p < bytes) break;
                    running = status;
                    e.a = p[0];
                    e.b = bytes > 1 ? p[1] : 0;
                    p += bytes;
                    if ((status >> 4) != 8 && (status >> 4) != 9 && (status >> 4) != 11) continue;
                } else break;
                if (n == cap) {
                    cap = cap ? cap * 2 : 1024;
                    event *grown = realloc(ev, sizeof *ev * (size_t)cap);
                    if (!grown) { free(ev); free(d); return NULL; }
                    ev = grown;
                }
                ev[n++] = e;
            }
        }
        chunk = end;
    }
    free(d);
    if (!n) { free(ev); return NULL; }
    qsort(ev, (size_t)n, sizeof *ev, by_tick);
    double seconds = 0, per_tick;
    uint64_t last = 0;
    if (division & 0x8000) per_tick = 1.0 / ((256 - (division >> 8)) * (division & 255));   /* SMPTE */
    else per_tick = 0.5 / division;                                                        /* 120 bpm */
    for (int i = 0; i < n; i++) {
        seconds += (double)(ev[i].tick - last) * per_tick;
        last = ev[i].tick;
        ev[i].time = seconds;
        if (ev[i].tempo && !(division & 0x8000)) per_tick = ev[i].tempo * 1e-6 / division;
    }
    *count = n;
    return ev;
}

static void send(pm_engine *e, const event *ev)
{
    switch (ev->status >> 4) {
    case 9:  pm_engine_note_on(e, ev->a, ev->b); break;
    case 8:  pm_engine_note_off(e, ev->a); break;
    case 11: if (ev->a == 64) pm_engine_sustain(e, ev->b / 127.0f);
             else if (ev->a == 66) pm_engine_sostenuto(e, ev->b >= 64);
             else if (ev->a == 67) pm_engine_soft(e, ev->b / 127.0f);
             else if (ev->a == 123) pm_engine_all_notes_off(e);
             break;
    }
}

static double now(void)
{
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec + 1e-9 * t.tv_nsec;
}

int main(int argc, char **argv)
{
    int rate = 44100, voices = 64, bench = 0, key = -1, velocity = 0, nargs = 0;
    float gain = -1, noise = -1, resonance = -1;
    double seconds = 0;
    const char *args[3] = { 0 };
    for (int i = 1; i < argc; i++) {
        if (!strcmp(argv[i], "--rate") && i + 1 < argc) rate = atoi(argv[++i]);
        else if (!strcmp(argv[i], "--voices") && i + 1 < argc) voices = atoi(argv[++i]);
        else if (!strcmp(argv[i], "--gain") && i + 1 < argc) gain = (float)atof(argv[++i]);
        else if (!strcmp(argv[i], "--noise") && i + 1 < argc) noise = (float)atof(argv[++i]);
        else if (!strcmp(argv[i], "--resonance") && i + 1 < argc) resonance = (float)atof(argv[++i]);
        else if (!strcmp(argv[i], "--bench")) bench = 1;
        else if (!strcmp(argv[i], "--note") && i + 3 < argc) {
            key = atoi(argv[++i]); velocity = atoi(argv[++i]); seconds = atof(argv[++i]);
        } else if (nargs < 3) args[nargs++] = argv[i];
    }
    const char *out_path = key >= 0 ? args[1] : args[2];
    if (!args[0] || (!bench && !out_path)) {
        fprintf(stderr, "usage: pm_render MODEL (song.mid out.wav | --note KEY VEL SECONDS out.wav | --bench)\n");
        return 2;
    }

    char err[200];
    double t0 = now();
    pm_model *model = pm_model_load_file(args[0], rate, err, sizeof err);
    if (!model) { fprintf(stderr, "pm_render: %s\n", err); return 1; }
    double load = now() - t0;
    pm_engine *e = pm_engine_create(model, voices);
    if (!e) { fprintf(stderr, "pm_render: out of memory\n"); return 1; }
    if (gain >= 0) pm_engine_set_param(e, PM_PARAM_GAIN, gain);
    if (noise >= 0) pm_engine_set_param(e, PM_PARAM_NOISE, noise);
    if (resonance >= 0) {
        pm_engine_set_param(e, PM_PARAM_RESONANCE, resonance > 0);
        pm_engine_set_param(e, PM_PARAM_RESONANCE_LEVEL, resonance);
    }
    float l[256], r[256];

    if (bench) {                                    /* hold `voices` notes, time the first 2 s */
        printf("model loaded in %.2f s\n", load);
        for (int n = 16; n <= voices; n *= 2) {
            pm_engine_reset(e);
            pm_engine_sustain(e, 1);                /* all strings open: resonance at its busiest */
            for (int i = 0; i < n; i++) pm_engine_note_on(e, 33 + (i * 7) % 63, 100);
            double worst = 0, total = 0;
            int blocks = 2 * rate / 256;
            for (int b = 0; b < blocks; b++) {
                double a = now();
                pm_engine_render(e, l, r, 256);
                double d = now() - a;
                total += d;
                if (d > worst) worst = d;
            }
            double budget = 256.0 / rate;
            printf("%4d voices: %5.1f %% of one core on average, worst block %5.1f %%\n",
                   n, 100 * total / (blocks * budget), 100 * worst / budget);
        }
        pm_engine_free(e);
        pm_model_free(model);
        return 0;
    }

    int n_events = 0;
    event *ev = NULL;
    event single[2] = { { 0, 0, 0x90, (unsigned char)key, (unsigned char)velocity, 0, 0 },
                        { 0, 1, 0x80, (unsigned char)key, 0, 0, seconds } };
    if (key >= 0) { ev = single; n_events = 2; }
    else if (!(ev = read_midi(args[1], &n_events))) { fprintf(stderr, "pm_render: cannot read %s\n", args[1]); return 1; }

    FILE *f = fopen(out_path, "wb");
    if (!f) { perror(out_path); return 1; }
    wav_header(f, rate, 0);
    uint64_t done = 0;
    float peak = 0;
    double start = now(), end_time = ev[n_events - 1].time;
    for (int i = 0;;) {
        while (i < n_events && ev[i].time * rate <= (double)done + 0.5) send(e, &ev[i++]);
        int n = 256;
        if (i < n_events) {                         /* stop exactly at the next event */
            double until = ev[i].time * rate - (double)done;
            if (until < n) n = until < 1 ? 1 : (int)(until + 0.5);
        } else {
            if (key >= 0) break;                    /* a single note ends where asked */
            if (done > (uint64_t)((end_time + 10) * rate)) break;
            if (pm_engine_is_silent(e)) break;
        }
        pm_engine_render(e, l, r, n);
        for (int k = 0; k < n; k++) {
            fwrite(&l[k], 4, 1, f);
            fwrite(&r[k], 4, 1, f);
            peak = fmaxf(peak, fmaxf(fabsf(l[k]), fabsf(r[k])));
        }
        done += (uint64_t)n;
    }
    double used = now() - start;
    fseek(f, 0, SEEK_SET);
    wav_header(f, rate, (uint32_t)done);
    fclose(f);
    printf("%s: %.1f s of audio in %.2f s, peak %.2f%s\n", out_path, (double)done / rate, used, peak,
           peak > 1 ? "  (above full scale, lower --gain)" : "");
    if (ev != single) free(ev);
    pm_engine_free(e);
    pm_model_free(model);
    return 0;
}
