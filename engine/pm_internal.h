#ifndef PM_INTERNAL_H
#define PM_INTERNAL_H

#include <stdint.h>
#include "pianomodel.h"

#define PM_KEYS 128
#define PM_MAX_LAYERS 16            /* velocity layers of one key */
#define PM_MAX_TIMES 16
#define PM_MAX_BANDS 32
#define PM_BLOCK 64                 /* internal control block, samples */
#define PM_LANES 8                  /* modes processed side by side (SIMD) */
#define PM_NOISE_LEN 32768          /* looped band-noise tables; power of two */
#define PM_HOP 512                  /* spectral synthesis: samples per frame ... */
#define PM_FFT (4 * PM_HOP)         /* ... from an inverse FFT this long, of which the middle half is used */
#define PM_TAPS 8                   /* spectrum bins per mode and frame */

/* The recording itself: one per sample in the file. */
typedef struct {
    int n_modes, n_times;
    double seconds;                 /* length of the original recording */
    float *freq, *sigma;            /* Hz, 1/s */
    float *aL_re, *aL_im, *aR_re, *aR_im;
    float *noise_db;                /* [time][2][band] */
    float *attack;                  /* interleaved stereo at the output rate */
    int attack_frames;
} pm_sample;

/* One layer of one key, ready to play: transposed and at the output rate.
 * Mode arrays are padded to a multiple of PM_LANES and sorted longest-lived first. */
typedef struct {
    const pm_sample *sample;        /* NULL if this layer does not cover the key */
    int n, padded;
    double ratio;                   /* playback speed relative to the recording */
    double start;                   /* seconds skipped at the start (SFZ offset) */
    float velocity;                 /* MIDI velocity this layer stands for */
    float *cr, *ci;                 /* per-sample rotation e^{(-sigma + i w)/rate} */
    float *aL_re, *aL_im, *aR_re, *aR_im;
    float *z0_re, *z0_im;           /* phasor at the start time */
    float *life;                    /* seconds until inaudible */
    float *gain_up, *gain_down;     /* dB toward the next / previous layer, per mode */
    float *hr, *hi;                 /* rotation per frame, (cr + i ci)^PM_HOP */
    float *tap;                     /* PM_TAPS complex bins per mode: its spectrum in one frame */
    int *bin;                       /* the first of them */
} pm_program;

#define PM_PARTIALS 24              /* resonators per key, a multiple of PM_LANES */

/* The open strings of one key, for sympathetic resonance. */
typedef struct {
    int n;
    float freq[PM_PARTIALS];
    float cr[PM_PARTIALS], ci[PM_PARTIALS];     /* rotation per sample */
    float in[PM_PARTIALS];                      /* coupling */
    float outL[PM_PARTIALS], outR[PM_PARTIALS];
} pm_bank;

typedef struct {                                /* playing state of all banks */
    float re[PM_KEYS][PM_PARTIALS], im[PM_KEYS][PM_PARTIALS];
    char ringing[PM_KEYS];
} pm_resonance;

struct pm_model {
    double rate, source_rate;
    int n_layers, n_times, n_bands, n_samples;
    int recorded_dynamics;          /* version 2: samples keep their recorded levels */
    float centre[PM_MAX_LAYERS];    /* version 1: the velocity of each layer */
    float times[PM_MAX_TIMES];
    float band_hz[PM_MAX_BANDS + 1];
    float band_var[PM_MAX_BANDS];   /* sample variance of a band per unit STFT power */
    float damper_rate[PM_KEYS];     /* 1/s; 0 = undamped */
    pm_sample *samples;
    pm_program program[PM_KEYS][PM_MAX_LAYERS];
    float *noise;                   /* [band][PM_NOISE_LEN], unit variance */
    int max_padded;
    pm_bank bank[PM_KEYS];
    float twiddle[2][PM_FFT];       /* the inverse FFT's factors, stage by stage (cos, sin) */
    short bitrev[PM_FFT];           /* the FFT's output order */
    float shape[2 * PM_HOP];        /* Hann over the kernel window: makes frames overlap-add to one */
};

/* pm_resonance.c */
int pm_resonance_build(pm_model *m);
void pm_resonance_clear(pm_resonance *res);
void pm_resonance_key(const pm_model *m, pm_resonance *res, int key, const float *drive,
                      float open, float damping, float *left, float *right, int frames);

/* Decode `n_packets` (u16 length + data each) of 48 kHz stereo Opus, 960 frames per
 * packet, into `pcm`. Returns the frames decoded, or -1. Implemented in pm_codec.c
 * with libopus, or by the host when built with PM_EXTERNAL_OPUS. */
int pm_opus_decode(const uint8_t *packets, size_t bytes, int n_packets, float *pcm);

/* pm_codec.c: conversion from 48 kHz to the engine's rate, shared by all samples of a load. */
typedef struct { double rate, cutoff, *weights; int half, phases; } pm_resampler;
int pm_resampler_init(pm_resampler *rs, double rate);
void pm_resampler_free(pm_resampler *rs);

/* pm_codec.c: Opus packets -> interleaved stereo float at the resampler's rate. Returns malloc'd memory. */
float *pm_decode_attack(const uint8_t *packets, size_t bytes, int n_packets, int preskip,
                        int frames48, float scale, const pm_resampler *rs, int *frames_out);

#endif
