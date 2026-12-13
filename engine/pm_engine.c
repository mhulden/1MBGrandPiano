/* The playing engine: voices and rendering. Nothing here allocates after
 * pm_engine_create. */
#include <math.h>
#include <stdlib.h>
#include <string.h>
#include "pm_internal.h"

#define PI 3.14159265358979323846
#define SPARE_VOICES 8              /* room for stolen voices to fade out */
#define ATTACK_S 0.1                /* length of the stored attack (export.py) */
#define NOISE_FADE_S 0.06           /* ... noise fades in over its last 40 ms */
#define TAIL_S 2.0                  /* fade after the end of the recording */
#define RAMP_S 0.002                /* mode fade-in */
#define SWITCH_S 0.05               /* fade when resonance is switched on or off */

typedef struct {
    int active, key, key_down, stolen;
    const pm_program *near_prog;
    const pm_program *lo, *hi;      /* for the noise levels */
    float t;                        /* velocity position between lo and hi */
    long age;                       /* samples since note on */
    int n_modes;                    /* live modes, a multiple of PM_LANES */
    float *re, *im;                 /* phasors */
    float *aL_re, *aL_im, *aR_re, *aR_im;
    float gain;                     /* velocity gain */
    float attack_gain;
    float env;                      /* damper / steal envelope */
    float kill_rate;                /* 1/s, retrigger or steal */
    float level;                    /* peak of the last block */
    uint32_t noise_pos[2];
    float noise_amp[2][PM_MAX_BANDS];
    int lowpass;
    float b0, a1, a2, z1[2], z2[2]; /* soft-layer low-pass */
    float *ola[4];                  /* spectral frames: left and right ready, left and right tails */
    int hop_pos;                    /* next ready sample */
    float *mem;
} voice;

struct pm_engine {
    const pm_model *m;
    int max_voices, n_voices;
    float pedal;
    float param[PM_PARAM_COUNT];
    uint32_t rng;
    voice *v;
    pm_resonance res;
    float res_gain;                 /* follows the switch and level without clicks */
    char held[PM_KEYS];             /* key physically down */
    char has_own[PM_KEYS];          /* this block: the key has voices ... */
    float own[PM_KEYS][PM_BLOCK];   /* ... and this is their mono sum */
    float bus[PM_BLOCK];            /* all voices, what drives the open strings */
    float fft_re[PM_FFT + 2 * PM_TAPS], fft_im[PM_FFT + 2 * PM_TAPS];  /* bins -PM_TAPS ... */
};

pm_engine *pm_engine_create(const pm_model *m, int max_voices)
{
    if (!m || max_voices < 1 || max_voices > 1024) return NULL;
    pm_engine *e = calloc(1, sizeof *e);
    if (!e) return NULL;
    e->m = m;
    e->max_voices = max_voices;
    e->n_voices = max_voices + SPARE_VOICES;
    e->rng = 0x9e3779b9u;
    e->param[PM_PARAM_GAIN] = 0.35f;
    e->param[PM_PARAM_NOISE] = 1;
    e->param[PM_PARAM_ATTACK] = 1;
    e->param[PM_PARAM_DAMPER] = 1;
    e->param[PM_PARAM_VEL_CURVE] = 2;
    e->param[PM_PARAM_RESONANCE] = 1;
    e->param[PM_PARAM_RESONANCE_LEVEL] = 1;
    e->res_gain = 1;
    e->v = calloc((size_t)e->n_voices, sizeof *e->v);
    if (!e->v) goto fail;
    for (int i = 0; i < e->n_voices; i++) {
        voice *v = &e->v[i];
        size_t n = (size_t)m->max_padded;
        v->mem = calloc(6 * n + 4 * PM_HOP, sizeof *v->mem);
        if (!v->mem) goto fail;
        v->re = v->mem;           v->im = v->mem + n;
        v->aL_re = v->mem + 2 * n; v->aL_im = v->mem + 3 * n;
        v->aR_re = v->mem + 4 * n; v->aR_im = v->mem + 5 * n;
        for (int c = 0; c < 4; c++) v->ola[c] = v->mem + 6 * n + c * PM_HOP;
    }
    return e;
fail:
    pm_engine_free(e);
    return NULL;
}

