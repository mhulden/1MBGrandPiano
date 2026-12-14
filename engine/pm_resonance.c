/* Sympathetic resonance: strings whose dampers are off ring along with what is
 * being played.
 *
 * Every key gets a small bank of resonators at its own partial frequencies. A
 * bank is "open" while its key is held, while the pedal is down, or always if
 * the key has no damper. Open banks are driven by the sound of all *other* keys
 * (a string's own sound is already in its voice). The output is not fed back,
 * so this cannot become unstable.
 *
 * The strings are narrow (under 1 Hz) and change little within a frame, so
 * they run once per frame, inside the engine's spectrum: a string's drive is the
 * projection of the voices' frame on the string's own template (the modes), plus
 * that of the voices' direct sound (attacks, noise, first hops), and the string
 * then adds its template like a mode. A key's own modes are taken out again
 * exactly, from their overlap with its strings (pm_near), and its direct sound
 * by not listening to it while the key's attack is still in that window. */
#include <math.h>
#include <stdlib.h>
#include <string.h>
#include "pm_internal.h"

#define PI 3.14159265358979323846
#define COUPLING 1.2            /* 1/s; sets how loud the resonance is (by ear, against a real grand) */
#define SIGMA_G3 0.35           /* 1/s; decay of an open string at G3, rising with the square root */
#define MIN_SIGMA 0.25          /* ... of its frequency, within these limits */
#define MAX_SIGMA 2.0
#define QUIET 1e-6f             /* a bank below this and not driven is switched off */

/* ---- load time: choose the partials of every key ------------------------- */
typedef struct { double f, sigma, aL, aR, amp; } partial;

static int by_amp(const void *a, const void *b)
{
    double d = ((const partial *)b)->amp - ((const partial *)a)->amp;
    return d > 0 ? 1 : d < 0 ? -1 : 0;
}

/* overlap of templates t (from bin tb) and u (from ub), u conjugated; with mirror,
 * t's image at minus its frequency (conjugated) instead of t */
static void overlap(const float *t, int tb, const float *u, int ub, int mirror, float *re, float *im)
{
    double sr = 0, si = 0;
    for (int j = 0; j < PM_TAPS; j++) {
        int at = (mirror ? -(tb + j) : tb + j) - ub;
        if (at < 0 || at >= PM_TAPS) continue;
        double ar = t[2 * j], ai = mirror ? -t[2 * j + 1] : t[2 * j + 1];
        double br = u[2 * at], bi = -u[2 * at + 1];
        sr += ar * br - ai * bi;
        si += ar * bi + ai * br;
    }
    *re = (float)sr;
    *im = (float)si;
}

/* the modes of program p that reach the strings of bank b */
static int find_near(pm_program *p, const pm_bank *b)
{
    int count = 0;
    for (int pass = 0; pass < 2; pass++) {
        count = 0;
        for (int k = 0; k < b->n; k++) {
            p->near_start[k] = count;
            for (int j = 0; j < p->n; j++) {
                int apart = p->bin[j] - b->bin[k];
                if ((apart >= PM_TAPS || apart <= -PM_TAPS) && p->bin[j] + b->bin[k] > 0) continue;
                pm_near x = { j, 0, 0, 0, 0 };
                overlap(p->tap + 2 * PM_TAPS * j, p->bin[j], b->tap[k], b->bin[k], 0, &x.c_re, &x.c_im);
                overlap(p->tap + 2 * PM_TAPS * j, p->bin[j], b->tap[k], b->bin[k], 1, &x.m_re, &x.m_im);
                if (x.c_re == 0 && x.c_im == 0 && x.m_re == 0 && x.m_im == 0) continue;
                if (pass) p->near[count] = x;
                count++;
            }
        }
        for (int k = b->n; k <= PM_PARTIALS; k++) p->near_start[k] = count;
        if (!pass && !(p->near = malloc(sizeof *p->near * (size_t)(count + 1)))) return 0;
    }
    return 1;
}

