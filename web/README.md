# Browser player

Plays `.pmod` models in the browser from a MIDI keyboard, the mouse or the
computer keyboard, with either of two engines (chosen in the page):

- **C engine (WebAssembly)**, the default: the same code as everywhere else.
- **JavaScript port**, kept for reference; it needs no compiler.

    make web            # builds pianomodel.wasm and copies out/splendid.pmod here
    make serve          # ... and serves on port 8000

Building the WebAssembly needs `clang`, `lld`, `wasi-libc` and
`libclang-rt-18-dev-wasm32` (Ubuntu package names).

Then open <http://localhost:8000>, pick a piano, press **Load** and allow MIDI
access when the browser asks. After that, picking another piano loads it at once.
The menu offers `splendid.pmod`, `salamander.pmod`, `d274-4006.pmod`,
`d274-mk4.pmod`, `d274-u87.pmod`, `headroom-close.pmod` and `headroom-mix.pmod`,
whichever of them are in this directory (`../analysis/queue.sh` copies all but
the first here). The file button loads any
other model.

The Salamander model is made from the Salamander Grand Piano by Alexander Holm,
[CC BY 3.0](https://creativecommons.org/licenses/by/3.0/): keep that credit
wherever the model is passed on.

The two Headroom Piano models are made from the Headroom Piano by Bengt Nilsson,
SFZ mapping by kinwie, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/):
keep that credit and the instrument's name.

- Use Chrome, Edge or Firefox. Safari has no Web MIDI.
- The page must come from `localhost` or `https`; opening `index.html` as a file
  does not work. If the browser is on another machine, run
  `python3 serve.py --https` in this directory, open the address it prints and
  accept the warning about the self-signed certificate. It listens on all
  addresses; `--bind` and `--port` change that. The certificate is kept in
  `~/.cache/pmod-player`; delete it there if the machine's address changes.
- Notes, sustain pedal (CC 64, half pedal too), sostenuto (CC 66), soft pedal (CC 67) and all notes / sound off
  (CC 123, 120) are understood, on every channel.

## Recordings

The page plays MIDI files through whichever piano is loaded: any file from the
disk, or the [MAESTRO](https://magenta.tensorflow.org/datasets/maestro)
competition performances, once they have been unpacked next to the page:

    python3 ../tools/make_maestro.py ../maestro-v2.0.0-midi.zip    # -> maestro/

MAESTRO is [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/):
non-commercial, with credit, shared alike. After seeking, notes already being held are not replayed. MAESTRO does not say where
the movements or pieces of a set begin, so the page marks the places where playing resumes after
two seconds with no key held; some of those are only pauses, and some breaks have none.

Recordings marked ♪ have a score, shown below the keyboard with the sounding
notes coloured and the measure being played tinted. Click a note, or anywhere in a measure, to jump there and pause; Play carries on from that point. The speed slider (20 to 150 %, double-click for 100 %) slows or speeds up the recording without changing the pitch. The scores and the note-by-note alignments are from
[(n)ASAP](https://github.com/CPJKU/asap-dataset), CC BY-NC-SA 4.0. They are
engraved once, with [Verovio](https://www.verovio.org), so the browser only
shows them:

    git clone --depth 1 https://github.com/CPJKU/asap-dataset ../data/nasap
    pip install verovio
    git clone --depth 1 https://github.com/pl-wnifc/humdrum-chopin-first-editions ../data/chopin-first-editions
    python3 -I ../tools/make_scores.py ../data/nasap ../maestro-v2.0.0-midi.zip ../data/chopin-first-editions   # -> scores/

Chopin's preludes, Op. 28, and many more of his pieces (nocturnes, mazurkas,
polonaises and others) are not in (n)ASAP. For those the score is the first
edition as typed in at the [Fryderyk Chopin Institute](https://chopinscores.org),
CC BY 4.0 (keep that credit), or (n)ASAP's own where it has the piece.
Nobody has matched them to the recordings, so `../tools/chopin.py` takes the
pieces from the title and `../tools/align_score.py` matches the notes; a piece
is kept only when about three quarters of its notes and of the notes played
agree. Expect it to miss a few more notes than (n)ASAP's hand-checked
alignments. It takes about a quarter of an hour.

The keys of a recording are drawn when its sound leaves the loudspeaker, going
by the output delay the browser reports. Where that is wrong or missing, as it
can be with Bluetooth, the "Keys later" slider corrects it.

## How it is put together

| File | What it does |
|---|---|
| `pm_web.c`, `wasm.js` | what the WebAssembly build of `../engine` needs, and its JavaScript wrapper |
| `pmod.js` | the port of `engine/pm_model.c`, `pm_engine.c`, `pm_resonance.c` |
| `builder.js` | builds the piano in a worker: the audio thread must not stall |
| `worklet.js` | runs an engine on the audio thread |
| `midifile.js`, `sequencer.js` | reads a MIDI file; plays it on the audio thread, sample-accurately |
| `decode.js` | decodes the Opus attacks with the browser's decoder (libopus is not compiled in) |
| `player.js`, `index.html` | MIDI, keyboards and controls |
| `score.js` | shows the score of a recording, colours the sounding notes, tints the current measure and turns clicks into seeks |
| `reverb.js` | optional room reverb, a feature of this page and not of the engine; off by default |
| `serve.py` | HTTP or HTTPS server |
| `latency.html` | test page for delayed sound on a particular browser |

After changing the C engine, run `make web` to rebuild. `pmod.js` is a second
implementation, so **a change to the engine or the file format has to be made
there too** if it is to stay usable. `make web-check` plays the same events
through the native engine and both browser engines and fails if they differ
(needs node, and the project's `.venv` for decoding).

Both engines synthesise the modes, the resonance and the noise in the frequency
domain, one 512-sample frame at a time for all voices together.

In node on the development machine (NVIDIA GB10), Splendid at 48 kHz with the
pedal down:

| Voices | WebAssembly | JavaScript port |
|---|---|---|
| 8 | 1 % | 5 % |
| 32 | 2 % | 9 % |
| 64 | 4 % | 14 % |

of one core. The load shown on the page is a rough figure for your machine.
