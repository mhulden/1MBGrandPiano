# Methodology: compressing a sampled grand into a modal model

A recipe for turning any multisampled piano into a model of about 1 MB. Developed on
SplendidGrandPiano (see `DESIGN.md` for the reasoning behind the representation).

## Representation

One entry per sample (key × velocity layer):

| Part | Contents | Stored as |
|---|---|---|
| Modes | frequency f, decay σ, complex amplitude per channel | 8 bytes per stereo mode: f 3, σ 1, (dB, phase) × 2 |
| Attack residual | recording minus modes, first 100 ms (fade-out over the last 40 ms) | Opus, 96 kb/s, one short stream per sample in the `.pmod` |
| Noise tail | level per time point, channel and band (up to 14 × 2 × 22) | 1.5 dB steps |

Playback: `modes + residual·g(t) + shaped_noise·sqrt(1 - g(t)²)`, where g is the residual fade window.

## Pipeline

    python analysis/run.py                    # 1. CPU fit        -> out/encoded_init.pkl
    python analysis/refine.py                 # 2. GPU refinement -> out/encoded.pkl
    python analysis/run.py out/encoded.pkl    # 3. evaluate, write out/listen/encoded/

### 1. Initial fit (CPU, `analysis/modal.py`)

1. **Candidate peaks** from spectra of three windows (0.03-0.5 s, 0.1-2.5 s, 1-6 s), up to 160,
   at least `clip(0.4·f0, 7, 80)` Hz apart, 10 dB above the local median. No harmonic model is
   assumed, so inharmonicity, soundboard and longitudinal modes need no special handling.
2. **Per candidate:** cut out its band by FFT, decimate, and run ESPRIT (order 6, both channels
   sharing poles). Keep only poles between the midpoints to the neighbouring candidates.
3. **Second pass** on what the first pass left over.
4. **Joint amplitude fit** of all modes by weighted least squares with the poles fixed. The Gram
   matrix is a geometric series, so this is cheap.
5. Initial noise levels from the residual, capped by the floor between partials of the original.

### 2. Refinement (GPU, `analysis/refine.py`)

600 Adam steps per sample with a cosine schedule, over f, log σ, complex a and the noise levels.

- **Loss:** L1 on log power plus a 0.5-weighted linear magnitude term, STFT sizes 512, 2048 and 8192,
  on left, right and mid. Bins are weighted by 1/(f + 500 Hz), frames before 80 ms by 0.2, and a small
  waveform term over the first 100 ms keeps the attack residual small.
- **Noise without random signals:** the predicted power is `|STFT(modes)|² + ln2·N`. The factor ln2
  makes the L1 log loss match the noise median, so levels are not biased.
- **Memory:** synthesis is a block-factorised complex matrix product. Test notes peaked at 0.7 GB.
  `GPU_CAP_BYTES` (2 GB) limits it, and the script waits and retries if the GPU is full.
- Phases for synthesis are computed in float64. float32 is not accurate enough over 500k samples.

### 3. Optional: trim for size and CPU

    python analysis/refine.py --keep 0.45     # -> out/encoded_trim.pkl

Keeps the strongest 45 % of modes of each refined fit and refines again, so the survivors and the
noise tail compensate. About half the mode data and playback cost for a small loss (see results).

### 4. Continuous velocity (`analysis/velocity.py`)

Fit every layer separately, then at playback take the nearer layer's modes and apply one gain per
partial that moves its level (energy over the first second, beating included) toward the other
layer's, limited to ±24 dB. Noise levels are interpolated in dB. The attack residual comes from the
nearer layer, scaled by the overall level change of its modes. Then apply the instrument's velocity gain law, here (v/127)².

Set `CENTRE` to the middle of each layer's velocity range. This SFZ also makes an extra soft layer
below velocity 40 with a 1 kHz low-pass; the engine imitates it by closing a low-pass gradually below
the softest layer's centre.

Test it by leaving one layer out and predicting it from its neighbours.

### 5. Export and play (`analysis/export.py`, `engine/`)

    python analysis/export.py && make && python analysis/check_engine.py

The exporter reads key ranges, start offsets and damper times from the SFZ region files, so for
another instrument adapt `sfz_regions()`. `check_engine.py` must pass; it names particular layers
and keys of this instrument, so adapt those too. The file format is in `engine/PMOD.md`.

To play the model in a browser, copy it to `web/` (`make web` does this for `out/splendid.pmod`) or
choose it with the page's file button.

Things the engine adds at playback need nothing from the fit, so they carry over to another piano:

- **Sympathetic resonance** is built at load time from each key's strongest modes. Its overall level
  (`COUPLING` in `pm_resonance.c`) was set by judgement and may need changing.
