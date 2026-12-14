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
    float noise_gain[PM_MAX_BANDS]; /* the low-pass's power gain in each noise band */
    int lowpass;
    float b0, a1, a2, z1[2][2], z2[2][2];   /* soft-layer low-pass: [0] first hops' modes, [1] attack */
    float *fr, *fi;                 /* phasors at the next frame */
    float *p_re, *p_im, *q_re, *q_im;   /* amplitudes in the spectrum (voice_frame) */
    int64_t spectral;               /* the first frame (engine clock) with this voice */
    float frame_level;              /* bound on the modes' peak in the last frame */
    float *mem;
} voice;

struct pm_engine {
    const pm_model *m;
    int max_voices, n_voices;
    float pedal;
    float soft;                     /* the left pedal, 0 up to 1 down */
    float param[PM_PARAM_COUNT];
    voice *v;
    pm_resonance res;
    float res_gain;                 /* follows the switch and level without clicks */
    char held[PM_KEYS];             /* key physically down */
    char sostenuto;                 /* the middle pedal is down ... */
    char latched[PM_KEYS];          /* ... and holds these keys' dampers up */
    int64_t clock;                  /* samples rendered */
    float spec_re[PM_FFT + 2 * PM_TAPS], spec_im[PM_FFT + 2 * PM_TAPS];  /* a frame, bins -PM_TAPS ... */
    float ola[4][PM_HOP];           /* frames: left and right ready, left and right tails */
    float direct[PM_FFT];           /* the voices' direct sound, mono: the last PM_FFT samples, a ring */
    float mono[2 * (PM_FFT / 2 + 2 * PM_TAPS)];     /* what the strings hear: the voices' frame ... */
    float heard[2 * (PM_FFT / 2 + 2 * PM_TAPS)];    /* ... and their direct sound (bins -PM_TAPS ...) */
    char young[PM_KEYS];            /* the key's attack is still in `direct` */
    float noise_power[2][PM_MAX_BANDS];     /* this block: all voices' noise, summed by power ... */
    float noise_amp[2][PM_MAX_BANDS];       /* ... played as one noise per band */
    uint32_t noise_pos[2];
};

pm_engine *pm_engine_create(const pm_model *m, int max_voices)
{
    if (!m || max_voices < 1 || max_voices > 1024) return NULL;
    pm_engine *e = calloc(1, sizeof *e);
    if (!e) return NULL;
    e->m = m;
    e->max_voices = max_voices;
    e->n_voices = max_voices + SPARE_VOICES;
    e->noise_pos[1] = PM_NOISE_LEN / 2;        /* the channels at different places in the tables */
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
        v->mem = calloc(12 * n, sizeof *v->mem);
        if (!v->mem) goto fail;
        float **slot[12] = { &v->re, &v->im, &v->aL_re, &v->aL_im, &v->aR_re, &v->aR_im,
                             &v->fr, &v->fi, &v->p_re, &v->p_im, &v->q_re, &v->q_im };
        for (int k = 0; k < 12; k++) *slot[k] = v->mem + (size_t)k * n;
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
        float score = v->level * (v->key_down || e->latched[v->key] ? 1.0f : 0.25f);     /* prefer released */
        if (!quietest || score < best) { quietest = v; best = score; }
    }
    if (sounding >= e->max_voices && quietest) {
        quietest->stolen = 1;
        quietest->kill_rate = 6.9f / 0.01f;
    }
    if (free_voice) return free_voice;
    return fading ? fading : quietest;
}

/* The left pedal (una corda) makes a note a little softer and duller: it is struck as if this
 * much slower, and its partials from about the third up are turned down. Measured on MAESTRO
 * (analysis/uc_*.py): -1.2 dB in level, -3.4 dB in brightness, no change of decay. */
#define SOFT_VELOCITY 3.0f          /* MIDI velocity steps */
#define SOFT_CUT_DB   3.0f
#define SOFT_ABOVE    2.5f          /* times the fundamental */

