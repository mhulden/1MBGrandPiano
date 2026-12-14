/* pianomodel: real-time player for modal piano models (.pmod).
 *
 * Plain C99. A host (command line tool, VST3 wrapper, ...) needs only this header.
 *
 *   pm_model  : the loaded instrument. Read-only after loading, so any number of
 *               engines (plugin instances) may share one.
 *   pm_engine : playing state. Single-threaded: call everything that takes an
 *               engine from the audio thread. None of those calls allocates,
 *               locks or does I/O.
 *
 * Events take effect at the start of the next pm_engine_render call. For sample
 * accurate timing, render up to the event, send it, render the rest.
 */
#ifndef PIANOMODEL_H
#define PIANOMODEL_H

#include <stddef.h>

#ifdef __cplusplus      /* only so that a C++ host such as JUCE can link to us */
extern "C" {
#endif

typedef struct pm_model pm_model;
typedef struct pm_engine pm_engine;

/* Build a model for one output sample rate. `data` is only read during the call,
 * so it may come from a file, a plugin's embedded binary data, and so on.
 * Returns NULL on failure and, if err is not NULL, writes a message there. */
pm_model *pm_model_load(const void *data, size_t size, double sample_rate, char *err, size_t errlen);
pm_model *pm_model_load_file(const char *path, double sample_rate, char *err, size_t errlen);
void pm_model_free(pm_model *model);        /* free all engines using it first */

pm_engine *pm_engine_create(const pm_model *model, int max_voices);
void pm_engine_free(pm_engine *engine);

void pm_engine_note_on(pm_engine *engine, int midi_key, int velocity);   /* velocity 0 = off */
void pm_engine_note_off(pm_engine *engine, int midi_key);
void pm_engine_sustain(pm_engine *engine, float amount);    /* 0 up ... 1 down, half pedal between */
/* The middle pedal: the keys held when it goes down keep their dampers up until it is let go. */
void pm_engine_sostenuto(pm_engine *engine, int down);
/* The left pedal, 0 up to 1 down: affects the notes struck while it is down. */
void pm_engine_soft(pm_engine *engine, float amount);
void pm_engine_all_notes_off(pm_engine *engine);            /* dampers on every voice */
void pm_engine_reset(pm_engine *engine);                    /* silence immediately */

/* Overwrites `left` and `right` with the next `frames` samples. Any length. */
void pm_engine_render(pm_engine *engine, float *left, float *right, int frames);

int pm_engine_active_voices(const pm_engine *engine);
int pm_engine_is_silent(const pm_engine *engine);   /* no voices and no strings still ringing */

typedef enum {
    PM_PARAM_GAIN,          /* output gain, linear                          default 0.35 */
    PM_PARAM_NOISE,         /* level of the modelled recording noise, 0..   default 1   */
    PM_PARAM_ATTACK,        /* level of the stored hammer transient, 0..    default 1   */
    PM_PARAM_DAMPER,        /* damper speed multiplier                      default 1   */
    PM_PARAM_VEL_CURVE,     /* gain = (velocity/127)^curve                  default 2   */
    PM_PARAM_RESONANCE,     /* sympathetic resonance switch: 0 off, 1 on    default 1   */
    PM_PARAM_RESONANCE_LEVEL, /* ... and its loudness, 0..                  default 1   */
    PM_PARAM_COUNT
} pm_param;

void pm_engine_set_param(pm_engine *engine, pm_param param, float value);
float pm_engine_get_param(const pm_engine *engine, pm_param param);

#ifdef __cplusplus
}
#endif
#endif
