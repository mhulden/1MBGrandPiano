/* Sympathetic resonance: strings whose dampers are off ring along with what is
 * being played.
 *
 * Every key gets a small bank of resonators at its own partial frequencies. A
 * bank is "open" while its key is held, while the pedal is down, or always if
 * the key has no damper. Open banks are driven by the sound of all *other* keys
 * (a string's own sound is already in its voice). The output is not fed back,
 * so this cannot become unstable. */
#include <math.h>
#include <stdlib.h>
#include <string.h>
#include "pm_internal.h"

#define PI 3.14159265358979323846
#define COUPLING 0.6            /* 1/s; sets how loud the resonance is (by ear, not measured) */
#define MIN_SIGMA 0.25          /* 1/s; limits how sharp and long a string can ring */
#define MAX_SIGMA 8.0
#define QUIET 1e-6f             /* a bank below this and not driven is switched off */

/* ---- load time: choose the partials of every key ------------------------- */
typedef struct { double f, sigma, aL, aR, amp; } partial;

static int by_amp(const void *a, const void *b)
{
    double d = ((const partial *)b)->amp - ((const partial *)a)->amp;
    return d > 0 ? 1 : d < 0 ? -1 : 0;
}

int pm_resonance_build(pm_model *m)
{
    for (int key = 0; key < PM_KEYS; key++) {
        const pm_program *p = NULL;
        for (int l = m->n_layers - 2; l >= 0 && !p; l--)       /* a medium-loud layer */
            if (m->program[key][l].sample) p = &m->program[key][l];
        for (int l = 0; l < m->n_layers && !p; l++)
            if (m->program[key][l].sample) p = &m->program[key][l];
        if (!p) continue;

        const pm_sample *s = p->sample;
        partial *all = malloc(sizeof *all * (size_t)(s->n_modes + 1));
        if (!all) return 0;
        int n = 0;
        for (int i = 0; i < s->n_modes; i++) {
            double f = s->freq[i] * p->ratio;
            if (f >= 0.45 * m->rate) continue;
            partial *q = &all[n++];
            q->f = f;
            q->sigma = s->sigma[i] * p->ratio;
            q->aL = hypot(s->aL_re[i], s->aL_im[i]);
            q->aR = hypot(s->aR_re[i], s->aR_im[i]);
            q->amp = hypot(q->aL, q->aR);
        }
        qsort(all, (size_t)n, sizeof *all, by_amp);

        /* the strongest mode of each partial, strongest partials first */
        double spacing = 0.4 * 440.0 * pow(2.0, (key - 69) / 12.0);
        spacing = spacing < 7 ? 7 : spacing > 80 ? 80 : spacing;
        pm_bank *b = &m->bank[key];
        for (int i = 0; i < n && b->n < PM_PARTIALS; i++) {
            if (all[i].amp < 0.01 * all[0].amp) break;          /* below -40 dB */
            int k = 0;
            while (k < b->n && fabs(all[i].f - b->freq[k]) >= spacing) k++;
            if (k < b->n) continue;
            double sigma = all[i].sigma < MIN_SIGMA ? MIN_SIGMA
                         : all[i].sigma > MAX_SIGMA ? MAX_SIGMA : all[i].sigma;
            double r = exp(-sigma / m->rate), w = 2 * PI * all[i].f / m->rate;
            double couple = COUPLING / m->rate * sqrt(all[i].amp / all[0].amp);
            b->freq[b->n] = (float)all[i].f;
            b->cr[b->n] = (float)(r * cos(w));
            b->ci[b->n] = (float)(r * sin(w));
            b->in[b->n] = (float)couple;
            b->outL[b->n] = (float)(all[i].aL / all[i].amp);
            b->outR[b->n] = (float)(all[i].aR / all[i].amp);
            b->n++;
        }
        free(all);
    }
    return 1;
}

/* ---- audio thread -------------------------------------------------------- */
void pm_resonance_clear(pm_resonance *res)
{
    memset(res->re, 0, sizeof res->re);
    memset(res->im, 0, sizeof res->im);
    memset(res->ringing, 0, sizeof res->ringing);
}

/* Drive one key's bank for `frames` samples and add its sound to left/right.
 * `open` is how far the damper is lifted (0..1), `damping` the extra decay rate. */
void pm_resonance_key(const pm_model *m, pm_resonance *res, int key, const float *drive,
                      float open, float damping, float *left, float *right, int frames)
{
    const pm_bank *b = &m->bank[key];
    if (!b->n || (open <= 0 && !res->ringing[key])) return;
    float shrink = expf(-damping / (float)m->rate);
    float accL[PM_BLOCK][PM_LANES], accR[PM_BLOCK][PM_LANES], u[PM_BLOCK];
    memset(accL, 0, sizeof(accL[0]) * (size_t)frames);
    memset(accR, 0, sizeof(accR[0]) * (size_t)frames);
    for (int n = 0; n < frames; n++) u[n] = open * drive[n];

    float level = 0;
    for (int g = 0; g < PM_PARTIALS; g += PM_LANES) {
        if (g >= b->n) break;
        float re[PM_LANES], im[PM_LANES], cr[PM_LANES], ci[PM_LANES];
        float in[PM_LANES], ol[PM_LANES], orr[PM_LANES];
        memcpy(re, res->re[key] + g, sizeof re);
        memcpy(im, res->im[key] + g, sizeof im);
        for (int k = 0; k < PM_LANES; k++) { cr[k] = shrink * b->cr[g + k]; ci[k] = shrink * b->ci[g + k]; }
        memcpy(in, b->in + g, sizeof in);
        memcpy(ol, b->outL + g, sizeof ol);
        memcpy(orr, b->outR + g, sizeof orr);
        for (int n = 0; n < frames; n++) {
            #pragma omp simd
            for (int k = 0; k < PM_LANES; k++) {
                float x = re[k] * cr[k] - im[k] * ci[k] + in[k] * u[n];
                im[k] = re[k] * ci[k] + im[k] * cr[k];
                re[k] = x;
                accL[n][k] += ol[k] * x;
                accR[n][k] += orr[k] * x;
            }
        }
        memcpy(res->re[key] + g, re, sizeof re);
        memcpy(res->im[key] + g, im, sizeof im);
        for (int k = 0; k < PM_LANES; k++) level = fmaxf(level, fabsf(re[k]) + fabsf(im[k]));
    }
    for (int n = 0; n < frames; n++) {
        float l = 0, r = 0;
        for (int k = 0; k < PM_LANES; k++) { l += accL[n][k]; r += accR[n][k]; }
        left[n] += l;
        right[n] += r;
    }
    res->ringing[key] = level > QUIET;
    if (!res->ringing[key]) {                   /* also keeps denormals out */
        memset(res->re[key], 0, sizeof res->re[key]);
        memset(res->im[key], 0, sizeof res->im[key]);
    }
}
