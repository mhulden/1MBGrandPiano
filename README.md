# 1MBGrandPiano
<img src="images/1mbgrand-logo.png" alt="A grand piano shaped like a 1MB USB stick" width="25%">

## Squeezing a concert grand into 1MB (doable?)

The goal of this project is to see if a grand piano model can be squeezed into a roughly 1 MB download, be playable with a web interface, while maintaining realistic sound quality.

Click on the screenshot for a live demo of the player. Then load a piano in the app.

<a href="https://mhulden.github.io/1MBGrandPiano"><img src="images/pmod-player-screenshot.png" alt="The browser player: an 88-key keyboard with sound controls" width="50%"></a>

The current smallest piano model file (headroom-close.pmod) is well under 1 MB (789,848). The player is 99K in Wasm.

### Tiny models

If you really need smaller models, there's also a lossy packing strategy in `tiny/` that reduces piano sizes all the way to 100K, roughly, at its highest setting. You can test the tiny models by clicking the screenshot below:

<a href="https://mhulden.github.io/1MBGrandPiano/tiny"><img src="images/tiny-player-screenshot.png" alt="The browser player: an 88-key keyboard with sound controls" width="25%"></a>

## Main approach

A sampled piano is a large pile of recordings. One of the ones used here,
[SplendidGrandPiano](https://github.com/sfzinstruments/SplendidGrandPiano), has 226 of them (different
keys, struck at four strengths), about 258 MB of uncompressed audio.

But a piano note is very structured. After the hammer strikes, what you hear is mostly a few hundred
pure tones, each at its own pitch and each dying away at its own rate. So instead of storing the
sound, we store a recipe for it:

| Ingredient | What it is | Size, roughly |
|---|---|---|
| **Tones** | for each one: pitch, loudness, timing and how fast it fades | 0.6 MB |
| **Attack** | the first tenth of a second of whatever the tones miss, mainly the hammer's thump | 0.3 MB |
| **Noise** | how loud the remaining hiss and rustle is, over time | 0.1 MB |

The player rebuilds each note from this recipe while you play.

### Handling the attack

The start of a note is the hard part to synthesise, so a common hybrid design plays a short recording
first and then hands over to the synthesiser.

**The usual way:**

```
0 ms          40 ms         60 ms
[ recorded sample ]\
                    \ cross-fade
              ______/[ synthesised tones ──────────▶
```

The synthesiser has to take over from the recording. If the two don't line up at that moment, you
hear a click, a dip or a wobble.

**Ours:**

```
              0 ms                60 ms      100 ms
tones         [──────────────────────────────────────────▶  unchanged throughout
correction    [──────────────────────\_______]              recording minus tones
noise                                 /──────────────────▶  fills in as correction fades
```

The tones play from the very first instant. When building the model, we synthesise them, **subtract
them from the real recording**, and keep what is left over as a short correction:

    correction = recording - tones
    playback   = tones + correction ≈ recording      (for the first 60 ms)

Whatever the tones get wrong at the start, the correction puts right. By the time it fades out, the
same tones simply carry on, so there is no handover to hide.

### Between the recordings

Only four playing strengths were recorded for each sampled key. For strengths in between, the player
adjusts the level of each tone, so the sound brightens gradually as you play harder. It also adds
*sympathetic resonance*: strings that are free to vibrate (keys held down, or the pedal) ring along
with the notes you play.

### How good is it?

To our ears, very nice, though this has not been a formal listening test. It is not a perfect copy:
release and pedal noises ~~and the soft and sostenuto pedals~~ are missing, for example.


## Brief cookbook

