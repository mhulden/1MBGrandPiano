# Browser player

Plays `.pmod` models in the browser from a MIDI keyboard, the mouse or the
computer keyboard, with either of two engines (chosen in the page):

- **C engine (WebAssembly)**, the default: the same code as everywhere else.
- **JavaScript port**, kept for reference; it needs no compiler.

    make web            # builds pianomodel.wasm and copies out/splendid.pmod here
    make serve          # ... and serves on port 8000

Building the WebAssembly needs `clang`, `lld`, `wasi-libc` and
`libclang-rt-18-dev-wasm32` (Ubuntu package names).

Then open <http://localhost:8000>, press **Load splendid.pmod** and allow MIDI
access when the browser asks. The file button loads any other model.

- Use Chrome, Edge or Firefox. Safari has no Web MIDI.
- The page must come from `localhost` or `https`; opening `index.html` as a file
  does not work. If the browser is on another machine, run
  `python3 serve.py --https` in this directory, open the address it prints and
  accept the warning about the self-signed certificate. It listens on all
  addresses; `--bind` and `--port` change that. The certificate is kept in
  `~/.cache/pmod-player`; delete it there if the machine's address changes.
- Notes, sustain pedal (CC 64, half pedal too) and all notes / sound off
  (CC 123, 120) are understood, on every channel.

## How it is put together

| File | What it does |
|---|---|
| `pm_web.c`, `wasm.js` | what the WebAssembly build of `../engine` needs, and its JavaScript wrapper |
| `pmod.js` | the port of `engine/pm_model.c`, `pm_engine.c`, `pm_resonance.c` |
| `worklet.js` | runs an engine on the audio thread |
| `decode.js` | decodes the Opus attacks with the browser's decoder (libopus is not compiled in) |
| `player.js`, `index.html` | MIDI, keyboards and controls |
| `reverb.js` | optional room reverb, a feature of this page and not of the engine; off by default |
| `serve.py` | HTTP or HTTPS server |

After changing the C engine, run `make web` to rebuild. `pmod.js` is a second
implementation, so **a change to the engine or the file format has to be made
there too** if it is to stay usable. `make web-check` plays the same events
through the native engine and both browser engines and fails if they differ
(needs node, and the project's `.venv` for decoding).

In node on the development machine (NVIDIA GB10), with the pedal down:

| Voices | WebAssembly | JavaScript port |
|---|---|---|
| 8 | 8 % | 24 % |
| 32 | 12 % | 41 % |
| 64 | 17 % | 62 % |

of one core. The load shown on the page is a rough figure for your machine.