void pm_engine_free(pm_engine *e)
{
    if (!e) return;
    for (int i = 0; e->v && i < e->n_voices; i++) free(e->v[i].mem);
    free(e->v);
    free(e);
}

static uint32_t next_random(pm_engine *e)
{
    uint32_t x = e->rng;
    x ^= x << 13; x ^= x >> 17; x ^= x << 5;
    return e->rng = x;
}

/* ---- spectral synthesis of the modes ---------------------------------------- */

/* In-place inverse FFT of length PM_FFT, unscaled; the output is in bit-reversed
 * order (model->bitrev), which the overlap-add reads through. */
static void inverse_fft(float *restrict re, float *restrict im, const pm_model *m)
{
    for (int h = PM_FFT / 2; h >= 1; h >>= 1) {
        const float *wr = m->twiddle[0] + h - 1, *wi = m->twiddle[1] + h - 1;
        for (int i = 0; i < PM_FFT; i += 2 * h) {
            float *ar = re + i, *ai = im + i, *br = re + i + h, *bi = im + i + h;
            #pragma omp simd
            for (int k = 0; k < h; k++) {
                float dr = ar[k] - br[k], di = ai[k] - bi[k];
                ar[k] += br[k]; ai[k] += bi[k];
                br[k] = dr * wr[k] - di * wi[k];
                bi[k] = dr * wi[k] + di * wr[k];
            }
        }
    }
}

/* The next frame of a voice's modes. Left + i right is P u + Q conj(u) for a mode
 * with phasor u, P = (aL + i aR) / 2 and Q = (conj aL + i conj aR) / 2, so each mode
 * adds its template T scaled by P u at its frequency, and conj(T) scaled by Q conj(u)
 * at minus its frequency. Then the phasors move on by one hop. */
static void spectral_frame(pm_engine *e, voice *v)
{
    const pm_model *m = e->m;
    const pm_program *p = v->near_prog;
    float *yr = e->fft_re + PM_TAPS, *yi = e->fft_im + PM_TAPS;
    memset(e->fft_re, 0, sizeof e->fft_re);
    memset(e->fft_im, 0, sizeof e->fft_im);
    int live = v->n_modes < p->n ? v->n_modes : p->n;
    for (int k = 0; k < live; k++) {
        float zr = v->re[k], zi = v->im[k];
        float p_re = 0.5f * (v->aL_re[k] - v->aR_im[k]), p_im = 0.5f * (v->aL_im[k] + v->aR_re[k]);
        float q_re = 0.5f * (v->aL_re[k] + v->aR_im[k]), q_im = 0.5f * (v->aR_re[k] - v->aL_im[k]);
        float ar = p_re * zr - p_im * zi, ai = p_re * zi + p_im * zr;    /* P u */
        float br = q_re * zr + q_im * zi, bi = q_im * zr - q_re * zi;    /* Q conj(u) */
        const float *t = p->tap + 2 * PM_TAPS * k;
        float *ur = yr + p->bin[k], *ui = yi + p->bin[k];               /* + frequency */
        float *dr = yr + PM_FFT - p->bin[k], *di = yi + PM_FFT - p->bin[k];   /* - frequency */
        #pragma omp simd
        for (int j = 0; j < PM_TAPS; j++) {
            float tr = t[2 * j], ti = t[2 * j + 1];
            ur[j] += ar * tr - ai * ti;
            ui[j] += ar * ti + ai * tr;
            dr[-j] += br * tr + bi * ti;
            di[-j] += bi * tr - br * ti;
        }
        v->re[k] = zr * p->hr[k] - zi * p->hi[k];
        v->im[k] = zr * p->hi[k] + zi * p->hr[k];
    }
    for (int j = 1; j <= PM_TAPS; j++) {        /* bins written past either end wrap round */
        yr[PM_FFT - j] += yr[-j]; yi[PM_FFT - j] += yi[-j];
        yr[j - 1] += yr[PM_FFT + j - 1]; yi[j - 1] += yi[PM_FFT + j - 1];
    }
    inverse_fft(yr, yi, m);
    const short *at = m->bitrev;
    for (int n = 0; n < PM_HOP; n++) {          /* overlap-add the middle half */
        v->ola[0][n] = v->ola[2][n] + m->shape[n] * yr[at[PM_HOP + n]];
        v->ola[1][n] = v->ola[3][n] + m->shape[n] * yi[at[PM_HOP + n]];
        v->ola[2][n] = m->shape[PM_HOP + n] * yr[at[2 * PM_HOP + n]];
        v->ola[3][n] = m->shape[PM_HOP + n] * yi[at[2 * PM_HOP + n]];
    }
}

