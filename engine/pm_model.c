/* Loading a .pmod file and preparing everything the audio thread will need.
 * The file format is specified in engine/PMOD.md. */
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "pm_internal.h"

#define PI 3.14159265358979323846
#define FSTEP 60000.0               /* frequency codes per octave */
#define GAIN_LIMIT_DB 24.0
#define MAX_REGIONS 2048

/* ---- bounds-checked little-endian reader --------------------------------- */
typedef struct { const uint8_t *p; size_t size, pos; int bad; } reader;

static const uint8_t *take(reader *r, size_t n)
{
    static const uint8_t zero[8];
    if (r->bad || n > r->size - r->pos) { r->bad = 1; return zero; }
    const uint8_t *q = r->p + r->pos;
    r->pos += n;
    return q;
}
static unsigned u8(reader *r)  { return *take(r, 1); }
static unsigned u16(reader *r) { const uint8_t *b = take(r, 2); return b[0] | (b[1] << 8); }
static unsigned u24(reader *r) { const uint8_t *b = take(r, 3); return b[0] | (b[1] << 8) | ((unsigned)b[2] << 16); }
static uint32_t u32(reader *r) { const uint8_t *b = take(r, 4); return b[0] | (b[1] << 8) | ((uint32_t)b[2] << 16) | ((uint32_t)b[3] << 24); }
static float f32(reader *r)    { uint32_t u = u32(r); float f; memcpy(&f, &u, 4); return f; }

/* ---- noise levels -------------------------------------------------------- */
#define STFT_BINS 513               /* analysis grid of the encoder (1024-point) */

/* The encoder fitted levels that run linearly in dB between band centres. The
 * tables here are flat within a band, so give each band the same total power. */
static void to_band_power(const pm_model *m, float *db)
{
    int edge[PM_MAX_BANDS + 1];
    double centre[PM_MAX_BANDS], out[PM_MAX_BANDS];
    for (int b = 0; b <= m->n_bands; b++)
        edge[b] = b == 0 ? 0 : (int)floor(m->band_hz[b] * 1024.0 / m->source_rate + 0.5 + 1e-3);
    for (int b = 0; b < m->n_bands; b++) centre[b] = (edge[b] + edge[b + 1] - 1) / 2.0;
    for (int b = 0; b < m->n_bands; b++) {
        double sum = 0;
        int n = 0;
        for (int k = edge[b]; k < edge[b + 1] && k < STFT_BINS; k++, n++) {
            int j = 0;
            while (j + 2 < m->n_bands && k > centre[j + 1]) j++;
            double x = m->n_bands > 1 ? (k - centre[j]) / (centre[j + 1] - centre[j]) : 0;
            x = x < 0 ? 0 : x > 1 ? 1 : x;
            double v = db[j] + (m->n_bands > 1 ? x * (db[j + 1] - db[j]) : 0);
            sum += pow(10.0, v / 10.0);
        }
        out[b] = n ? 10 * log10(sum / n) : db[b];
    }
    for (int b = 0; b < m->n_bands; b++) db[b] = (float)out[b];
}

