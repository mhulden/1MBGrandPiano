/* Abuse the engine the way a plugin host might; meant to run under sanitizers
 * (`make check`). Usage: pm_stress MODEL */
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include "pianomodel.h"

#define MAX_FRAMES 4096

static unsigned rnd(unsigned n)
{
    static unsigned s = 1;
    s = s * 1103515245u + 12345u;
    return (s >> 8) % n;
}

static int is_bad(float x) { return !(x > -100.0f && x < 100.0f); }     /* also catches NaN */

int main(int argc, char **argv)
{
    if (argc < 2) return 2;
    FILE *f = fopen(argv[1], "rb");
    if (!f) return 2;
    fseek(f, 0, SEEK_END);
    long size = ftell(f);
    fseek(f, 0, SEEK_SET);
    unsigned char *data = malloc((size_t)size);
    if (!data || fread(data, 1, (size_t)size, f) != (size_t)size) return 2;
    fclose(f);

    static float l[MAX_FRAMES], r[MAX_FRAMES];
    const double rates[] = { 22050, 44100, 48000, 96000 };
    char err[100];
    for (int k = 0; k < 4; k++) {
        pm_model *m = pm_model_load(data, (size_t)size, rates[k], err, sizeof err);
        if (!m) { printf("load failed at %g Hz: %s\n", rates[k], err); return 1; }
        pm_engine *a = pm_engine_create(m, 24), *b = pm_engine_create(m, 1);
        if (!a || !b) return 1;
        float peak = 0;
        for (int step = 0; step < 1500; step++) {
            pm_engine *e = rnd(10) ? a : b;
            switch (rnd(12)) {
            case 0: case 1: case 2: case 3: case 4:
                pm_engine_note_on(e, (int)rnd(140) - 6, (int)rnd(140)); break;
            case 5: case 6: pm_engine_note_off(e, (int)rnd(140) - 6); break;
            case 7: pm_engine_sustain(e, rnd(130) / 127.0f); break;
            case 8: if (!rnd(20)) pm_engine_all_notes_off(e); break;
            case 9: if (!rnd(50)) pm_engine_reset(e); break;
            case 10: pm_engine_set_param(e, PM_PARAM_RESONANCE, (float)rnd(2)); break;
            default: break;
            }
            int n = rnd(4) ? (int)rnd(600) : (int)rnd(MAX_FRAMES + 1);
            if (!rnd(8)) n = (int)rnd(3);
            pm_engine_render(a, l, r, n);
            for (int i = 0; i < n; i++) {
                if (is_bad(l[i]) || is_bad(r[i])) { printf("bad sample at %g Hz\n", rates[k]); return 1; }
                peak = fmaxf(peak, fmaxf(fabsf(l[i]), fabsf(r[i])));
            }
            pm_engine_render(b, l, r, n);
            if (pm_engine_active_voices(a) > 24 + 8) { printf("voice limit exceeded\n"); return 1; }
        }
        /* everything released must eventually fall silent */
        pm_engine_all_notes_off(a);
        for (int i = 0; i < (int)(20 * rates[k] / MAX_FRAMES); i++) pm_engine_render(a, l, r, MAX_FRAMES);
        /* the undamped top strings ring longest */
        for (int i = 0; i < (int)(60 * rates[k] / MAX_FRAMES) && !pm_engine_is_silent(a); i++)
            pm_engine_render(a, l, r, MAX_FRAMES);
        printf("%6.0f Hz: peak %.2f, voices left after release %d, %s\n", rates[k], peak,
               pm_engine_active_voices(a), pm_engine_is_silent(a) ? "silent" : "STILL RINGING");
        if (!pm_engine_is_silent(a)) return 1;
        pm_engine_free(a);
        pm_engine_free(b);
        pm_model_free(m);
    }

    /* truncated and corrupted files must be refused or load safely, never crash */
    int refused = 0, trials = 60;
    unsigned char *copy = malloc((size_t)size);
    for (int t = 0; t < trials; t++) {
        for (long i = 0; i < size; i++) copy[i] = data[i];
        size_t n = (size_t)size;
        if (t % 2) n = rnd(t % 4 == 1 ? 200 : (unsigned)size);
        else for (int i = 0; i < 1 + t % 7; i++) copy[rnd(t % 4 ? 3000 : (unsigned)size)] ^= (unsigned char)(1 + rnd(255));
        unsigned char *exact = malloc(n ? n : 1);               /* so that overreads are caught */
        for (size_t i = 0; i < n; i++) exact[i] = copy[i];
        pm_model *m = pm_model_load(exact, n, 44100, err, sizeof err);
        if (m) {
            pm_engine *e = pm_engine_create(m, 4);
            for (int key = 20; e && key < 110; key += 11) {
                pm_engine_note_on(e, key, 100);
                pm_engine_render(e, l, r, 512);
            }
            pm_engine_free(e);
            pm_model_free(m);
        } else refused++;
        free(exact);
    }
    printf("damaged files: %d of %d refused, none crashed\n", refused, trials);
    free(copy);
    free(data);
    return 0;
}
