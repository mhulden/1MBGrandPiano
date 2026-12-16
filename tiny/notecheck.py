"""Render single notes with two models and compare: waveform match of the attack and level error after it."""
import sys, subprocess, tempfile, pathlib
import numpy as np, soundfile as sf
ROOT = pathlib.Path(__file__).resolve().parents[1]
def note(model, key, vel, sec=6):
    with tempfile.TemporaryDirectory() as d:
        subprocess.run([ROOT / "build" / "pm_render", model, "--note", str(key), str(vel), str(sec), f"{d}/x.wav",
                        "--gain", "1", "--resonance", "0", "--noise", "0"], check=True, capture_output=True)
        return sf.read(f"{d}/x.wav", always_2d=True)[0]
def db(x): return 10 * np.log10(x + 1e-20)
if __name__ == "__main__":
    ref, other = sys.argv[1], sys.argv[2]
    for key, vel in [(36, 40), (48, 70), (60, 100), (72, 60), (84, 90)]:
        a, b = note(ref, key, vel), note(other, key, vel)
        n = min(len(a), len(b)); a, b = a[:n], b[:n]
        seg = lambda x, t0, t1: x[int(t0 * 44100):int(t1 * 44100)]
        res = []
        for t0, t1 in [(0, .05), (.05, .1), (.1, .5), (.5, 2), (2, 5)]:
            x, y = seg(a, t0, t1), seg(b, t0, t1)
            res.append(f"{t0}-{t1}s: snr {db((x**2).sum() / ((x - y)**2).sum()):5.1f} lvl {db((y**2).sum() / (x**2).sum()):+.1f}")
        print(key, vel, " | ".join(res))