/* ---- samples ------------------------------------------------------------- */
static int read_sample(reader *r, pm_model *m, pm_sample *s, const pm_resampler *rs)
{
    uint32_t n = u32(r), frames = u32(r);
    s->n_times = (int)u8(r);
    take(r, 3);
    float level = m->recorded_dynamics ? f32(r) : 1;    /* applies to everything below */
    if (!(level > 0 && level < 1e3f)) return 0;
    if (r->bad || n > 100000 || s->n_times < 1 || s->n_times > m->n_times) return 0;
    s->n_modes = (int)n;
    s->seconds = frames / m->source_rate;

    float *mem = malloc(sizeof(float) * 6 * (n ? n : 1));
    if (!mem) return 0;
    s->freq = mem;           s->sigma = mem + n;
    s->aL_re = mem + 2 * n;  s->aL_im = mem + 3 * n;
    s->aR_re = mem + 4 * n;  s->aR_im = mem + 5 * n;
    for (uint32_t i = 0; i < n; i++) {
        s->freq[i] = (float)pow(2.0, u24(r) / FSTEP);
        s->sigma[i] = (float)exp(((int)u8(r) - 128) * 0.05);
        for (int c = 0; c < 2; c++) {
            double db = u8(r) * 0.5 - 115.0;
            double ph = u8(r) * (2 * PI / 256.0);
            double a = level * pow(10.0, db / 20.0);
            (c ? s->aR_re : s->aL_re)[i] = (float)(a * cos(ph));
            (c ? s->aR_im : s->aL_im)[i] = (float)(a * sin(ph));
        }
    }

    size_t cells = (size_t)s->n_times * 2 * (size_t)m->n_bands;
    s->noise_db = malloc(sizeof(float) * cells);
    if (!s->noise_db) return 0;
    for (size_t i = 0; i < cells; i++) s->noise_db[i] = 1.5f * (float)(int8_t)u8(r) + 20 * log10f(level);
    for (size_t i = 0; i < cells; i += (size_t)m->n_bands) to_band_power(m, s->noise_db + i);

    float scale = level * f32(r);
    int frames48 = (int)u32(r), preskip = (int)u16(r), n_packets = (int)u16(r);
    if (r->bad || frames48 < 0 || frames48 > 480000) return 0;
    size_t start = r->pos;
    for (int i = 0; i < n_packets; i++) take(r, u16(r));
    if (r->bad) return 0;
    s->attack = pm_decode_attack(r->p + start, r->pos - start, n_packets, preskip,
                                 frames48, scale, rs, &s->attack_frames);
    return s->attack != NULL;
}

/* ---- noise tables: one looped, unit-variance noise signal per band ------- */
static void fft(double *re, double *im, int n)
{
    for (int i = 1, j = 0; i < n; i++) {
        int bit = n >> 1;
        for (; j & bit; bit >>= 1) j ^= bit;
        j ^= bit;
        if (i < j) {
            double t = re[i]; re[i] = re[j]; re[j] = t;
            t = im[i]; im[i] = im[j]; im[j] = t;
        }
    }
    for (int len = 2; len <= n; len <<= 1) {
        double wr = cos(2 * PI / len), wi = sin(2 * PI / len);
        for (int i = 0; i < n; i += len) {
            double cr = 1, ci = 0;
            for (int k = 0; k < len / 2; k++) {
                int a = i + k, b = a + len / 2;
                double tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
                re[b] = re[a] - tr; im[b] = im[a] - ti;
                re[a] += tr; im[a] += ti;
                double t = cr * wr - ci * wi;
                ci = cr * wi + ci * wr;
                cr = t;
            }
        }
    }
}

static int build_noise(pm_model *m)
{
    int n = PM_NOISE_LEN;
    double *re = malloc(sizeof *re * n), *im = malloc(sizeof *im * n);
    m->noise = calloc((size_t)m->n_bands * n, sizeof *m->noise);
    if (!re || !im || !m->noise) { free(re); free(im); return 0; }
    uint32_t seed = 12345;
    for (int b = 0; b < m->n_bands; b++) {
        memset(re, 0, sizeof *re * n);
        memset(im, 0, sizeof *im * n);
        int used = 0;
        for (int k = 1; k < n / 2; k++) {
            double hz = k * m->rate / n;
            if (hz < m->band_hz[b] || hz >= m->band_hz[b + 1]) continue;
            seed = seed * 1664525u + 1013904223u;
            double ph = seed * (2 * PI / 4294967296.0);
            re[k] = cos(ph);
            im[k] = sin(ph);
            used++;
        }
        if (!used) continue;                        /* band above Nyquist */
        fft(re, im, n);                             /* real part = random-phase sum */
        float *out = m->noise + (size_t)b * n;
        double g = 1.0 / sqrt(used / 2.0);
        for (int i = 0; i < n; i++) out[i] = (float)(re[i] * g);
    }
    /* Convert "STFT bin power" (Hann, 1024, at the source rate) into band variance. */
    for (int b = 0; b < m->n_bands; b++) {
        double width = m->band_hz[b + 1] - m->band_hz[b];
        m->band_var[b] = (float)((1024.0 / 1.5) * width / (m->source_rate / 2));
    }
    free(re);
    free(im);
    return 1;
}