int pm_resonance_build(pm_model *m)
{
    double power = 0;                           /* sum of the kernel squared */
    for (int n = 0; n < PM_FFT; n++) power += (double)m->window[n] * m->window[n];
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

        /* partials in the order of their strongest modes; each string is tuned to the mode
         * of its partial that carries the most energy (the strongest is often a short-lived
         * one, a little off the pitch that rings on) */
        double spacing = 0.4 * 440.0 * pow(2.0, (key - 69) / 12.0);
        spacing = spacing < 7 ? 7 : spacing > 80 ? 80 : spacing;
        pm_bank *b = &m->bank[key];
        for (int i = 0; i < n && b->n < PM_PARTIALS; i++) {
            if (all[i].amp < 0.01 * all[0].amp) break;          /* below -40 dB */
            int k = 0;
            while (k < b->n && fabs(all[i].f - b->freq[k]) >= spacing) k++;
            if (k < b->n) continue;
            double tune = all[i].f, most = 0, reach = fmin(spacing, 0.015 * all[i].f);
            for (int j = 0; j < n; j++) {
                double energy = all[j].amp * all[j].amp / all[j].sigma;
                if (fabs(all[j].f - all[i].f) < reach && energy > most) { most = energy; tune = all[j].f; }
            }
            /* not the decay of the struck note's mode: its strongest is the fast prompt sound,
             * and an undamped string rings far longer */
            double sigma = SIGMA_G3 * sqrt(tune / 196);
            sigma = sigma < MIN_SIGMA ? MIN_SIGMA : sigma > MAX_SIGMA ? MAX_SIGMA : sigma;
            double r = exp(-sigma / m->rate), w = 2 * PI * tune / m->rate;
            double couple = COUPLING / m->rate * sqrt(all[i].amp / all[0].amp);
            b->freq[b->n] = (float)tune;
            b->hr[b->n] = (float)(pow(r, PM_HOP) * cos(w * PM_HOP));
            b->hi[b->n] = (float)(pow(r, PM_HOP) * sin(w * PM_HOP));
            b->couple[b->n] = (float)(couple * PM_HOP * PM_FFT / power);
            b->late_re[b->n] = (float)(cos(3 * PM_HOP * w) / PM_FFT);
            b->late_im[b->n] = (float)(sin(3 * PM_HOP * w) / PM_FFT);
            b->outL[b->n] = (float)(all[i].aL / all[i].amp);
            b->outR[b->n] = (float)(all[i].aR / all[i].amp);
            b->bin[b->n] = pm_spectral_taps(tune / m->rate, sigma / m->rate, b->tap[b->n]);
            b->n++;
        }
        free(all);
        for (int l = 0; l < m->n_layers; l++)
            if (m->program[key][l].sample && !find_near(&m->program[key][l], b)) return 0;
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

/* One frame of one key's bank. `mono` and `heard` are the spectra (complex pairs from
 * bin -PM_TAPS) of the voices' frame and of their direct sound; `direct` says whether
 * this key may listen to the latter. Adds the strings, `gain` times, to yr and yi. */
void pm_resonance_frame(const pm_model *m, pm_resonance *res, int key, float open, float damping,
                        int direct, float gain, const float *mono, const float *heard, float *yr, float *yi)
{
    const pm_bank *b = &m->bank[key];
    if (!b->n || (open <= 0 && !res->ringing[key])) return;
    float shrink = expf(-damping * PM_HOP / (float)m->rate), level = 0;
    for (int k = 0; k < b->n; k++) {
        const float *t = b->tap[k];
        const float *x = mono + 2 * (b->bin[k] + PM_TAPS), *h = heard + 2 * (b->bin[k] + PM_TAPS);
        float dr = -res->own_re[key][k], di = -res->own_im[key][k], hr = 0, hi = 0;
        for (int j = 0; j < PM_TAPS; j++) {     /* projections on the string's template */
            dr += x[2 * j] * t[2 * j] + x[2 * j + 1] * t[2 * j + 1];
            di += x[2 * j + 1] * t[2 * j] - x[2 * j] * t[2 * j + 1];
            hr += h[2 * j] * t[2 * j] + h[2 * j + 1] * t[2 * j + 1];
            hi += h[2 * j + 1] * t[2 * j] - h[2 * j] * t[2 * j + 1];
        }
        if (direct) {
            dr += hr * b->late_re[k] - hi * b->late_im[k];
            di += hr * b->late_im[k] + hi * b->late_re[k];
        }
        /* the string as it was at the frame start goes into the spectrum ... */
        float zr = res->re[key][k], zi = res->im[key][k];
        float pr = 0.5f * gain * b->outL[k], pi_ = 0.5f * gain * b->outR[k];    /* P = Q, real outputs */
        pm_add_template(yr, yi, t, b->bin[k], pr * zr - pi_ * zi, pr * zi + pi_ * zr,
                        pr * zr + pi_ * zi, pi_ * zr - pr * zi);
        /* ... and takes this frame's drive */
        float sr = shrink * b->hr[k], si = shrink * b->hi[k], c = open * b->couple[k];
        float nr = zr * sr - zi * si + c * dr, ni = zr * si + zi * sr + c * di;
        res->re[key][k] = nr;
        res->im[key][k] = ni;
        level = fmaxf(level, fabsf(nr) + fabsf(ni));
    }
    res->ringing[key] = level > QUIET;
    if (!res->ringing[key]) {                   /* also keeps denormals out */
        memset(res->re[key], 0, sizeof res->re[key]);
        memset(res->im[key], 0, sizeof res->im[key]);
    }
}
