# Compact piano model: design notes

Goal: a sampled grand in a few MB, cheap to play back, with offline optimisation on the GPU if useful.
Source material: [SplendidGrandPiano](https://github.com/sfzinstruments/SplendidGrandPiano) (public domain per its README),
226 stereo 44.1 kHz samples, 4 velocity layers, 1461 s, 258 MB as 16-bit PCM.

## Recommendation

Merge the two approaches. Model the **whole note, attack included,** as decaying sinusoids, and store only
what that model misses.

    note(t) = Σ_k Re[ a_k · exp((-σ_k + j2πf_k) t) ]     modes: shared f, σ; complex a_k per channel
            + attack_residual(t)                          first 50-200 ms, stored as Opus
            + shaped_noise(t)                             band levels at a few log-spaced times

Compared with "play a sample, then crossfade into synthesis":

- There is no handover to hide. The modes run from t = 0 with the right phase.
- The stored audio is only the difference (hammer thump, noise), which is quieter than the note.
- Piano partials beat and decay in two stages. Several close modes per partial give both for free,
  with no envelopes or LFOs.

## Status

The pipeline, the `.pmod` format ([engine/PMOD.md](engine/PMOD.md)), the C engine with sympathetic
resonance ([engine/README.md](engine/README.md)) and a browser player
([web/README.md](web/README.md)) are in place.

`splendid.pmod` is **1.14 MB**: 227:1 against the samples as 16-bit PCM (258 MB) and 68:1 against the
FLAC files (77 MB). Unlike FLAC it is lossy.

## What was measured

All 226 samples encoded, 100 ms stored attack, after GPU refinement:

| Part | Size |
|---|---|
| Modes (median 276 per sample, max 1349; 8 bytes each) | 0.64 MB |
| Attack residual (Opus, 96 kb/s) | 0.30 MB |
| Noise levels | 0.11 MB |
| **Total** | **1.05 MB** |

This is the Python estimate, with all attacks coded as one Opus stream. The `.pmod` file codes each
attack on its own and adds headers and tables, which makes it 1.14 MB.

Third-octave level error, median over samples:

| | attack | to 2 s | 2-5 s | after 5 s |
|---|---|---|---|---|
| CPU fit, frequencies at 0.3 cent | 0.8 | 3.3 dB (to 2 s) | 6.4 dB (after 2 s) | |
| CPU fit, frequencies at 0.02 cent | 0.8 | 2.6 | 5.3 | 5.7 |
| **Plus GPU refinement** | **0.7** | **1.4** | **1.6** | **1.5** |

| Stored attack | Total | Error: attack / to 2 s / 2-5 s / after 5 s |
|---|---|---|
| 50 ms | 0.91 MB | 0.8 / 1.5 / 1.6 / 1.5 dB |
| 100 ms | 1.05 MB | 0.7 / 1.4 / 1.6 / 1.5 dB |
| 200 ms | 1.35 MB | 0.6 / 1.1 / 1.6 / 1.5 dB |

**Smaller variant.** Keeping the strongest 45 % of modes and refining again
(`refine.py --keep 0.45`) gives **0.70 MB** (median 124 modes per sample, max 606) with errors of
0.7 / 1.6 / 1.5 / 1.4 dB and 3.0 dB floor excess instead of 2.5. It also roughly halves playback cost.
It predicts left-out velocity layers worse (3.1 against 2.6 dB), so the full fit is the default.

**Continuous velocity.** `velocity.py` takes the nearer layer's modes and gives each partial one gain
that moves its level toward the other layer's. Predicting a left-out layer from its neighbours
(102 cases, loudness matched, attack / 0.1-3 s):

| Method | Error |
|---|---|
| Per-partial level shift | 3.4 / 2.6 dB |
| Nearest layer's recording, rescaled | 4.3 / 2.7 dB |
| Crossfade of the two neighbouring recordings | 4.1 / 3.8 dB |

The spectrum changes by 0.11 dB per velocity unit, including where the nearer layer changes, against
a 3.3 dB jump between layer recordings. Sweeps to listen to: `out/listen/velocity/`.

**Sharing partials across layers was tried and dropped:** only strong modes line up between layers,
so the shared fit was larger than a trimmed per-layer fit and less accurate.

- Playback kernel (`analysis/bench.c`): 16384 simultaneous modes in stereo take 28 % of one core of
  this machine. 64 voices of median size is about 18000 modes.
- Run time: CPU fit about 4 minutes, GPU refinement about 40 minutes on a shared GB10.
- Listening: the first CPU prototype was judged excellent apart from the late decay, and the engine's
  rendering of the refined model "very nice". The trimmed variant has not been judged.

## Known weaknesses

1. **The largest per-note errors are rumble below 50 Hz in the treble.** At 2-5 s the 90th
   percentile is 7 dB and the worst note 18 dB, but in 20 of the 21 notes above that percentile
   the only content left within 50 dB of the note's peak is below 50 Hz. The four worst reproduce
   it 13-18 dB too low. Ignoring everything below 50 Hz, the 90th percentile is 4.2 dB and the
   worst note 13 dB (from a single time-frequency point).
2. **Slightly more level between partials** than the original (2.5 dB median).
3. **The fit is not physical.** Modes are whatever explains each file, so they cannot yet be
   interpolated between notes. Velocity blending works at the level of partials (above), but its
   gain over reusing the neighbouring recording is small in the sustain.
4. Not modelled: release and pedal noises, soft and sostenuto pedals, and dampers acting faster on
   high partials. Keys without a sample are transposed from a neighbour, not interpolated.
5. The level of the sympathetic resonance is set by judgement; the samples give nothing to fit it to.

## Next steps, in order

1. **Play it** from a MIDI keyboard, in the browser or with `pm_play`, and note what sounds wrong.
   If size or CPU matters, judge the trimmed variant too.
2. **Organise modes by string partial** (f_n ≈ n·f0·√(1+B n²), plus a list of extra soundboard and
   longitudinal modes), so that missing keys can be interpolated.
3. **JUCE VST3 wrapper** around the C engine (`engine/README.md`).

## The players

`engine/` is a C99 library with a small host-independent API, plus a MIDI-file renderer and a live
ALSA player in `tools/`. Its model file is 1.14 MB. At layer velocities and between them its modes match
the Python decoder (36-76 dB signal to difference), and against the recordings it scores
0.7 / 1.4 / 1.4 / 1.3 dB. Sympathetic resonance is a switchable engine feature; its level is set by
judgement, not measurement. See `engine/README.md`.

`web/` plays a `.pmod` in the browser from a MIDI keyboard, running the C engine compiled to
WebAssembly. It also keeps a JavaScript port of the engine for reference, and has an optional reverb
that is part of the page only.

## Alternatives

- **Digital waveguides:** cheaper per note and elegant, but fitting dispersion, loss filters and
  coupled strings to recordings is much harder, and the match is usually looser. Worth it only if the
  modal bank turns out too expensive, which the benchmark does not suggest.
- **Neural synthesis (DDSP with a network):** can be small, but costs more CPU and is harder to debug.
  The differentiable fitting is the useful part, and the GPU refinement uses it without a network.

## Running it

    git clone --depth 1 https://github.com/sfzinstruments/SplendidGrandPiano data/SplendidGrandPiano
    python3 -m venv .venv && .venv/bin/pip install numpy scipy soundfile matplotlib
    .venv/bin/pip install torch --index-url https://download.pytorch.org/whl/cu130
    .venv/bin/python analysis/run.py      # CPU fit; needs ffmpeg with libopus
    .venv/bin/python analysis/refine.py   # GPU refinement
    .venv/bin/python analysis/run.py out/encoded.pkl
    .venv/bin/python analysis/plot.py     # out/spectrograms_encoded.png
    .venv/bin/python analysis/velocity.py out/encoded.pkl   # held-out test and sweeps
    .venv/bin/python analysis/export.py   # out/encoded.pkl -> out/splendid.pmod
    make                                  # C engine, pm_render, pm_play
    .venv/bin/python analysis/check_engine.py
    make serve                            # browser player (see web/README.md for what it needs)

`analysis/modal.py` holds the codec, `run.py` the evaluation, `diag.py` level-over-time checks.
`METHODOLOGY.md` is the recipe for applying this to another piano.
