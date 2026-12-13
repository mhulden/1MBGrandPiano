/* Stored attack audio: Opus decoding and sample rate conversion.
 * Everything codec specific is in this file. */
#include <math.h>
#include <stdlib.h>
#include <string.h>
#include "pm_internal.h"

#ifndef PM_EXTERNAL_OPUS            /* otherwise the host provides pm_opus_decode */
#if defined(__has_include)
#  if __has_include(<opus/opus.h>)
#    include <opus/opus.h>
#    define HAVE_OPUS_HEADER 1
#  endif
#endif
#ifndef HAVE_OPUS_HEADER            /* runtime library present, headers not installed */
typedef struct OpusDecoder OpusDecoder;
OpusDecoder *opus_decoder_create(int32_t rate, int channels, int *error);
int opus_decode_float(OpusDecoder *st, const unsigned char *data, int32_t len,
                      float *pcm, int frame_size, int decode_fec);
void opus_decoder_destroy(OpusDecoder *st);
#endif

int pm_opus_decode(const uint8_t *p, size_t bytes, int n_packets, float *pcm)
{
    int error = 0;
    OpusDecoder *dec = opus_decoder_create(48000, 2, &error);
    size_t pos = 0;
    int got = -1;
    if (!dec || error) goto done;
    got = 0;
    for (int i = 0; i < n_packets; i++) {
        int len = pos + 2 <= bytes ? p[pos] | (p[pos + 1] << 8) : -1;
        pos += 2;
        if (len < 0 || pos + (size_t)len > bytes
            || opus_decode_float(dec, p + pos, len, pcm + 2 * got, 960, 0) != 960) {
            got = -1;
            goto done;
        }
        got += 960;
        pos += (size_t)len;
    }
done:
    if (dec) opus_decoder_destroy(dec);
    return got;
}
#endif

#define PI 3.14159265358979323846

/* Windowed-sinc conversion from 48 kHz; only used while loading. The weights
 * depend only on where an output sample falls between two input samples, and at
 * a whole-numbered rate there are few such places (147 at 44.1 kHz), so they
 * are worked out once. Other rates work them out for every output sample. */
#define MAX_PHASES 1024

static void sinc_weights(double frac, double cutoff, int half, double *h)
{
    for (int m = 0; m < 2 * half; m++) {
        double d = frac + (half - 1 - m);
        double x = PI * d * cutoff;
        double sinc = fabs(x) < 1e-9 ? 1.0 : sin(x) / x;
        h[m] = cutoff * sinc * (0.5 + 0.5 * cos(PI * d / half));
    }
}

int pm_resampler_init(pm_resampler *rs, double rate)
{
    double step = 48000.0 / rate;
    rs->rate = rate;
    rs->cutoff = step > 1.0 ? 1.0 / step : 1.0;
    rs->half = (int)(24 / rs->cutoff);
    rs->phases = 0;
    long whole = (long)rate;
    if (whole == rate) {
        long a = 48000, b = whole;
        while (b) { long t = a % b; a = b; b = t; }
        if (whole / a <= MAX_PHASES) rs->phases = (int)(whole / a);
    }
    size_t rows = rs->phases ? (size_t)rs->phases : 1;      /* one as scratch */
    rs->weights = malloc(sizeof *rs->weights * rows * 2 * (size_t)rs->half);
    if (!rs->weights) return 0;
    for (int p = 0; p < rs->phases; p++)
        sinc_weights((double)p / rs->phases, rs->cutoff, rs->half, rs->weights + (size_t)p * 2 * rs->half);
    return 1;
}

void pm_resampler_free(pm_resampler *rs) { free(rs->weights); }

static float *resample(const pm_resampler *rs, const float *in, int n_in, int *n_out)
{
    double step = 48000.0 / rs->rate;
    int half = rs->half;
    int n = (int)ceil(n_in / step);
    float *out = calloc((size_t)(n > 0 ? n : 1) * 2, sizeof *out);
    if (!out) return NULL;
    *n_out = n;
    if (rs->rate == 48000.0) {
        memcpy(out, in, sizeof *out * 2 * (size_t)n);
        return out;
    }
    long long whole = (long long)rs->rate, every = rs->phases ? whole / rs->phases : 1;
    for (int i = 0; i < n; i++) {
        int c;
        const double *h = rs->weights;
        if (rs->phases) {
            long long at = i * 48000LL;                     /* position, in 1/rate */
            c = (int)(at / whole);
            h += (size_t)(at % whole / every) * 2 * half;
        } else {
            double t = i * step;
            c = (int)t;
            sinc_weights(t - c, rs->cutoff, half, rs->weights);
        }
        int first = c - half + 1;
        int from = first < 0 ? -first : 0, to = first + 2 * half > n_in ? n_in - first : 2 * half;
        double l = 0, r = 0;
        for (int m = from; m < to; m++) {
            l += h[m] * in[2 * (first + m)];
            r += h[m] * in[2 * (first + m) + 1];
        }
        out[2 * i] = (float)l;
        out[2 * i + 1] = (float)r;
    }
    return out;
}

float *pm_decode_attack(const uint8_t *packets, size_t bytes, int n_packets, int preskip,
                        int frames48, float scale, const pm_resampler *rs, int *frames_out)
{
    float *pcm = malloc(sizeof *pcm * 2 * 960 * (size_t)n_packets);
    float *out = NULL;
    if (pcm && preskip + frames48 <= pm_opus_decode(packets, bytes, n_packets, pcm)) {
        for (int i = 0; i < frames48 * 2; i++) pcm[2 * preskip + i] *= scale;
        out = resample(rs, pcm + 2 * preskip, frames48, frames_out);
    }
    free(pcm);
    return out;
}