static void render_spectral(pm_engine *e, voice *v, float *left, float *right, int frames)
{
    for (int done = 0; done < frames; ) {
        if (v->hop_pos == PM_HOP) {
            spectral_frame(e, v);
            v->hop_pos = 0;
        }
        int n = frames - done < PM_HOP - v->hop_pos ? frames - done : PM_HOP - v->hop_pos;
        memcpy(left + done, v->ola[0] + v->hop_pos, sizeof *left * (size_t)n);
        memcpy(right + done, v->ola[1] + v->hop_pos, sizeof *right * (size_t)n);
        v->hop_pos += n;
        done += n;
    }
}

/* ---- events -------------------------------------------------------------- */
static voice *allocate(pm_engine *e)
{
    int sounding = 0;
    voice *quietest = NULL, *fading = NULL, *free_voice = NULL;
    float best = 0, best_fading = 0;
    for (int i = 0; i < e->n_voices; i++) {
        voice *v = &e->v[i];
        if (!v->active) { free_voice = v; continue; }
        if (v->stolen) {
            if (!fading || v->level < best_fading) { fading = v; best_fading = v->level; }
            continue;
        }
        sounding++;
        float score = v->level * (v->key_down ? 1.0f : 0.25f);     /* prefer released */
        if (!quietest || score < best) { quietest = v; best = score; }
    }
    if (sounding >= e->max_voices && quietest) {
        quietest->stolen = 1;
        quietest->kill_rate = 6.9f / 0.01f;
    }
    if (free_voice) return free_voice;
    return fading ? fading : quietest;
}