- **Dampers and pedal:** damper times come from the regions, but the half-pedal curve is this SFZ's,
  written into `pm_engine.c` (and `web/pmod.js`).

## Applying it to another piano

1. **Loader.** Change `INST`, `LAYERS` and `regions()` in `analysis/common.py`. It must return
   `{(layer, midi_key): path}`.
2. **Check the key numbering.** f0 is taken as `440·2^((key-69)/12)` and only sets peak spacing, so
   tuning stretch is harmless, but an octave error is not.
3. **Look at the samples first:** level over time and a long-window spectrogram for a few bass, middle
   and treble notes. Find out about loops, fade-outs, noise gates, trimmed tails and release samples.
   - *Looped tails* or *fade-outs* are not decaying exponentials. Trim them off or model the envelope
     separately.
   - *A recording noise floor* is expected. It goes into the noise tail and can be muted at playback.
4. **Check these constants** in `modal.py`: `SR` (assumed 44.1 kHz), `max_peaks`, the 12 s fit limit,
   `TIMES` (noise breakpoints, up to 20 s) and the σ limits. Longer or higher-resolution samples will
   need larger values. The engine takes at most 4 velocity layers (`PM_MAX_LAYERS`).
5. Run the three steps, then **listen**, and compare spectrograms (`analysis/plot.py`).

## Lessons from development (do not repeat these)

| Mistake | Symptom | Fix |
|---|---|---|
| Frequencies stored to 0.3 cent | Beating drifts; error after 5 s 2.5 dB instead of 1.4 | 0.02 cent (3 bytes) |
| ESPRIT order 3 per band | Poles wasted on neighbours' leakage | Order 6, keep only poles inside own band |
| Per-band amplitudes extrapolated to t = 0 | Fast modes overshoot the attack | Joint least squares over all modes |
| Weighting that fit by 1/energy | Loud early part under-fitted | Weight by 1/sqrt(energy), ridge 1e-4 |
| Noise level = band mean of residual | Broadband hiss around partials | Median over bins and frames |
| Residual used directly as noise | Fit errors replayed as noise | Cap at original's inter-partial floor, then optimise |
| Judging by third-octave error alone | Missed the hiss completely | Also use spectrograms and the floor-excess metric |
| CPU fit alone | Late decay too quiet and poorly shaped | GPU refinement |
| Engine's noise flat within each band, band edges half a bin high | Floor 3-6 dB too loud | Match band power to the fitted shape; edges at bin boundaries |

## Evaluation

- **Third-octave error:** mean absolute level difference, 32 ms frames, bands within 50 dB of the
  peak; median over samples; reported for attack, up to 2 s, 2-5 s and after 5 s.
- **Floor excess:** model minus original level between partials. Positive means added hiss.
- **Waveform SNR** of modes alone, 0.2-2 s. Useful for debugging, a poor guide to perception.
- The refinement optimises against the same recordings it is scored on. That is intended for
  compression, and the metrics differ from the loss, but they are not a substitute for listening.

## Tried and rejected: sharing modes across velocity layers (`analysis/joint.py`)

Layers agree to about 1 cent on strong partials, but weak modes are mostly specific to each fit, so a
shared mode served only 1.3-1.9 layers. On eight keys:

| Fit | Mode data | Error after 5 s |
|---|---|---|
| Per layer, all modes | 103 kB | 1.7 dB |
| Per layer, 45 % of modes | 46 kB | 1.7 dB |
| Shared f and σ | 83 kB | 2.3 dB |
| Shared plus per-layer corrections | 113 kB | 2.0 dB |

It did not blend velocities better either. Blending matched modes one by one also failed (5.4 dB on
a left-out layer against 2.6 dB for the per-partial gain): unmatched modes drop out and the phases
of close pairs stop cancelling as they did.

## Reference results (SplendidGrandPiano, 226 samples)

1.05 MB. Median third-octave error 0.7 dB (attack), 1.4 dB (to 2 s), 1.6 dB (2-5 s), 1.5 dB
(after 5 s); floor excess +2.5 dB. CPU fit about 4 minutes, refinement about 40 minutes.
Trimmed: 0.70 MB, 0.7 / 1.6 / 1.5 / 1.4 dB, floor excess +3.0 dB.
The exported `.pmod` is 1.14 MB, 227:1 against the samples as 16-bit PCM and 68:1 against FLAC.
Use these to judge whether a new piano has encoded properly.

## Not covered yet

- Release and pedal noises.
- Soft and sostenuto pedals.
- Dampers acting faster on high partials than on low ones.
- Interpolating unsampled keys: they are transposed from a sampled neighbour.