void pm_engine_note_on(pm_engine *e, int key, int velocity)
{
    const pm_model *m = e->m;
    if (key < 0 || key >= PM_KEYS) return;
    if (velocity <= 0) { pm_engine_note_off(e, key); return; }
    if (velocity > 127) velocity = 127;
    float vel = velocity - SOFT_VELOCITY * e->soft;
    if (vel < 1) vel = 1;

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
    while (i + 2 < n && vel > centre[i + 1]) i++;
    const pm_program *lo = have[i], *hi = n > 1 ? have[i + 1] : have[i];
    float t = 0;
    if (n > 1) t = (vel - centre[i]) / (centre[i + 1] - centre[i]);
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
    v->gain = powf(vel / 127.0f, e->param[PM_PARAM_VEL_CURVE]);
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
    if (e->soft > 0) {
        float cut = powf(10.0f, -SOFT_CUT_DB * e->soft / 20.0f);
        float above = (float)(SOFT_ABOVE * 440.0 * pow(2.0, (key - 69) / 12.0) * 2 * PI / m->rate);
        for (int k = 0; k < p->padded; k++)
            if (atan2f(p->ci[k], p->cr[k]) > above) {
                v->aL_re[k] *= cut; v->aL_im[k] *= cut; v->aR_re[k] *= cut; v->aR_im[k] *= cut;
            }
    }
    int64_t faded = e->clock + (int64_t)(RAMP_S * m->rate);       /* render_modes plays the fade-in */
    v->spectral = (faded + PM_HOP - 1) / PM_HOP * PM_HOP;           /* ... and until the next frame */
    v->frame_level = 0;

    /* the SFZ low-passes its softest layer; open the filter gradually instead of switching */
    v->lowpass = !m->recorded_dynamics && vel < m->centre[0];
    if (v->lowpass) {
        float x = (vel - 30) / (m->centre[0] - 30);
        x = x < 0 ? 0 : x > 1 ? 1 : x;
        double fc = fmin(1000.0 * pow(16.0, x), 0.45 * m->rate);
        double w0 = 2 * PI * fc / m->rate, alpha = sin(w0) / sqrt(2.0), a0 = 1 + alpha;
        v->b0 = (float)((1 - cos(w0)) / 2 / a0);
        v->a1 = (float)(-2 * cos(w0) / a0);
        v->a2 = (float)((1 - alpha) / a0);
        memset(v->z1, 0, sizeof v->z1);
        memset(v->z2, 0, sizeof v->z2);
    }
    for (int b = 0; b < m->n_bands; b++) {          /* its power gain at the band's centre */
        float g = 1;
        if (v->lowpass) {
            float w = (float)(PI * (m->band_hz[b] + m->band_hz[b + 1]) / m->rate);
            float zr = cosf(w), zi = -sinf(w), z2r = zr * zr - zi * zi, z2i = 2 * zr * zi;
            float nr = v->b0 * (1 + 2 * zr + z2r), ni = v->b0 * (2 * zi + z2i);
            float dr = 1 + v->a1 * zr + v->a2 * z2r, di = v->a1 * zi + v->a2 * z2i;
            g = (nr * nr + ni * ni) / (dr * dr + di * di);
        }
        v->noise_gain[b] = g;
    }
    /* the modes' amplitudes in the spectrum, P = (aL + i aR) / 2 and Q = (conj aL + i conj aR) / 2,
     * times the low-pass's response to the mode (H at z = cr + i ci for P, conj H for Q) */
    for (int k = 0; k < p->padded; k++) {
        float hr = 1, hi = 0;
        float c2 = p->cr[k] * p->cr[k] + p->ci[k] * p->ci[k];
        if (v->lowpass && c2 > 0) {
            float zr = p->cr[k] / c2, zi = -p->ci[k] / c2;                      /* 1 / z */
            float z2r = zr * zr - zi * zi, z2i = 2 * zr * zi;
            float nr = v->b0 * (1 + 2 * zr + z2r), ni = v->b0 * (2 * zi + z2i);
            float dr = 1 + v->a1 * zr + v->a2 * z2r, di = v->a1 * zi + v->a2 * z2i, d = dr * dr + di * di;
            hr = (nr * dr + ni * di) / d;
            hi = (ni * dr - nr * di) / d;
        }
        float pr = 0.5f * (v->aL_re[k] - v->aR_im[k]), pi_ = 0.5f * (v->aL_im[k] + v->aR_re[k]);
        float qr = 0.5f * (v->aL_re[k] + v->aR_im[k]), qi = 0.5f * (v->aR_re[k] - v->aL_im[k]);
        v->p_re[k] = hr * pr - hi * pi_; v->p_im[k] = hr * pi_ + hi * pr;
        v->q_re[k] = hr * qr + hi * qi;  v->q_im[k] = hr * qi - hi * qr;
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

void pm_engine_soft(pm_engine *e, float amount)
{
    e->soft = amount < 0 ? 0 : amount > 1 ? 1 : amount;
}

void pm_engine_sostenuto(pm_engine *e, int down)
{
    if (!down == !e->sostenuto) return;        /* continuous pedals send many values */
    e->sostenuto = down != 0;
    if (down) memcpy(e->latched, e->held, sizeof e->latched);
    else memset(e->latched, 0, sizeof e->latched);
}

void pm_engine_all_notes_off(pm_engine *e)
{
    e->pedal = e->soft = 0;
    memset(e->held, 0, sizeof e->held);
    pm_engine_sostenuto(e, 0);
    for (int i = 0; i < e->n_voices; i++) e->v[i].key_down = 0;
}

void pm_engine_reset(pm_engine *e)
{
    e->pedal = e->soft = 0;
    memset(e->held, 0, sizeof e->held);
    pm_engine_sostenuto(e, 0);
    for (int i = 0; i < e->n_voices; i++) e->v[i].active = 0;
    pm_resonance_clear(&e->res);
    memset(e->ola, 0, sizeof e->ola);
    memset(e->direct, 0, sizeof e->direct);
    memset(e->noise_amp, 0, sizeof e->noise_amp);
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

/* The modes sample by sample, until a voice is in the frames (after that, voice_frame).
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

/* A voice's noise is independent of every other's, so only the sum of their powers per
 * band matters: the voice adds its power, `gain` times its level, and render_noise plays
 * one noise per band. */
static void add_noise(pm_engine *e, voice *v, float src_time, float gain)
{
    const pm_model *m = e->m;
    float fade = 1;
    if (src_time < (float)NOISE_FADE_S) fade = 0;
    else if (src_time < (float)ATTACK_S)
        fade = sinf((float)(PI / 2) * (src_time - (float)NOISE_FADE_S) / (float)(ATTACK_S - NOISE_FADE_S));
    float past = src_time - (float)v->near_prog->sample->seconds;
    if (past > 0) fade *= past < 1 ? 1 - past : 0;          /* the floor must not drone on */
    fade *= e->param[PM_PARAM_NOISE] * gain;
    if (fade <= 0) return;
    for (int c = 0; c < 2; c++)
        for (int b = 0; b < m->n_bands; b++) {
            float db = (1 - v->t) * noise_db(m, v->lo->sample, src_time, c, b)
                     + v->t * noise_db(m, v->hi->sample, src_time, c, b);
            e->noise_power[c][b] += fade * fade * powf(10.0f, db / 10.0f) * m->band_var[b] * v->noise_gain[b];
        }
}

static void render_noise(pm_engine *e, float *left, float *right, int frames)
{
    const pm_model *m = e->m;
    float *out[2] = { left, right }, *direct = e->direct + e->clock % PM_FFT, gain = e->param[PM_PARAM_GAIN];
    for (int c = 0; c < 2; c++) {
        uint32_t pos = e->noise_pos[c];
        for (int b = 0; b < m->n_bands; b++) {
            float target = sqrtf(e->noise_power[c][b]), amp = e->noise_amp[c][b];
            e->noise_amp[c][b] = target;
            if (amp < 1e-7f && target < 1e-7f) continue;
            float step = (target - amp) / (float)frames;
            const float *tab = m->noise + (size_t)b * PM_NOISE_LEN;
            for (int n = 0; n < frames; n++) {
                float x = (amp + step * (float)n) * tab[(pos + (uint32_t)n) & (PM_NOISE_LEN - 1)];
                out[c][n] += gain * x;
                direct[n] += 0.5f * x;
            }
        }
        e->noise_pos[c] = pos + (uint32_t)frames;
    }
}

static void lowpass(voice *v, int which, float *left, float *right, int frames)
{                                                           /* transposed direct form II */
    float *buf[2] = { left, right };
    for (int c = 0; c < 2; c++) {
        float z1 = v->z1[which][c], z2 = v->z2[which][c];
        for (int n = 0; n < frames; n++) {
            float x = buf[c][n], y = v->b0 * x + z1;
            z1 = 2 * v->b0 * x - v->a1 * y + z2;
            z2 = v->b0 * x - v->a2 * y;
            buf[c][n] = y;
        }
        v->z1[which][c] = z1;
        v->z2[which][c] = z2;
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
    memset(l, 0, sizeof l);
    memset(r, 0, sizeof r);
    if (e->clock < v->spectral + PM_HOP) {              /* the first hops, sample by sample */
        render_modes(v, l, r, frames);
        long ramp = (long)(RAMP_S * m->rate);
        for (int n = 0; n < frames && v->age + n < ramp; n++) {
            float g = (float)(v->age + n) / (float)ramp;
            l[n] *= g;
            r[n] *= g;
        }
        if (v->lowpass) lowpass(v, 0, l, r, frames);
        for (int n = 0; n < frames; n++) {              /* fading out as the frames fade in (after the */
            int64_t t = e->clock + n - v->spectral;     /* low-pass, which delays them) */
            if (t < 0) continue;
            float w = 0.5f + 0.5f * cosf((float)PI * (float)t / PM_HOP);
            l[n] *= w;
            r[n] *= w;
        }
    }

    /* stored hammer transient */
    const pm_sample *s = p->sample;
    double pos = p->start * m->rate + (double)v->age * p->ratio;
    if ((long)pos + 1 < s->attack_frames) {
        float al[PM_BLOCK] = { 0 }, ar[PM_BLOCK] = { 0 };
        float ag = v->attack_gain * e->param[PM_PARAM_ATTACK];
        for (int n = 0; n < frames; n++, pos += p->ratio) {
            long i = (long)pos;
            if (i + 1 >= s->attack_frames) break;
            float x = (float)(pos - (double)i);
            const float *a = s->attack + 2 * i;
            al[n] = ag * (a[0] + x * (a[2] - a[0]));
            ar[n] = ag * (a[1] + x * (a[3] - a[1]));
        }
        if (v->lowpass) lowpass(v, 1, al, ar, frames);
        for (int n = 0; n < frames; n++) {
            l[n] += al[n];
            r[n] += ar[n];
        }
    }

    /* envelope: dampers, retrigger or stealing, and the end of the recording */
    float decay = v->kill_rate;
    if (!v->key_down && !e->latched[v->key])
        decay += m->damper_rate[v->key] * e->param[PM_PARAM_DAMPER] * (1 - pedal_hold(e->pedal));
    float next = v->env * expf(-decay * (float)frames / rate);
    float past = src_time - (float)s->seconds;
    float tail = past <= 0 ? 1 : past < (float)TAIL_S ? 1 - past / (float)TAIL_S : 0;
    float g0 = v->env * v->gain * tail, g1 = next * v->gain * tail;
    add_noise(e, v, src_time, g1);
    float step = (g1 - g0) / (float)frames, peak = 0;
    float *direct = e->direct + e->clock % PM_FFT;
    for (int n = 0; n < frames; n++) {
        float g = (g0 + step * (float)n) * e->param[PM_PARAM_GAIN];
        float a = g * l[n], b = g * r[n];
        direct[n] += (g0 + step * (float)n) * 0.5f * (l[n] + r[n]);
        left[n] += a;
        right[n] += b;
        float mag = (g0 + step * (float)n) * (fabsf(l[n]) + fabsf(r[n]));   /* before output gain */
        peak = mag > peak ? mag : peak;
    }
    v->env = next;
    v->level = peak + v->frame_level;
    v->age += frames;
    if (next < 1e-4f || tail <= 0 || (elapsed > 0.2f && v->level < 2e-6f)) v->active = 0;
}

/* ---- frames: all voices and strings in one spectrum ------------------------ */

/* A voice's modes into the frame's spectrum. Left + i right is P u + Q conj(u) for a
 * mode with phasor u, so each mode adds its template scaled by P u at its frequency and,
 * conjugated, by Q conj(u) at minus it. With `strings`, the mode's share of its key's
 * strings' drive is noted, to be taken out again. Then the phasors move on by one hop. */
static void voice_frame(pm_engine *e, voice *v, float *yr, float *yi, int strings)
{
    const pm_model *m = e->m;
    const pm_program *p = v->near_prog;
    if (e->clock == v->spectral) {              /* the handover from render_modes */
        memcpy(v->fr, v->re, sizeof *v->fr * (size_t)p->padded);
        memcpy(v->fi, v->im, sizeof *v->fi * (size_t)p->padded);
    }
    /* the envelope at the frame's centre, assuming the dampers stay as they are */
    float rate = (float)m->rate, decay = v->kill_rate;
    if (!v->key_down && !e->latched[v->key])
        decay += m->damper_rate[v->key] * e->param[PM_PARAM_DAMPER] * (1 - pedal_hold(e->pedal));
    float past = (float)(p->start + (v->age + PM_HOP) / rate * p->ratio) - (float)p->sample->seconds;
    float tail = past <= 0 ? 1 : past < (float)TAIL_S ? 1 - past / (float)TAIL_S : 0;
    float g = v->gain * tail * v->env * expf(-decay * PM_HOP / rate);
    int live = v->n_modes < p->n ? v->n_modes : p->n;

    const pm_bank *b = &m->bank[v->key];
    for (int k = 0; strings && k < b->n; k++)
        for (int j = p->near_start[k]; j < p->near_start[k + 1]; j++) {
            const pm_near *x = &p->near[j];
            int i = x->mode;
            if (i >= live) continue;
            /* w = A u / 2, A = ((1 - i) P + (1 + i) conj Q) / 2 the mode's mono amplitude */
            float ar = 0.25f * (v->p_re[i] + v->p_im[i] + v->q_re[i] + v->q_im[i]);
            float ai = 0.25f * (v->p_im[i] - v->p_re[i] + v->q_re[i] - v->q_im[i]);
            float ur = g * v->fr[i], ui = g * v->fi[i];
            float wr = ar * ur - ai * ui, wi = ar * ui + ai * ur;
            e->res.own_re[v->key][k] += wr * x->c_re - wi * x->c_im + wr * x->m_re + wi * x->m_im;
            e->res.own_im[v->key][k] += wr * x->c_im + wi * x->c_re + wr * x->m_im - wi * x->m_re;
        }

    float level = 0;
    for (int k = 0; k < live; k++) {
        float zr = g * v->fr[k], zi = g * v->fi[k];
        float pr = v->p_re[k], pi_ = v->p_im[k], qr = v->q_re[k], qi = v->q_im[k];
        pm_add_template(yr, yi, p->tap + 2 * PM_TAPS * k, p->bin[k],
                        pr * zr - pi_ * zi, pr * zi + pi_ * zr,      /* P u */
                        qr * zr + qi * zi, qi * zr - qr * zi);       /* Q conj(u) */
        level += (fabsf(pr) + fabsf(pi_) + fabsf(qr) + fabsf(qi)) * (fabsf(zr) + fabsf(zi));
        float x = v->fr[k] * p->hr[k] - v->fi[k] * p->hi[k];
        v->fi[k] = v->fr[k] * p->hi[k] + v->fi[k] * p->hr[k];
        v->fr[k] = x;
    }
    v->frame_level = 2 * level;
}

static void fold(float *y)                      /* bins written past either end wrap round */
{
    for (int j = 1; j <= PM_TAPS; j++) {
        y[PM_FFT - j] += y[-j];
        y[j - 1] += y[PM_FFT + j - 1];
        y[-j] = y[PM_FFT + j - 1] = 0;
    }
}

/* The next frame: what the strings hear, the voices' modes, the strings, and the
 * inverse FFT into the overlap-add. */
static void engine_frame(pm_engine *e)
{
    const pm_model *m = e->m;
    float *yr = e->spec_re + PM_TAPS, *yi = e->spec_im + PM_TAPS;
    float target = e->param[PM_PARAM_RESONANCE] >= 0.5f ? fmaxf(e->param[PM_PARAM_RESONANCE_LEVEL], 0) : 0;
    int strings = target > 0 || e->res_gain > 0;

    if (strings) {                              /* the direct sound's spectrum, the last PM_FFT samples */
        int at = (int)(e->clock % PM_FFT);
        for (int n = 0; n < PM_FFT; n++) {
            yr[n] = m->window[n] * e->direct[(at + n) & (PM_FFT - 1)];
            yi[n] = 0;
        }
        inverse_fft(yr, yi, m);                 /* of a real signal: the conjugate of the FFT */
        for (int b = -PM_TAPS; b < PM_FFT / 2 + PM_TAPS; b++) {
            int i = m->bitrev[b & (PM_FFT - 1)];
            e->heard[2 * (b + PM_TAPS)] = yr[i];
            e->heard[2 * (b + PM_TAPS) + 1] = -yi[i];
        }
        memset(e->res.own_re, 0, sizeof e->res.own_re);
        memset(e->res.own_im, 0, sizeof e->res.own_im);
        memset(e->young, 0, sizeof e->young);
    }

    memset(e->spec_re, 0, sizeof e->spec_re);
    memset(e->spec_im, 0, sizeof e->spec_im);
    int64_t young = (int64_t)(ATTACK_S * m->rate) + PM_FFT;
    for (int i = 0; i < e->n_voices; i++) {
        voice *v = &e->v[i];
        if (!v->active) continue;
        if (v->age < young) e->young[v->key] = 1;
        if (e->clock >= v->spectral) voice_frame(e, v, yr, yi, strings);
    }
    fold(yr);
    fold(yi);

    if (strings) {
        for (int b = -PM_TAPS; b < PM_FFT / 2 + PM_TAPS; b++) {    /* mono = (left + right) / 2 */
            int i = b & (PM_FFT - 1), j = -b & (PM_FFT - 1);
            float ur = yr[i], ui = yi[i], wr = yr[j], wi = -yi[j];   /* Y[b], conj Y[-b] */
            e->mono[2 * (b + PM_TAPS)] = 0.25f * (ur + ui + wr - wi);
            e->mono[2 * (b + PM_TAPS) + 1] = 0.25f * (ui - ur + wr + wi);
        }
        float from = e->res_gain, most = (float)PM_HOP / (float)(SWITCH_S * m->rate);
        float to = target > from + most ? from + most : target < from - most ? from - most : target;
        float hold = pedal_hold(e->pedal);
        for (int k = 0; k < PM_KEYS; k++) {
            float damper = m->damper_rate[k];
            int up = e->held[k] || e->latched[k];
            float open = up || damper <= 0 ? 1 : hold;
            float damping = up ? 0 : damper * e->param[PM_PARAM_DAMPER] * (1 - hold);
            pm_resonance_frame(m, &e->res, k, open, damping, !e->young[k], to, e->mono, e->heard, yr, yi);
        }
        fold(yr);
        fold(yi);
        e->res_gain = to;
        if (to == 0) pm_resonance_clear(&e->res);           /* faded out: forget the strings */
    }

    inverse_fft(yr, yi, m);
    const short *at = m->bitrev;
    for (int n = 0; n < PM_HOP; n++) {          /* overlap-add the middle half */
        e->ola[0][n] = e->ola[2][n] + m->shape[n] * yr[at[PM_HOP + n]];
        e->ola[1][n] = e->ola[3][n] + m->shape[n] * yi[at[PM_HOP + n]];
        e->ola[2][n] = m->shape[PM_HOP + n] * yr[at[2 * PM_HOP + n]];
        e->ola[3][n] = m->shape[PM_HOP + n] * yi[at[2 * PM_HOP + n]];
    }
}

void pm_engine_render(pm_engine *e, float *left, float *right, int frames)
{
    float gain = e->param[PM_PARAM_GAIN];
    for (int done = 0; done < frames; ) {       /* blocks never cross a multiple of PM_BLOCK */
        int n = frames - done, room = PM_BLOCK - (int)(e->clock % PM_BLOCK);
        if (n > room) n = room;
        if (e->clock % PM_HOP == 0) engine_frame(e);
        float *l = left + done, *r = right + done;
        const float *fl = e->ola[0] + e->clock % PM_HOP, *fr = e->ola[1] + e->clock % PM_HOP;
        for (int k = 0; k < n; k++) {
            l[k] = gain * fl[k];
            r[k] = gain * fr[k];
        }
        memset(e->direct + e->clock % PM_FFT, 0, sizeof *e->direct * (size_t)n);
        memset(e->noise_power, 0, sizeof e->noise_power);
        for (int i = 0; i < e->n_voices; i++)
            if (e->v[i].active) render_voice(e, &e->v[i], l, r, n);
        render_noise(e, l, r, n);
        e->clock += n;
        done += n;
    }
}