void pm_engine_note_on(pm_engine *e, int key, int velocity)
{
    const pm_model *m = e->m;
    if (key < 0 || key >= PM_KEYS) return;
    if (velocity <= 0) { pm_engine_note_off(e, key); return; }
    if (velocity > 127) velocity = 127;

    const pm_program *have[PM_MAX_LAYERS];
    float centre[PM_MAX_LAYERS];
    int layer[PM_MAX_LAYERS], n = 0;
    for (int l = 0; l < m->n_layers; l++)
        if (m->program[key][l].sample) {
            have[n] = &m->program[key][l]; centre[n] = have[n]->velocity; layer[n] = l; n++;
        }
    if (!n) return;
    e->held[key] = 1;

    /* the two layers around this velocity, and where we are between them */
    int i = 0;
    while (i + 2 < n && velocity > centre[i + 1]) i++;
    const pm_program *lo = have[i], *hi = n > 1 ? have[i + 1] : have[i];
    float t = 0;
    if (n > 1) t = (velocity - centre[i]) / (centre[i + 1] - centre[i]);
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    int upper = t >= 0.5f;
    const pm_program *p = upper ? hi : lo;
    const float *gain_db = upper ? p->gain_down : p->gain_up;
    float w = upper ? 1 - t : t;
    if (n > 1 && layer[i + 1] != layer[i] + 1) w = 0;       /* no gains across a gap */

    for (int k = 0; k < e->n_voices; k++) {                 /* re-struck string */
        voice *o = &e->v[k];
        if (o->active && o->key == key && !o->stolen) { o->kill_rate = 6.9f / 0.5f; o->key_down = 0; }
    }
    voice *v = allocate(e);
    if (!v) return;

    v->active = 1; v->key = key; v->key_down = 1; v->stolen = 0;
    v->near_prog = p; v->lo = lo; v->hi = hi; v->t = t;
    v->age = 0;
    v->n_modes = p->padded;
    v->gain = powf(velocity / 127.0f, e->param[PM_PARAM_VEL_CURVE]);
    if (m->recorded_dynamics)       /* the takes already follow (velocity/127)^2 */
        v->gain /= powf(powf(lo->velocity, 1 - t) * powf(hi->velocity, t) / 127.0f, 2);
    v->env = 1; v->kill_rate = 0; v->level = v->gain;
    float before = 0, after = 0;
    for (int k = 0; k < p->padded; k++) {
        float g = powf(10.0f, w * gain_db[k] / 20.0f);
        v->re[k] = p->z0_re[k]; v->im[k] = p->z0_im[k];
        v->aL_re[k] = g * p->aL_re[k]; v->aL_im[k] = g * p->aL_im[k];
        v->aR_re[k] = g * p->aR_re[k]; v->aR_im[k] = g * p->aR_im[k];
        if (k < p->n) {
            float a2 = p->aL_re[k] * p->aL_re[k] + p->aL_im[k] * p->aL_im[k]
                     + p->aR_re[k] * p->aR_re[k] + p->aR_im[k] * p->aR_im[k];
            float per_sample = 1.0f - (p->cr[k] * p->cr[k] + p->ci[k] * p->ci[k]);  /* ~2 sigma/rate */
            float energy = a2 / (per_sample > 1e-9f ? per_sample : 1e-9f);
            before += energy;
            after += g * g * energy;
        }
    }
    v->attack_gain = before > 0 ? sqrtf(after / before) : 1;
    spectral_frame(e, v);           /* frame 0, for the second half of its window, ... */
    memcpy(v->re, p->z0_re, sizeof *v->re * (size_t)p->padded);
    memcpy(v->im, p->z0_im, sizeof *v->im * (size_t)p->padded);
    v->hop_pos = PM_HOP;            /* ... while render_modes plays the first hop */
    v->noise_pos[0] = next_random(e);
    v->noise_pos[1] = next_random(e);
    memset(v->noise_amp, 0, sizeof v->noise_amp);

    /* the SFZ low-passes its softest layer; open the filter gradually instead of switching */
    v->lowpass = !m->recorded_dynamics && velocity < m->centre[0];
    if (v->lowpass) {
        float x = (velocity - 30) / (m->centre[0] - 30);
        x = x < 0 ? 0 : x > 1 ? 1 : x;
        double fc = fmin(1000.0 * pow(16.0, x), 0.45 * m->rate);
        double w0 = 2 * PI * fc / m->rate, alpha = sin(w0) / sqrt(2.0), a0 = 1 + alpha;
        v->b0 = (float)((1 - cos(w0)) / 2 / a0);
        v->a1 = (float)(-2 * cos(w0) / a0);
        v->a2 = (float)((1 - alpha) / a0);
        v->z1[0] = v->z1[1] = v->z2[0] = v->z2[1] = 0;
    }
}

void pm_engine_note_off(pm_engine *e, int key)
{
    if (key >= 0 && key < PM_KEYS) e->held[key] = 0;
    for (int i = 0; i < e->n_voices; i++)
        if (e->v[i].active && e->v[i].key == key) e->v[i].key_down = 0;
}

void pm_engine_sustain(pm_engine *e, float amount)
{
    e->pedal = amount < 0 ? 0 : amount > 1 ? 1 : amount;
}

void pm_engine_all_notes_off(pm_engine *e)
{
    e->pedal = 0;
    memset(e->held, 0, sizeof e->held);
    for (int i = 0; i < e->n_voices; i++) e->v[i].key_down = 0;
}

void pm_engine_reset(pm_engine *e)
{
    e->pedal = 0;
    memset(e->held, 0, sizeof e->held);
    for (int i = 0; i < e->n_voices; i++) e->v[i].active = 0;
    pm_resonance_clear(&e->res);
}