/* ---- spectral templates ---------------------------------------------------
 * A frame of a mode is synthesised by inverse FFT from a few bins (FFT-1
 * additive synthesis). The mode is windowed by a 4-term Blackman-Harris
 * kernel, whose spectrum is compact enough for PM_TAPS bins (sidelobes
 * below -92 dB); the engine then reshapes the middle half of the frame
 * into a Hann window (model->shape), so that frames PM_HOP apart add up
 * to the mode itself.
 * The mode decays within the frame, so its bins depend on both its frequency
 * and its decay: a 2-D family of templates. Since the kernel is a sum of
 * cosines, each bin is a sum of geometric series and is computed exactly. */
static const double kernel[4] = { 0.35875, -0.48829, 0.14128, -0.01168 };

static void build_spectral(pm_model *m)
{
    for (int h = 1; h < PM_FFT; h <<= 1)            /* stage h starts at h - 1 */
        for (int k = 0; k < h; k++) {
            m->twiddle[0][h - 1 + k] = (float)cos(PI * k / h);
            m->twiddle[1][h - 1 + k] = (float)sin(PI * k / h);
        }
    for (int i = 0; i < PM_FFT; i++) {
        int r = 0;
        for (int b = 1, x = i; b < PM_FFT; b <<= 1, x >>= 1) r = r << 1 | (x & 1);
        m->bitrev[i] = (short)r;
    }
    for (int n = 0; n < PM_FFT; n++) {
        double k = 0;
        for (int i = 0; i < 4; i++) k += kernel[i] * cos(2 * PI * i * n / PM_FFT);
        m->window[n] = (float)k;
    }
    for (int n = 0; n < 2 * PM_HOP; n++) {
        double hann = 0.5 - 0.5 * cos(PI * n / PM_HOP), x = 2 * PI * (n + PM_HOP) / PM_FFT, k = 0;
        for (int i = 0; i < 4; i++) k += kernel[i] * cos(i * x);
        m->shape[n] = (float)(hann / k);
    }
}

/* sum of q^n for n < PM_FFT, q = exp(-s + 2 pi i v / PM_FFT) */
static void geometric(double s, double v, double *re, double *im)
{
    double qr = exp(-s) * cos(2 * PI * v / PM_FFT), qi = exp(-s) * sin(2 * PI * v / PM_FFT);
    double nr = 1 - exp(-s * PM_FFT) * cos(2 * PI * v), ni = -exp(-s * PM_FFT) * sin(2 * PI * v);
    double dr = 1 - qr, di = -qi, d = dr * dr + di * di;
    if (d < 1e-24) { *re = PM_FFT; *im = 0; return; }
    *re = (nr * dr + ni * di) / d;
    *im = (ni * dr - nr * di) / d;
}

/* The bins of one frame of exp((-s + i w) (n - PM_HOP)) times the kernel, for a mode
 * of `cycles` per sample decaying by `s` per sample, divided by PM_FFT for the inverse
 * transform. Writes PM_TAPS complex values and returns the bin of the first. */
