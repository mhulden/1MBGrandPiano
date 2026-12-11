"""One short phrase twice, resonance off then on -> out/resonance_off_then_on.wav

    python tools/make_resonance_demo.py
1) a chord held silently while short notes are struck above it
2) short chords with the pedal down, then the pedal released
"""
import pathlib, sys
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "analysis"))
import numpy as np, soundfile as sf
from check_engine import play, OUT, SR

ev = [(0.0, 0x90, k, 1) for k in (36, 43, 48, 52)]              # silent: velocity 1
for i, k in enumerate([60, 64, 67, 72, 76, 79]):
    ev += [(0.3 + i * 0.9, 0x90, k, 112), (0.45 + i * 0.9, 0x80, k, 0)]
ev += [(7.5, 0x80, k, 0) for k in (36, 43, 48, 52)]
ev += [(8.5, 0xB0, 64, 127)]
for i, chord in enumerate([(48, 64, 67), (53, 65, 69), (43, 62, 71)]):
    for k in chord:
        ev += [(8.6 + i * 1.2, 0x90, k, 105), (8.8 + i * 1.2, 0x80, k, 0)]
ev += [(14.0, 0xB0, 64, 0)]
off, on = play(ev, 15, 0), play(ev, 15, 1)
gain = 0.8 / max(np.abs(off).max(), np.abs(on).max())
sf.write(OUT / "resonance_off_then_on.wav", np.concatenate([off, np.zeros((SR, 2)), on]) * gain, SR)
print("peak gain", round(float(gain), 2))