void pm_engine_set_param(pm_engine *e, pm_param p, float value)
{
    if ((unsigned)p < PM_PARAM_COUNT) e->param[p] = value;
}

float pm_engine_get_param(const pm_engine *e, pm_param p)
{
    return (unsigned)p < PM_PARAM_COUNT ? e->param[p] : 0;
}

int pm_engine_active_voices(const pm_engine *e)
{
    int n = 0;
    for (int i = 0; i < e->n_voices; i++) n += e->v[i].active;
    return n;
}

int pm_engine_is_silent(const pm_engine *e)
{
    if (pm_engine_active_voices(e)) return 0;
    for (int k = 0; k < PM_KEYS; k++)
        if (e->res.ringing[k]) return 0;
    return 1;
}

/* ---- rendering ----------------------------------------------------------- */

/* how much the pedal lifts the dampers (the half-pedal curve of the SFZ) */
static float pedal_hold(float p)
{
    if (p >= 0.575f) return 1;
    if (p <= 0.25f) return 0;
    if (p < 0.33f) return (p - 0.25f) / 0.08f * 0.1f;
    if (p < 0.50f) return 0.1f + (p - 0.33f) / 0.17f * 0.2f;
    return 0.3f + (p - 0.50f) / 0.075f * 0.1f;
}

/* The modes sample by sample, for a voice's first hop (after that, spectral_frame).
 * Each group of PM_LANES modes is advanced together so that the compiler can use
 * SIMD; their outputs are summed per lane and added up at the end. */
static void render_modes(voice *v, float *restrict left, float *restrict right, int frames)
{
    float accL[PM_BLOCK][PM_LANES], accR[PM_BLOCK][PM_LANES];
    memset(accL, 0, sizeof(accL[0]) * (size_t)frames);
    memset(accR, 0, sizeof(accR[0]) * (size_t)frames);
    const pm_program *p = v->near_prog;
    for (int g = 0; g < v->n_modes; g += PM_LANES) {
        float re[PM_LANES], im[PM_LANES], cr[PM_LANES], ci[PM_LANES];
        float lr[PM_LANES], li[PM_LANES], rr[PM_LANES], ri[PM_LANES];
        memcpy(re, v->re + g, sizeof re);    memcpy(im, v->im + g, sizeof im);
        memcpy(cr, p->cr + g, sizeof cr);    memcpy(ci, p->ci + g, sizeof ci);
        memcpy(lr, v->aL_re + g, sizeof lr); memcpy(li, v->aL_im + g, sizeof li);
        memcpy(rr, v->aR_re + g, sizeof rr); memcpy(ri, v->aR_im + g, sizeof ri);
        for (int n = 0; n < frames; n++) {
            #pragma omp simd
            for (int k = 0; k < PM_LANES; k++) {
                accL[n][k] += lr[k] * re[k] - li[k] * im[k];
                accR[n][k] += rr[k] * re[k] - ri[k] * im[k];
                float x = re[k] * cr[k] - im[k] * ci[k];
                im[k] = re[k] * ci[k] + im[k] * cr[k];
                re[k] = x;
            }
        }
        memcpy(v->re + g, re, sizeof re);
        memcpy(v->im + g, im, sizeof im);
    }
    for (int n = 0; n < frames; n++) {
        float l = 0, r = 0;
        for (int k = 0; k < PM_LANES; k++) { l += accL[n][k]; r += accR[n][k]; }
        left[n] = l;
        right[n] = r;
    }
}

/* noise level (dB) of one sample at source time `t` */
static float noise_db(const pm_model *m, const pm_sample *s, float t, int ch, int band)
{
    int i = 0;
    while (i + 1 < s->n_times && t >= m->times[i + 1]) i++;
    const float *a = s->noise_db + ((size_t)i * 2 + (size_t)ch) * (size_t)m->n_bands + band;
    if (i + 1 >= s->n_times) return *a;
    float x = (t - m->times[i]) / (m->times[i + 1] - m->times[i]);
    x = x < 0 ? 0 : x;
    return *a + x * (a[2 * m->n_bands] - *a);
}

