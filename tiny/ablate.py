"""Take D apart: one change at a time on the 25 % fit, rendered on the opening of tracks.mid.

    python tiny/ablate.py [START SECONDS]     (default 0 s, 20 s) -> out/tiny/ablate/

A   current model (reference)
P1  25 % of the modes, stored without loss         (what the mode cut alone does)
P2  P1 + coarser mode numbers (phase 4 bits, none for weak modes, 1 dB, 10 % decay, 0.06 cent, weakest dropped)
P3  P1 + the short mono attack (50 ms, 48 kb/s)    (what the attack change alone does)
D   all of D's changes (P2 + P3 + 3 dB noise)
T1  D with every second key above C4 left out
T2  D with the mid-soft layer left out
"""
import sys, pathlib, dataclasses
ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tiny"))
import pmodio, tpm, thin, listen, midiinfo
import numpy as np, soundfile as sf

OUT = ROOT / "out" / "tiny" / "ablate"
O = tpm.Options
MODES = dict(fq=3, aq=2, sq=2, pbits=4, pweak=0, prune_db=60)
ATTACK = dict(attack_ms=50, kbps=48, mono=1)
SPECS = [
    ("P1", O(), None),
    ("P2", O(**MODES), None),
    ("P3", O(**ATTACK), None),
    ("D", tpm.PRESETS["small"], None),
    ("T1", tpm.PRESETS["small"], dict(pair_above=60)),
    ("T2", tpm.PRESETS["small"], dict(drop_layers=(1,))),
]

if __name__ == "__main__":
    start, seconds = (float(sys.argv[1]), float(sys.argv[2])) if len(sys.argv) > 2 else (0.0, 20.0)
    OUT.mkdir(parents=True, exist_ok=True)
    src = pmodio.read(ROOT / "out" / "tiny" / "keep25.pmod")
    levels = [("A", ROOT / "out" / "splendid.pmod", (ROOT / "out" / "splendid.pmod").stat().st_size)]
    for name, opt, th in SPECS:
        m = thin.thin(src, **th) if th else src
        data, parts = tpm.pack(m, opt)
        (OUT / f"{name}.tpm").write_bytes(data)
        pmodio.write(tpm.unpack(data), OUT / f"{name}.pmod")
        levels.append((name, OUT / f"{name}.pmod", len(data)))
    mid = listen.smf(listen.cut(midiinfo.read(ROOT / "tracks.mid"), start, seconds), listen.PRE + seconds + 3)
    gain = None
    for name, pmod, size in levels:
        x, sr = listen.render(str(pmod), mid)
        x = x[int(listen.PRE * sr):int((listen.PRE + seconds) * sr)]
        if start - listen.PRE < 0:                         # the opening has no lead-in to cut off
            pass
        gain = gain or 0.9 / np.abs(x).max()
        fade = np.minimum(1, np.minimum(np.arange(len(x)), len(x) - 1 - np.arange(len(x))) / (0.05 * sr))[:, None]
        sf.write(OUT / f"{name}.wav", x * gain * fade, sr, subtype="PCM_16")
        print(f"{name}: {size / 1e3:.0f} kB")
