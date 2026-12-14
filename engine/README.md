# pianomodel engine

A C99 library that plays a `.pmod` modal piano model. The only dependencies are libm and libopus (the browser build leaves libopus out). The file format is specified in [PMOD.md](PMOD.md). The browser player in [../web](../web/README.md) runs this library as WebAssembly, and also has a JavaScript port of it.

    python analysis/export.py     # out/encoded.pkl -> out/splendid.pmod (1.14 MB)
    make                          # build/libpianomodel.a, pm_render, pm_play
    make check                    # sanitizer stress test
    python analysis/check_engine.py      # engine against the Python decoder and the recordings
    make web                      # this library as WebAssembly, for ../web

    build/pm_render out/splendid.pmod song.mid out.wav
    build/pm_render out/splendid.pmod --note 60 90 3 c4.wav
    build/pm_render out/splendid.pmod --bench             # --resonance 0 turns it off
    build/pm_play out/splendid.pmod -d default -m 20:0     # live; see `aconnect -l`

## Files

| File | Contents |
|---|---|
| `pianomodel.h` | the whole public API |
| `pm_model.c` | file loading and everything precomputed per sample rate |
| `pm_engine.c` | voices, dampers, pedal and rendering |
| `pm_resonance.c` | sympathetic resonance of open strings |
| `pm_codec.c` | Opus decoding and resampling of the stored attacks |
| `pm_internal.h` | structures shared by the files above |

Built with `PM_EXTERNAL_OPUS`, the library does not use libopus: the host supplies `pm_opus_decode`
(see `pm_internal.h` and `../web/pm_web.c`).

## Using it from a wrapper

```c
pm_model  *model  = pm_model_load(bytes, size, sample_rate, err, sizeof err);
pm_engine *engine = pm_engine_create(model, 64);

pm_engine_note_on(engine, 60, 90);
pm_engine_sustain(engine, 1.0f);
pm_engine_render(engine, left, right, frames);
```

For a JUCE plugin (not built or tested yet):

- **Loading** allocates and takes about 0.6 s. Do it off the audio thread, and again if the sample
  rate changes. The model bytes can be embedded with BinaryData.
- **processBlock:** render up to each MIDI event's sample position, send the event, carry on.
- **Threads:** one engine belongs to the audio thread. Pass UI parameter changes to it there.
  A model is read-only and can be shared between instances.
- **Denormals:** keep `juce::ScopedNoDenormals` in processBlock.
- **libopus:** link it statically for distribution. Without its headers, `pm_codec.c` declares the
  three functions it needs itself.
- **Compilers:** only built with gcc on Linux/AArch64. MSVC and Apple clang are untested.
- **State:** a plugin should save the `pm_param` values; the engine has no preset format.

## Sympathetic resonance

Strings with their dampers off ring along with the other notes. Two parameters control it:

```c
pm_engine_set_param(engine, PM_PARAM_RESONANCE, 1);        /* checkbox: 0 or 1 */
pm_engine_set_param(engine, PM_PARAM_RESONANCE_LEVEL, 1);  /* slider: 0.. */
```

It is on by default, fades over 50 ms when switched, and costs nothing while off (about 4 % of a
core while on). Each key has up to 24 resonators at its own partial frequencies. A key's strings are
open while it is held, while the pedal is down, or always if it has no damper. A silent key press
is `note_on` with velocity 1. Use `pm_engine_is_silent`, not the voice count, to detect the end of
the tail.

Each resonator is tuned to the mode of its partial that carries the most energy, not the loudest
one. Open strings decay by pitch (`SIGMA_G3` in `pm_resonance.c`, about 3 dB/s at G3 and 4 dB/s at
G4), not at the rate of the struck note. Their level (`COUPLING`) was set by ear against a real
grand, holding G3 silently and striking C3. On the demo piece the resonance sits about 20 dB below
the direct sound.

## Behaviour

- **Velocity** is continuous: the nearer of two layers, with per-partial levels moved toward the other.
- **Keys without a sample** are transposed from the sampled one, as the SFZ maps them.
- **Release:** the whole voice is damped at a per-key rate taken from the SFZ. The top keys have no dampers.
- **Pedal:** continuous, with the SFZ's half-pedal curve. Pressing it again catches notes still ringing.
- **Sostenuto** (`pm_engine_sostenuto`, CC 66): the keys held when it goes down keep their dampers
  up, and their strings open, until it is let go. It catches held keys only, not keys whose dampers
  are up because of the damper pedal.
- **Soft pedal** (`pm_engine_soft`, CC 67, continuous): a note struck with it down is played as if
  3 velocity steps softer, with its partials from about the third up 3 dB weaker. Set from MAESTRO
  recordings, where the pedal takes 1.2 dB off the level and 3.4 dB off the brightness and leaves
  the decay alone (`analysis/uc_*.py`).
- **Soft playing** below velocity 54 closes a low-pass filter gradually (the SFZ switches it at 40).
- **Voices:** a re-struck key fades its old voice over 0.5 s; beyond the limit the quietest is faded.
- **Output** is not limited. The default gain of 0.35 leaves headroom, but dense playing can exceed 1.

Not modelled: release and pedal noises, and
dampers acting faster on high partials than on low ones.

## Cost, one core of an NVIDIA GB10 (ARM)

`pm_render --bench --rate 48000`, with the pedal down and the first 2 s of the notes timed:

| Held voices | Average | Average, resonance off | Worst 256-sample block |
|---|---|---|---|
| 16 | 11 % | 7 % | 17 % |
| 32 | 14 % | 10 % | 29 % |
| 64 | 21 % | 17 % | 54 % |

The worst block is just after the notes start, when no mode has died yet. Rendering the demo piece
peaked at 27 MB of memory. The trimmed model (`export.py out/encoded_trim.pkl`) has fewer than half
the modes.
