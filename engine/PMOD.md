# The `.pmod` file format, versions 1 and 2

A `.pmod` file holds one instrument. Each stored sample (one recorded note at one
velocity layer) is described by three things:

1. **modes**: damped sinusoids with a stereo amplitude, which carry most of the sound;
2. **noise levels**: how loud the remaining broadband noise is, per band and time;
3. **attack audio**: the first 100 ms of what the modes do not explain, as Opus.

A table of **regions** says which sample each key and velocity layer uses.

There are two versions, with the same overall layout:

- **1**: up to 4 velocity layers, each standing for the same MIDI velocity on every
  key. Sample levels are whatever the sample library chose; the player's velocity
  gain makes the dynamics.
- **2**: up to 16 layers per key, each recording with its own velocity, and each
  sample with a `level` that restores how loud it was recorded. Recordings are
  expected to follow level ∝ (velocity / 127)².

The writer is `analysis/export.py`. The readers are `engine/pm_model.c` and its JavaScript port,
`web/pmod.js`.
`splendid.pmod` (version 1, 226 samples, 4 layers) is 1.14 MB.

## Conventions

- All numbers are little endian. `u8`, `u16`, `u24`, `u32` are unsigned, `i8` is
  signed, `f32` is IEEE single precision. There is no alignment or padding except
  where a `pad` field is listed.
- *Source rate* is the sample rate of the recordings, stored in the header.
- *Recording time* `t` is in seconds from the first sample of the original recording.
- Amplitudes are linear, with 1.0 = full scale of the original recording.
- Channel 0 is left and channel 1 is right.

## Layout

The file is a header, three tables, the regions and then the samples, with nothing
between them or after them.

### Header (32 bytes)

| Type | Field | Meaning |
|---|---|---|
| 4 bytes | `magic` | `PMOD` |
| u32 | `version` | 1 or 2 |
| f32 | `source_rate` | Hz (44100 here) |
| u32 | `n_layers` | velocity layers, 1 to 4; version 2: most layers of any key, 1 to 16 |
| u32 | `n_times` | noise time points, 1 to 16 |
| u32 | `n_bands` | noise bands, 1 to 32 |
| u32 | `n_samples` | stored samples, at most 4096 |
| u32 | `n_regions` | regions, at most 2048 |

### Tables

| Type | Field | Meaning |
|---|---|---|
| f32[`n_layers`] | `layer_centre` | **version 1 only**: MIDI velocity that each layer represents, softest first |
| f32[`n_times`] | `times` | recording times of the noise levels, ascending, starting at 0 |
| f32[`n_bands` + 1] | `band_edge_hz` | edges of the noise bands, ascending, starting at 0 |

### Region (12 bytes, `n_regions` of them)

| Type | Field | Meaning |
|---|---|---|
| u8 | `layer` | version 1: index into `layer_centre`. Version 2: MIDI velocity of the recording, 1 to 127 |
| u8 | `lokey` | first MIDI key covered |
| u8 | `hikey` | last MIDI key covered (inclusive) |
| u8 | `keycentre` | key at which the sample plays at its recorded pitch |
| u16 | `sample` | index of the sample, from 0 |
| u16 | `offset` | playback starts this many source-rate samples into the recording |
| f32 | `damper_seconds` | time to fall 60 dB after release; 0 = the key has no damper |

If two regions cover the same key and layer (or velocity), the first one counts. The damper time
is a property of the key, so the regions of all layers of a key should agree.

### Sample (`n_samples` of them, variable length)

| Type | Field | Meaning |
|---|---|---|
| u32 | `n_modes` | at most 100000 |
| u32 | `frames` | length of the original recording, in source-rate samples |
| u8 | `n_times` | noise time points stored here, 1 to the header's `n_times` |
| 3 bytes | `pad` | zero |
| f32 | `level` | **version 2 only**: multiply the mode amplitudes, the noise amplitude (add 20 log10 `level` dB) and the attack by this |
| 8 bytes × `n_modes` | modes | see below |
| i8[`n_times`][2][`n_bands`] | `noise` | indexed by time, channel, band |
| f32 | `attack_scale` | gain to apply to the decoded attack |
| u32 | `attack_frames` | length of the attack at 48 kHz, at most 480000 |
| u16 | `preskip` | decoded samples to discard first |
| u16 | `n_packets` | number of Opus packets |
| packets | | `n_packets` × (u16 `bytes`, then `bytes` of data) |

### Mode (8 bytes)