1. **Get a sampled piano**, ideally one recording per note and playing strength, left to ring out.
2. **Find the tones** in each recording. We pick peaks in the spectrum and then use
   [ESPRIT](https://en.wikipedia.org/wiki/Estimation_of_signal_parameters_via_rotational_invariance_techniques),
   a classic method for measuring the pitch and fade rate of decaying tones.
3. **Fine-tune on a GPU.** Nudge every tone's numbers, a few hundred times over, until the synthetic
   note's spectrum matches the recording's. This made the biggest difference, especially to how notes
   die away.
4. **Keep the leftovers:** the short attack correction (compressed with
   [Opus](https://opus-codec.org/)) and a coarse description of the noise.
5. **Pack and play.** Write everything into one file, and play it with a small engine written in C,
   which also runs in the browser as WebAssembly.
6. **Listen, and look.** Numbers help, but our main error score completely missed an added hiss that
   showed up in a picture of the spectrum (a spectrogram).


## Details

- [DESIGN.md](DESIGN.md): why it is built this way, measurements, known weaknesses and how to run
  everything
- [METHODOLOGY.md](METHODOLOGY.md): the full recipe, including how to apply it to another piano
- [engine/README.md](engine/README.md): the C engine and its API
- [engine/PMOD.md](engine/PMOD.md): the `.pmod` file format
- [web/README.md](web/README.md): the browser player, and how to run it yourself

The piano samples used to build the models come from [SplendidGrandPiano](https://github.com/sfzinstruments/SplendidGrandPiano), and [Salamander Grand Piano](https://sfzinstruments.github.io/pianos/salamander/), and [Headroom Piano](https://github.com/sfzinstruments/BengtNilsson.HeadroomPiano).

## Files


```
analysis/                 Python pipeline: fit the model from the recordings and check it
├── common.py             finds the SFZ sample files and loads audio; shared by everything below
├── modal.py              the core codec: finds tones in a recording, fits them, re-synthesises, makes noise
├── run.py                step 1: fits every sample on the CPU, then scores the result
├── refine.py             step 2: GPU gradient-descent fine-tuning of the fit (also makes the trimmed variant)
├── velocity.py           blends the four recorded strengths for any MIDI velocity; held-out test
├── export.py             step 3: packs the fit into the binary .pmod file the engine loads
├── check_engine.py       regression test: the C engine must match the Python decoder
├── reference_render.py   plays a MIDI file with the original samples, for comparison with the model
├── plot.py               draws spectrograms of original, model and tones-only notes
├── diag.py               prints loudness over time, to check original vs model vs noise
├── inventory.py          lists the sample files (length, channels, onset, level) before fitting
├── bench.c               times the core playback loop (16384 tones at once)
└── joint.py              failed experiment: share tones across velocity layers (kept as a record)

engine/
├── pianomodel.h          the public C API, which is the only header a host program needs.
├── pm_codec.c            decodes the Opus attack recordings with libopus and resamples them to the playback rate while loading.
├── pm_engine.c           the real-time player, which handles notes, pedal and dampers and renders each voice's partials, noise and attack.
├── pm_internal.h         the private structures and functions shared between the engine's source files.
├── pm_model.c            loads and validates a .pmod file and prepares everything the player needs from it.
├── PMOD.md               the specification of the .pmod model file format, versions 1 and 2.  
├── pm_resonance.c        sympathetic resonance, where undamped strings ring along with the notes being played.
├── README.md             an overview of the engine library, with how to build, test and run it.

tools/                    command-line programs and scripts around the C engine
├── pm_render.c           offline renderer: MIDI file or single note to .wav, plus a CPU benchmark
├── pm_play.c             live player for Linux: ALSA MIDI keyboard in, sound out
├── pm_stress.c           abuses the engine (bad input, odd block sizes) under sanitizers
├── make_demo_midi.py     writes the demo MIDI file (Bach prelude, repeats, runs, chords)
└── make_resonance_demo.py  renders a short phrase with sympathetic resonance off, then on

tiny/
├── ablate.py             the ablation experiment, which takes the 25 % fit apart one change at a time and renders each variant on the intro (output goes to out/tiny/ablate/).
├── listen.py             cuts a passage from a MIDI file and renders it through the C engine with several models, using the same gain for all so levels compare fairly.
├── make_levels.py        builds the first listening test (A to E, from the original down to 113 kB) and renders each one.
├── midiinfo.py           a minimal MIDI reader with a tempo map, used to pick and cut test passages.
├── minify.py             the minifier, which turns a .pmod into a .tpm at level 0 to 5 (from lossless to the smallest we still like).
├── notecheck.py          renders single notes with two models and compares waveform match and level error, a numeric check for when you can't listen.
├── opusio.py             encodes and decodes the short attack audio with libopus through ctypes, plus the resampling helpers.
├── pmodio.py             a standalone .pmod reader and writer for versions 1 and 2, with a byte-exact round trip.
├── rangecoder.py         the adaptive binary range coder and the number codes built on it, which the JS decoder is ported from line for line.
├── refit.py              trims the full fit to its strongest 25 % of modes and refines it again on the GPU, into out/tiny/ so the existing fit is untouched.
├── thin.py               drops whole velocity layers and merges every second key above a limit, so the engine shifts the neighbour sample instead.
├── TPM.md                the specification of the .tpm file format, the loss options and the demo player.
└── tpm.py                the compressor itself, which packs a .pmod to a .tpm and unpacks it back, with options for how much to lose.

web/                      the browser player
├── index.html            the page: keyboard, sliders, meters
├── player.js             page logic: MIDI input, computer keys, pedal, controls, loading
├── worklet.js            runs the engine on the browser's audio thread
├── wasm.js               wrapper that loads and drives the WebAssembly engine
├── pm_web.c              the few extra C functions the WebAssembly build needs
├── pianomodel.wasm       the C engine compiled for the browser (76 KB), built by `make web`
├── pmod.js               JavaScript port of the engine, kept for reference
├── decode.js             decodes the stored attack sounds with the browser's Opus decoder
├── reverb.js             optional room reverb (page only, off by default)
├── serve.py              small web server, with optional HTTPS for use from another machine
├── splendid.pmod         the piano model (copied here by `make web`)
├── salamander.pmod       the piano model (copied here by `make web`)
├── test.mjs              plays the same events through the native engine and both browser engines
├── test_decode.py        helper for test.mjs: decodes attacks with libopus to compare against
├── package.json          one line, telling node that the .js files are modules
└── README.md             how to run the player

web/tiny/
├── demo.mid              the demo song, Chopin's Nocturne Op. 27 No. 2 from MAESTRO (2015 recording, CC BY-NC-SA 4.0).
├── index.html            the page, with a level menu, Start and demo buttons and a status line.
├── splendid-0.tpm        the Splendid piano at level 0, lossless (553 kB).
├── splendid-1.tpm        level 1, with a shorter and lower-bitrate attack (354 kB).
├── splendid-2.tpm        level 2, with a mono 50 ms attack at 48 kb/s (238 kB), the default in the menu.
├── splendid-3.tpm        level 3, which also drops one velocity layer (183 kB).
├── splendid-4.tpm        level 4, which also quantises the modes coarsely and prunes the weakest (150 kB).
├── splendid-5.tpm        level 5, which also cuts the attack to 40 ms at 32 kb/s (126 kB, not yet listened to).
├── tinyplayer.js         the page's module, which loads a level, builds the model, plays the demo and handles computer keys and MIDI input.
└── tpm.js                the JavaScript decoder that turns a .tpm back into a standard .pmod in the browser.
```