int pm_spectral_taps(double cycles, double s, float *tap)
{
    double b = cycles * PM_FFT;
    int first = (int)floor(b) - PM_TAPS / 2 + 1;
    double ar = exp(s * PM_HOP) * cos(2 * PI * b * PM_HOP / PM_FFT) / PM_FFT;
    double ai = -exp(s * PM_HOP) * sin(2 * PI * b * PM_HOP / PM_FFT) / PM_FFT;
    for (int j = 0; j < PM_TAPS; j++) {
        double v = b - (first + j), xr = 0, xi = 0, gr, gi;
        for (int i = -3; i <= 3; i++) {             /* cos(i x) = (e^{i x} + e^{-i x}) / 2 */
            double c = i ? 0.5 * kernel[i < 0 ? -i : i] : kernel[0];
            geometric(s, v + i, &gr, &gi);
            xr += c * gr;
            xi += c * gi;
        }
        tap[2 * j] = (float)(ar * xr - ai * xi);
        tap[2 * j + 1] = (float)(ar * xi + ai * xr);
    }
    return first;
}

/* ---- programs: a layer of a key -------------------------------------------- */
static int build_program(pm_model *m, pm_program *g, const pm_sample *s, double ratio, double start)
{
    int n = 0;
    for (int i = 0; i < s->n_modes; i++)            /* skip modes above Nyquist */
        if (s->freq[i] * ratio < 0.49 * m->rate) n++;
    int padded = (n + PM_LANES - 1) / PM_LANES * PM_LANES;
    if (padded == 0) padded = PM_LANES;

    float *mem = calloc((size_t)padded * (13 + 2 * PM_TAPS + 1), sizeof *mem);
    if (!mem) return 0;
    g->sample = s; g->n = n; g->padded = padded; g->ratio = ratio; g->start = start;
    float **slot[13] = { &g->cr, &g->ci, &g->aL_re, &g->aL_im, &g->aR_re, &g->aR_im,
                         &g->z0_re, &g->z0_im, &g->life, &g->gain_up, &g->gain_down, &g->hr, &g->hi };
    for (int k = 0; k < 13; k++) *slot[k] = mem + (size_t)k * padded;
    g->tap = mem + (size_t)13 * padded;
    g->bin = (int *)(g->tap + (size_t)2 * PM_TAPS * padded);

    for (int i = 0, j = 0; i < s->n_modes; i++) {
        double f = s->freq[i] * ratio;
        if (f >= 0.49 * m->rate) continue;
        double sg = s->sigma[i] * ratio, w = 2 * PI * f / m->rate, r = exp(-sg / m->rate);
        g->cr[j] = (float)(r * cos(w));
        g->ci[j] = (float)(r * sin(w));
        g->hr[j] = (float)(pow(r, PM_HOP) * cos(w * PM_HOP));
        g->hi[j] = (float)(pow(r, PM_HOP) * sin(w * PM_HOP));
        g->bin[j] = pm_spectral_taps(f / m->rate, sg / m->rate, g->tap + 2 * PM_TAPS * j);
        g->aL_re[j] = s->aL_re[i]; g->aL_im[j] = s->aL_im[i];
        g->aR_re[j] = s->aR_re[i]; g->aR_im[j] = s->aR_im[i];
        /* the phase at `start` is that of the untransposed recording */
        double amp = exp(-s->sigma[i] * start), ph = 2 * PI * s->freq[i] * start;
        g->z0_re[j] = (float)(amp * cos(ph));
        g->z0_im[j] = (float)(amp * sin(ph));
        double a = fmax(hypot(s->aL_re[i], s->aL_im[i]), hypot(s->aR_re[i], s->aR_im[i]));
        g->life[j] = (float)(log(fmax(a * amp, 1e-6) / 1e-6) / sg);
        j++;
    }
    for (int j = n - 2; j >= 0; j--)                /* non-increasing, for culling */
        if (g->life[j] < g->life[j + 1]) g->life[j] = g->life[j + 1];
    if (padded > m->max_padded) m->max_padded = padded;
    return 1;
}

/* ---- velocity blending: one gain per partial toward the neighbouring layer -- */
typedef struct { double f, sigma; double ar[2], ai[2]; int index; double energy; } gmode;