static void add_noise(pm_engine *e, voice *v, float src_time, float *left, float *right, int frames)
{
    const pm_model *m = e->m;
    float fade = 1;
    if (src_time < (float)NOISE_FADE_S) fade = 0;
    else if (src_time < (float)ATTACK_S)
        fade = sinf((float)(PI / 2) * (src_time - (float)NOISE_FADE_S) / (float)(ATTACK_S - NOISE_FADE_S));
    float past = src_time - (float)v->near_prog->sample->seconds;
    if (past > 0) fade *= past < 1 ? 1 - past : 0;          /* the floor must not drone on */
    fade *= e->param[PM_PARAM_NOISE];

    float *out[2] = { left, right };
    for (int c = 0; c < 2; c++) {
        uint32_t pos = v->noise_pos[c];
        for (int b = 0; b < m->n_bands; b++) {
            float db = (1 - v->t) * noise_db(m, v->lo->sample, src_time, c, b)
                     + v->t * noise_db(m, v->hi->sample, src_time, c, b);
            float target = fade * sqrtf(powf(10.0f, db / 10.0f) * m->band_var[b]);
            float amp = v->noise_amp[c][b];
            v->noise_amp[c][b] = target;
            if (amp < 1e-7f && target < 1e-7f) continue;
            float step = (target - amp) / (float)frames;
            const float *tab = m->noise + (size_t)b * PM_NOISE_LEN;
            for (int n = 0; n < frames; n++)
                out[c][n] += (amp + step * (float)n) * tab[(pos + (uint32_t)n) & (PM_NOISE_LEN - 1)];
        }
        v->noise_pos[c] = pos + (uint32_t)frames;
    }
}

static void render_voice(pm_engine *e, voice *v, float *left, float *right, int frames)
{
    const pm_model *m = e->m;
    const pm_program *p = v->near_prog;
    float l[PM_BLOCK], r[PM_BLOCK];
    float rate = (float)m->rate;
    float elapsed = (float)v->age / rate;
    float src_time = (float)(p->start + elapsed * p->ratio);

    while (v->n_modes > 0 && p->life[v->n_modes - PM_LANES] < elapsed)   /* all of the group dead */
        v->n_modes -= PM_LANES;
    int head = v->age < PM_HOP ? (int)(PM_HOP - v->age < frames ? PM_HOP - v->age : frames) : 0;
    if (head) render_modes(v, l, r, head);              /* the first hop, sample by sample */
    if (head < frames) render_spectral(e, v, l + head, r + head, frames - head);

    long ramp = (long)(RAMP_S * m->rate);
    for (int n = 0; n < frames && v->age + n < ramp; n++) {
        float g = (float)(v->age + n) / (float)ramp;
        l[n] *= g;
        r[n] *= g;
    }

    /* stored hammer transient */
    const pm_sample *s = p->sample;
    double pos = p->start * m->rate + (double)v->age * p->ratio;
    float ag = v->attack_gain * e->param[PM_PARAM_ATTACK];
    for (int n = 0; n < frames; n++, pos += p->ratio) {
        long i = (long)pos;
        if (i + 1 >= s->attack_frames) break;
        float x = (float)(pos - (double)i);
        const float *a = s->attack + 2 * i;
        l[n] += ag * (a[0] + x * (a[2] - a[0]));
        r[n] += ag * (a[1] + x * (a[3] - a[1]));
    }

    add_noise(e, v, src_time, l, r, frames);

    if (v->lowpass) {                                       /* transposed direct form II */
        float *buf[2] = { l, r };
        for (int c = 0; c < 2; c++) {
            float z1 = v->z1[c], z2 = v->z2[c];
            for (int n = 0; n < frames; n++) {
                float x = buf[c][n], y = v->b0 * x + z1;
                z1 = 2 * v->b0 * x - v->a1 * y + z2;
                z2 = v->b0 * x - v->a2 * y;
                buf[c][n] = y;
            }
            v->z1[c] = z1;
            v->z2[c] = z2;
        }
    }

    /* envelope: dampers, retrigger or stealing, and the end of the recording */
    float decay = v->kill_rate;
    if (!v->key_down)
        decay += m->damper_rate[v->key] * e->param[PM_PARAM_DAMPER] * (1 - pedal_hold(e->pedal));
    float next = v->env * expf(-decay * (float)frames / rate);
    float past = src_time - (float)s->seconds;
    float tail = past <= 0 ? 1 : past < (float)TAIL_S ? 1 - past / (float)TAIL_S : 0;
    float g0 = v->env * v->gain * tail, g1 = next * v->gain * tail;
    float step = (g1 - g0) / (float)frames, peak = 0;
    float *own = e->own[v->key];
    if (!e->has_own[v->key]) {
        memset(own, 0, sizeof e->own[0]);
        e->has_own[v->key] = 1;
    }
    for (int n = 0; n < frames; n++) {
        float g = (g0 + step * (float)n) * e->param[PM_PARAM_GAIN];
        float a = g * l[n], b = g * r[n];
        float mono = (g0 + step * (float)n) * 0.5f * (l[n] + r[n]);
        own[n] += mono;
        e->bus[n] += mono;
        left[n] += a;
        right[n] += b;
        float mag = (g0 + step * (float)n) * (fabsf(l[n]) + fabsf(r[n]));   /* before output gain */
        peak = mag > peak ? mag : peak;
    }
    v->env = next;
    v->level = peak;
    v->age += frames;
    if (next < 1e-4f || tail <= 0 || (elapsed > 0.2f && peak < 2e-6f)) v->active = 0;
}

