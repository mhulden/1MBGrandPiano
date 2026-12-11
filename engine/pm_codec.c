/* Stored attack audio: Opus decoding and sample rate conversion.
 * Everything codec specific is in this file. */
#include <math.h>
#include <stdlib.h>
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

/* windowed-sinc conversion from 48 kHz; only used while loading */
static float *resample(const float *in, int n_in, double rate, int *n_out)
{
    double step = 48000.0 / rate;
    double cutoff = step > 1.0 ? 1.0 / step : 1.0;
    int half = (int)(24 / cutoff);
    int n = (int)ceil(n_in / step);
    float *out = calloc((size_t)(n > 0 ? n : 1) * 2, sizeof *out);
    if (!out) return NULL;
    for (int i = 0; i < n; i++) {
        double t = i * step;
        int c = (int)t;
        double l = 0, r = 0;
        for (int k = c - half + 1; k <= c + half; k++) {
            if (k < 0 || k >= n_in) continue;
            double d = t - k;
            double x = PI * d * cutoff;
            double sinc = fabs(x) < 1e-9 ? 1.0 : sin(x) / x;
            double w = 0.5 + 0.5 * cos(PI * d / half);
            double h = cutoff * sinc * w;
            l += h * in[2 * k];
            r += h * in[2 * k + 1];
        }
        out[2 * i] = (float)l;
        out[2 * i + 1] = (float)r;
    }
    *n_out = n;
    return out;
}

float *pm_decode_attack(const uint8_t *packets, size_t bytes, int n_packets, int preskip,
                        int frames48, float scale, double rate, int *frames_out)
{
    float *pcm = malloc(sizeof *pcm * 2 * 960 * (size_t)n_packets);
    float *out = NULL;
    if (pcm && preskip + frames48 <= pm_opus_decode(packets, bytes, n_packets, pcm)) {
        for (int i = 0; i < frames48 * 2; i++) pcm[2 * preskip + i] *= scale;
        out = resample(pcm + 2 * preskip, frames48, rate, frames_out);
    }
    free(pcm);
    return out;
}