static int by_energy(const void *a, const void *b)
{
    double d = ((const gmode *)b)->energy - ((const gmode *)a)->energy;
    return d > 0 ? 1 : d < 0 ? -1 : 0;
}
static int by_value(const void *a, const void *b)
{
    double d = *(const double *)a - *(const double *)b;
    return d > 0 ? 1 : d < 0 ? -1 : 0;
}

static void gather(const pm_program *g, double limit_hz, gmode *out)
{
    const pm_sample *s = g->sample;
    int n = 0;
    for (int i = 0; i < s->n_modes && n < g->n; i++) {
        double f = s->freq[i] * g->ratio;
        /* same test and order as build_program, so index matches the program */
        if (f >= limit_hz) continue;
        gmode *q = &out[n];
        q->f = f; q->sigma = s->sigma[i] * g->ratio; q->index = n;
        q->ar[0] = s->aL_re[i]; q->ai[0] = s->aL_im[i];
        q->ar[1] = s->aR_re[i]; q->ai[1] = s->aR_im[i];
        q->energy = (q->ar[0] * q->ar[0] + q->ai[0] * q->ai[0]
                   + q->ar[1] * q->ar[1] + q->ai[1] * q->ai[1]) / q->sigma;
        n++;
    }
}

/* Energy over the first second of a set of modes, beating cross terms included. */
static double group_energy(const gmode *g, const int *idx, int n)
{
    double total = 0;
    for (int i = 0; i < n; i++) {
        const gmode *x = &g[idx[i]];
        for (int j = i; j < n; j++) {
            const gmode *y = &g[idx[j]];
            /* integral of exp(z t), z = p_x + conj(p_y), over 0..1 */
            double zr = -(x->sigma + y->sigma), zi = 2 * PI * (x->f - y->f);
            double e = exp(zr), nr = e * cos(zi) - 1, ni = e * sin(zi);
            double d = zr * zr + zi * zi;
            double Gr = (nr * zr + ni * zi) / d, Gi = (ni * zr - nr * zi) / d;
            double v = 0;
            for (int c = 0; c < 2; c++) {
                double pr = x->ar[c] * y->ar[c] + x->ai[c] * y->ai[c];
                double pi = x->ai[c] * y->ar[c] - x->ar[c] * y->ai[c];
                v += pr * Gr - pi * Gi;
            }
            total += (i == j ? 1 : 2) * v;
        }
    }
    return total / 2;
}

/* gain[i] (dB) for each mode of `near`: how far its partial must move to match `other`. */
static int partial_gains(const pm_program *near, const pm_program *other, int key, double limit_hz,
                         float *gain)
{
    int nn = near->n, no = other->n;
    gmode *a = malloc(sizeof *a * (size_t)(nn + 1)), *b = malloc(sizeof *b * (size_t)(no + 1));
    double *centre = malloc(sizeof *centre * (size_t)(nn + 1));
    int *ia = malloc(sizeof *ia * (size_t)(nn + 1)), *ib = malloc(sizeof *ib * (size_t)(no + 1));
    int ok = a && b && centre && ia && ib;
    if (!ok) goto done;
    gather(near, limit_hz, a);
    gather(other, limit_hz, b);

    double spacing = 0.4 * 440.0 * pow(2.0, (key - 69) / 12.0);
    spacing = spacing < 7 ? 7 : spacing > 80 ? 80 : spacing;
    qsort(a, (size_t)nn, sizeof *a, by_energy);
    int nc = 0;
    for (int i = 0; i < nn; i++) {
        int k = 0;
        while (k < nc && fabs(a[i].f - centre[k]) >= spacing) k++;
        if (k == nc) centre[nc++] = a[i].f;
    }
    qsort(centre, (size_t)nc, sizeof *centre, by_value);

    for (int k = 0; k < nc; k++) {
        double lo = k ? (centre[k - 1] + centre[k]) / 2 : 0;
        double hi = k + 1 < nc ? (centre[k] + centre[k + 1]) / 2 : 1e9;
        int ka = 0, kb = 0;
        for (int i = 0; i < nn; i++) if (a[i].f >= lo && a[i].f < hi) ia[ka++] = i;
        for (int i = 0; i < no; i++) if (b[i].f >= lo && b[i].f < hi) ib[kb++] = i;
        double En = group_energy(a, ia, ka), Eo = group_energy(b, ib, kb);
        if (En <= 0) continue;
        double db = 10 * log10((fmax(Eo, 0) + 1e-12) / En);
        db = db < -GAIN_LIMIT_DB ? -GAIN_LIMIT_DB : db > GAIN_LIMIT_DB ? GAIN_LIMIT_DB : db;
        for (int i = 0; i < ka; i++) gain[a[ia[i]].index] = (float)db;
    }
done:
    free(a); free(b); free(centre); free(ia); free(ib);
    return ok;
}

