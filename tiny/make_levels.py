"""Build the listening-test levels A to E from the fits in out/, and render a passage with each.

    python tiny/make_levels.py [START SECONDS]        (default: tracks.mid, 220 s, 20 s)

A  the current model                         out/splendid.pmod
B  45 % of the modes (existing refit), phases of 6 / 4 bits, entropy coded
C  B with coarser steps (1 dB, 10 % decay, 0.04 cent, 3 dB noise), phases 5 / 3 bits, attack 60 ms at 64 kb/s
D  25 % of the modes (new refit), phases 4 bits (none for weak modes), mono attack of 50 ms at 48 kb/s
E  D with the mid-soft layer left out and every second key above C4 left out
"""
import sys, subprocess, pathlib, dataclasses
ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tiny"))
import pmodio, tpm, thin, listen, midiinfo
import numpy as np, soundfile as sf

OUT = ROOT / "out" / "tiny"

def build(name, src, preset, thinned=None):
    m = pmodio.read(src)
    if thinned:
        m = thin.thin(m, **thinned)
    data, parts = tpm.pack(m, tpm.PRESETS[preset])
    (OUT / f"{name}.tpm").write_bytes(data)
    pmodio.write(tpm.unpack(data), OUT / f"{name}.pmod")
    return len(data), parts

if __name__ == "__main__":
    start, seconds = (float(sys.argv[1]), float(sys.argv[2])) if len(sys.argv) > 2 else (220.0, 20.0)
    k45, k25 = ROOT / "out" / "tiny" / "keep45.pmod", ROOT / "out" / "tiny" / "keep25.pmod"
    levels = [("A", ROOT / "out" / "splendid.pmod", (ROOT / "out" / "splendid.pmod").stat().st_size)]
    for name, src, preset, thinned in [("B", k45, "light", None), ("C", k45, "medium", None), ("D", k25, "small", None),
                                       ("E", k25, "small", dict(drop_layers=(1,), pair_above=60))]:
        size, parts = build(name, src, preset, thinned)
        print(name, size, parts)
        levels.append((name, OUT / f"{name}.pmod", size))
    mid = listen.smf(listen.cut(midiinfo.read(ROOT / "tracks.mid"), start, seconds), listen.PRE + seconds + 3)
    gain = None
    (OUT / "listen").mkdir(exist_ok=True)
    for name, pmod, size in levels:
        x, sr = listen.render(str(pmod), mid)
        x = x[int(listen.PRE * sr):int((listen.PRE + seconds) * sr)]
        gain = gain or 0.9 / np.abs(x).max()
        fade = np.minimum(1, np.minimum(np.arange(len(x)), len(x) - 1 - np.arange(len(x))) / (0.05 * sr))[:, None]
        sf.write(OUT / "listen" / f"{name}.wav", x * gain * fade, sr, subtype="PCM_16")
        print(f"{name}: {size / 1e3:.0f} kB")