| Type | Field | Decoded value |
|---|---|---|
| u24 | `freq_code` | frequency `f = 2^(freq_code / 60000)` Hz (steps of 0.02 cent) |
| u8 | `decay_code` | decay rate `σ = exp((decay_code − 128) × 0.05)` 1/s (steps of 5 %) |
| u8 | `db_left` | amplitude `A = 10^((db_left × 0.5 − 115) / 20)` |
| u8 | `phase_left` | phase `φ = phase_left × 2π / 256` |
| u8 | `db_right` | as `db_left` |
| u8 | `phase_right` | as `phase_left` |

The writer sorts modes with the longest audible first. A reader may use that to
stop computing dead modes early, but must not depend on it for correctness.

## Reconstructing a sample

The output for channel `c` at recording time `t` is

    y_c(t) = modes_c(t) + attack_c(t) + h(t) · noise_c(t)

### Modes

    modes_c(t) = Σ  A_c · exp(−σ t) · cos(2π f t + φ_c)

The sum is faded in linearly over the first 2 ms.

### Attack

1. Decode all packets with one Opus decoder: 48 kHz, stereo, 960 samples per packet.
2. Discard the first `preskip` samples and keep the next `attack_frames`.
3. Multiply by `attack_scale`.
4. Resample from 48 kHz to the output rate.

The result starts at `t` = 0. It is the recording minus the modes, and its fade-out
(unity until 60 ms, then a quarter cosine down to zero at 100 ms) is already in the
audio. Do not apply it again.

### Noise

Only the noise fade-in is applied by the reader:

| `t` | `h(t)` |
|---|---|
| below 0.06 s | 0 |
| 0.06 to 0.1 s | `sin(π/2 · (t − 0.06) / 0.04)` |
| above 0.1 s | 1 |

**What a stored value means.** `level = 1.5 × i8` dB, and `P = 10^(level / 10)` is
the mean power per bin of the noise in a short-time Fourier transform with a
1024-point periodic Hann window at the source rate, normalised by the window sum:
`P = E|FFT(window · x) / Σwindow|²`, one channel, positive frequencies not doubled.
Convert it to the signal variance of one band with

    variance = P × (1024 / 1.5) × (band width in Hz) / (source_rate / 2)

**Bands.** Band edges sit half a bin below the first bin of each band, so the band
covers bins `e[b]` to `e[b+1] − 1` of the 1024-point transform, where
`e[0] = 0` and `e[b] = floor(band_edge_hz[b] × 1024 / source_rate + 0.5)` for
`b > 0`. The top edge lies above Nyquist.

**Interpolation.** Levels run linearly in dB between the entries of `times` and stay
at the last stored value after it. Across frequency they run linearly in dB between
band centres, `(e[b] + e[b+1] − 1) / 2` in bins, and are flat outside the first and
last centre.

A player that generates each band as flat noise, as `pm_model.c` does, must give
the band the same total power as the interpolated curve: average `10^(level / 10)`
over the band's bins. Using the stored value directly comes out too loud.

## Playing a key

For a region, let `ratio = 2^((key − keycentre) / 12)` and
`t0 = offset / source_rate`. At `τ` seconds after note-on the recording time is
`t = t0 + ratio · τ`. This means:

- frequencies and decay rates are multiplied by `ratio`, and each mode starts with
  the amplitude and phase it has at `t0`;
- the attack audio is read from `t0` at `ratio` times normal speed;
- noise levels are looked up at `t`, but the noise spectrum is **not** transposed;
- modes that land near or above Nyquist are skipped (the engine: from 0.49 × rate).

The stored levels are those of the recordings. Loudness against velocity is not in
the file: the player applies it.

## What the player adds

These are choices made by `engine/`, not part of the format. Another reader may do
them differently.

- Velocity gain `(velocity / 127)²`, and an output gain. For version 2 the
  recordings already carry that law, so the gain is `(velocity / v)²`, where `v`
  is the velocity of the take, or between two takes their geometric interpolation.
- Between two layer centres: the nearer layer's modes, with one gain per partial
  toward the other layer, and noise levels interpolated in dB.
- Version 1: a low-pass filter below the softest layer's centre.
- After `frames` is reached: modes fade out over 2 s, noise over 1 s.
- Damper, half-pedal, re-strike and voice-stealing behaviour.
- Sympathetic resonance, built at load time from the modes.

## Changing the format

The following are fixed by both versions and are **not** stored in the file: the
frequency, decay, amplitude and phase codes, the 1.5 dB noise step, the 1024-point
Hann definition of noise power, the 0.1 s attack with its 0.06 s crossover, and
48 kHz Opus in 960-sample packets. Changing any of them, or the layout, needs a new
version number and a matching change in `export.py`, `pm_model.c` and `web/pmod.js`.

The limit of 16 layers per key comes from the engine (`PM_MAX_LAYERS`).