/* ---- which sample each layer of a key plays ------------------------------ */
typedef struct { uint8_t layer, lokey, hikey, keycentre; uint16_t sample, offset; float damper; } region;

static int add_program(pm_model *m, int key, int l, const region *g, float velocity)
{
    double ratio = pow(2.0, (key - g->keycentre) / 12.0);
    pm_program *p = &m->program[key][l];
    if (!build_program(m, p, &m->samples[g->sample], ratio, g->offset / m->source_rate)) return 0;
    p->velocity = velocity;
    m->damper_rate[key] = g->damper > 0 ? 6.9f / g->damper : 0;     /* -60 dB in `damper` s */
    return 1;
}

/* Version 1 regions name a layer. Version 2 regions name a velocity (in the same
 * byte), and each key has its own list of them, softest first. The first region
 * to claim a layer or velocity of a key wins. */
static int build_programs(pm_model *m, const region *regions, uint32_t n_regions, int key)
{
    const region *use[PM_MAX_LAYERS];
    int n = 0;
    for (uint32_t i = 0; i < n_regions; i++) {
        const region *g = &regions[i];
        if (key < g->lokey || key > g->hikey) continue;
        if (!m->recorded_dynamics) {
            if (!m->program[key][g->layer].sample && !add_program(m, key, g->layer, g, m->centre[g->layer]))
                return 0;
            continue;
        }
        int at = 0;
        while (at < n && use[at]->layer < g->layer) at++;
        if ((at < n && use[at]->layer == g->layer) || n == m->n_layers) continue;
        memmove(use + at + 1, use + at, sizeof use[0] * (size_t)(n - at));
        use[at] = g;
        n++;
    }
    for (int l = 0; l < n; l++)
        if (!add_program(m, key, l, use[l], use[l]->layer)) return 0;
    return 1;
}

/* ---- public -------------------------------------------------------------- */

