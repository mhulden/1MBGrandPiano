# tinypmod (`.tpm`): a smaller file for the same model

`tiny/tpm.py pack` turns a `.pmod` (engine/PMOD.md, versions 1 and 2) into a `.tpm`, and
`unpack` turns it back into an ordinary `.pmod`. The content is the same (modes, noise levels,
attack audio, regions); what changes is how it is stored, and how finely.

## What is coded how

| Part | In a `.pmod` | In a `.tpm` |
|---|---|---|
| Modes | 8 bytes each, fixed | sorted by frequency; frequency, decay, amplitudes as differences, entropy coded; phases as raw bits |
| Noise levels | 1 byte per cell | difference to the time before (or the band below), L/R as a difference, entropy coded |
| Attack | Opus, 100 ms | Opus, any length and bitrate, optionally mono; rebuilt so it cancels what the coarser modes got wrong |
| Regions | 12 bytes each | differences to the region before, entropy coded |

Everything but the Opus packets goes through one adaptive binary range coder (the LZMA scheme,
`rangecoder.py`), so a decoder is about 60 lines.

## Loss (all optional; `python tiny/tpm.py presets`)

| Option | Meaning | Lossless value |
|---|---|---|
| `fq` | frequency step in 0.02 cent | 1 |
| `aq` | amplitude step in 0.5 dB | 1 |
| `sq` | decay step in 5 % | 1 |
| `pbits`, `pweak` | phase bits of strong and weak modes (weak: `weak_db` below the strongest of the sample); 0 gives a fixed pseudo-random phase | 8, 8 |
| `prune_db` | drop modes this far below the strongest (0 = keep) | 0 |
| `nq` | noise step in 1.5 dB | 1 |
| `attack_ms`, `kbps`, `mono` | the attack audio | 100, as is, stereo |

Whenever modes or the attack change, the attack audio is recomputed: `(recording minus old modes)
+ (old modes minus new modes)`, faded out over the chosen length, then encoded again. So the first
tens of milliseconds still add up to the recording, however coarse the modes are.

`thin.py` leaves out whole velocity layers and every second key above a limit; the neighbour's
span grows and the engine shifts its modes.

## Layout

    "TPM1", version u8 (1 or 2 = the .pmod version), flags u8, rate u16, nl, nt, nb u8,
    fq aq sq pbits pweak u8, n_samples u16, nq u8, weak_db u8, scale_db*10 u8, reserved f32,
    stream_len u32, [v1: layer centres f32 x nl], times f32 x nt, band edges f32 x (nb+1),
    range coded stream (stream_len bytes): regions, then every sample's modes, noise, attack sizes,
    the Opus packets of all samples, back to back (their sizes are in the stream)

The order inside a sample is in `put_sample` / `get_sample`; the two are written to mirror each other.

## Demo player

`web/tiny/` is a bare page (a menu and two buttons) that loads the original Splendid model or any of
its six minified levels, unpacks the `.tpm` in the browser (`web/tiny/tpm.js`, about 200 lines, 20-80 ms)
and plays it with the shared WebAssembly engine, so only the model's size differs. It uses the worker,
worklet and Opus decoder of `web/`, so serve `web/` as usual and open `/tiny/`:

    cd web && make serve        # then http://localhost:8000/tiny/

Make the files with `python tiny/minify.py pack out/tiny/keep25.pmod web/tiny/splendid-N.tpm --level N`
(the fit comes from `tiny/refit.py 0.25` and `analysis/export.py`). `tpm.js` gives the same `.pmod`,
byte for byte, as `tpm.py unpack`.