static void render_resonance(pm_engine *e, float *left, float *right, int frames)
{
    const pm_model *m = e->m;
    float target = e->param[PM_PARAM_RESONANCE] >= 0.5f ? fmaxf(e->param[PM_PARAM_RESONANCE_LEVEL], 0) : 0;
    float from = e->res_gain;
    if (from == 0 && target == 0) return;               /* off: costs nothing */
    float most = (float)frames / (float)(SWITCH_S * m->rate);
    float to = target > from + most ? from + most : target < from - most ? from - most : target;
    e->res_gain = to;

    float l[PM_BLOCK], r[PM_BLOCK], drive[PM_BLOCK];
    memset(l, 0, sizeof l);
    memset(r, 0, sizeof r);
    float hold = pedal_hold(e->pedal);
    for (int k = 0; k < PM_KEYS; k++) {
        float damper = m->damper_rate[k];
        float open = e->held[k] || damper <= 0 ? 1 : hold;
        float damping = e->held[k] ? 0 : damper * e->param[PM_PARAM_DAMPER] * (1 - hold);
        const float *x = e->bus;
        if (e->has_own[k]) {                            /* a string does not drive itself */
            for (int n = 0; n < frames; n++) drive[n] = e->bus[n] - e->own[k][n];
            x = drive;
        }
        pm_resonance_key(m, &e->res, k, x, open, damping, l, r, frames);
    }
    float step = (to - from) / (float)frames, gain = e->param[PM_PARAM_GAIN];
    for (int n = 0; n < frames; n++) {
        float g = (from + step * (float)n) * gain;
        left[n] += g * l[n];
        right[n] += g * r[n];
    }
    if (to == 0) pm_resonance_clear(&e->res);           /* faded out: forget the strings */
}

void pm_engine_render(pm_engine *e, float *left, float *right, int frames)
{
    if (frames <= 0) return;
    memset(left, 0, sizeof *left * (size_t)frames);
    memset(right, 0, sizeof *right * (size_t)frames);
    for (int done = 0; done < frames; ) {
        int n = frames - done < PM_BLOCK ? frames - done : PM_BLOCK;
        memset(e->bus, 0, sizeof e->bus);
        memset(e->has_own, 0, sizeof e->has_own);
        for (int i = 0; i < e->n_voices; i++)
            if (e->v[i].active) render_voice(e, &e->v[i], left + done, right + done, n);
        render_resonance(e, left + done, right + done, n);
        done += n;
    }
}