pm_model *pm_model_load(const void *data, size_t size, double sample_rate, char *err, size_t errlen)
{
    const char *why = "out of memory";
    reader r = { data, size, 0, 0 };
    region *regions = NULL;
    pm_resampler rs = { 0 };
    pm_model *m = calloc(1, sizeof *m);
    if (!m) goto fail;
    if (!data || sample_rate < 8000 || sample_rate > 768000) { why = "bad arguments"; goto fail; }
    m->rate = sample_rate;

    why = "not a pmod file";
    if (memcmp(take(&r, 4), "PMOD", 4) != 0) goto fail;
    uint32_t version = u32(&r);
    if (version < 1 || version > 2) goto fail;
    m->recorded_dynamics = version == 2;
    m->source_rate = f32(&r);
    m->n_layers = (int)u32(&r);
    m->n_times = (int)u32(&r);
    m->n_bands = (int)u32(&r);
    uint32_t n_samples = u32(&r), n_regions = u32(&r);
    if (r.bad || m->source_rate < 8000 || m->n_layers < 1 || m->n_layers > PM_MAX_LAYERS
        || m->n_times < 1 || m->n_times > PM_MAX_TIMES || m->n_bands < 1 || m->n_bands > PM_MAX_BANDS
        || (version == 1 && m->n_layers > 4) || n_samples > 4096 || n_regions > MAX_REGIONS)
        goto fail;
    for (int i = 0; version == 1 && i < m->n_layers; i++) m->centre[i] = f32(&r);
    for (int i = 0; i < m->n_times; i++) m->times[i] = f32(&r);
    for (int i = 0; i <= m->n_bands; i++) m->band_hz[i] = f32(&r);

    why = "out of memory";
    regions = malloc(sizeof *regions * (n_regions + 1));
    m->samples = calloc(n_samples + 1, sizeof *m->samples);
    if (!regions || !m->samples || !pm_resampler_init(&rs, sample_rate)) goto fail;
    for (uint32_t i = 0; i < n_regions; i++) {
        region *g = &regions[i];
        g->layer = (uint8_t)u8(&r); g->lokey = (uint8_t)u8(&r);
        g->hikey = (uint8_t)u8(&r); g->keycentre = (uint8_t)u8(&r);
        g->sample = (uint16_t)u16(&r); g->offset = (uint16_t)u16(&r);
        g->damper = f32(&r);
    }
    why = "damaged model file";
    for (uint32_t i = 0; i < n_samples; i++) {
        m->n_samples = (int)i + 1;
        if (!read_sample(&r, m, &m->samples[i], &rs)) goto fail;
    }

    why = "out of memory";
    if (!build_noise(m)) goto fail;
    build_spectral(m);
    for (uint32_t i = 0; i < n_regions; i++) {
        const region *g = &regions[i];
        int bad_layer = version == 1 ? g->layer >= m->n_layers : g->layer < 1 || g->layer > 127;
        if (bad_layer || g->sample >= n_samples) { why = "damaged model file"; goto fail; }
    }
    for (int key = 0; key < PM_KEYS; key++)
        if (!build_programs(m, regions, n_regions, key)) goto fail;
    for (int key = 0; key < PM_KEYS; key++)
        for (int l = 0; l + 1 < m->n_layers; l++) {
            pm_program *lo = &m->program[key][l], *hi = &m->program[key][l + 1];
            if (!lo->sample || !hi->sample) continue;
            if (!partial_gains(lo, hi, key, 0.49 * m->rate, lo->gain_up)
                || !partial_gains(hi, lo, key, 0.49 * m->rate, hi->gain_down))
                goto fail;
        }
    if (!pm_resonance_build(m)) goto fail;
    free(regions);
    pm_resampler_free(&rs);
    return m;

fail:
    if (err && errlen) snprintf(err, errlen, "%s", why);
    free(regions);
    pm_resampler_free(&rs);
    pm_model_free(m);
    return NULL;
}

pm_model *pm_model_load_file(const char *path, double sample_rate, char *err, size_t errlen)
{
    pm_model *m = NULL;
    void *data = NULL;
    FILE *f = fopen(path, "rb");
    long size = -1;
    if (f && fseek(f, 0, SEEK_END) == 0) size = ftell(f);
    if (size > 0 && fseek(f, 0, SEEK_SET) == 0 && (data = malloc((size_t)size)) != NULL
        && fread(data, 1, (size_t)size, f) == (size_t)size)
        m = pm_model_load(data, (size_t)size, sample_rate, err, errlen);
    else if (err && errlen)
        snprintf(err, errlen, "cannot read %s", path);
    if (f) fclose(f);
    free(data);
    return m;
}

void pm_model_free(pm_model *m)
{
    if (!m) return;
    for (int i = 0; m->samples && i < m->n_samples; i++) {
        free(m->samples[i].freq);
        free(m->samples[i].noise_db);
        free(m->samples[i].attack);
    }
    for (int k = 0; k < PM_KEYS; k++)
        for (int l = 0; l < PM_MAX_LAYERS; l++) {
            free(m->program[k][l].cr);
            free(m->program[k][l].near);
        }
    free(m->samples);
    free(m->noise);
    free(m);
}
