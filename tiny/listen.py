"""Cut a passage from a MIDI file and render it through the C engine with several models.

    python tiny/listen.py tracks.mid START SECONDS OUTDIR A=a.pmod B=b.pmod ...

Every file gets the same gain (set by the first), 16 bit, so levels can be compared fairly.
The 8 s before START are rendered too, so notes and pedal already sounding are right, and cut off.
"""
import sys, struct, subprocess, pathlib, tempfile
import numpy as np, soundfile as sf
sys.path.insert(0, pathlib.Path(__file__).parent.as_posix())
import midiinfo

ROOT = pathlib.Path(__file__).resolve().parents[1]
PRE = 8.0

def cut(events, start, seconds):
    t0 = start - PRE
    pedal = {}                       # last controller values before the cut
    keep = []
    for t, s, a, b in events:
        if t < t0:
            if s & 0xF0 == 0xB0: pedal[(s, a)] = b
        elif t <= start + seconds:
            keep.append((t - t0, s, a, b))
    lead = [(0.0, s, a, b) for (s, a), b in pedal.items()]
    return lead + keep

def smf(events, end):
    def vl(n):
        out = [n & 127]
        while n > 127:
            n >>= 7; out.append(128 | (n & 127))
        return bytes(reversed(out))
    track, last = bytearray(), 0                       # 960 ticks per second
    for t, s, a, b in sorted(events, key=lambda e: e[0]) + [(end, 0xB0, 3, 0)]:
        tick = int(round(t * 960)); track += vl(tick - last) + bytes([s, a]) + (bytes([b]) if s & 0xF0 not in (0xC0, 0xD0) else b"")
        last = tick
    track += b"\x00\xff\x2f\x00"
    return b"MThd" + struct.pack(">IHHH", 6, 0, 1, 480) + b"MTrk" + struct.pack(">I", len(track)) + track

def render(model, mid, rate=44100):
    with tempfile.TemporaryDirectory() as d:
        pathlib.Path(d, "x.mid").write_bytes(mid)
        subprocess.run([ROOT / "build" / "pm_render", model, f"{d}/x.mid", f"{d}/x.wav"], check=True, capture_output=True)
        x, sr = sf.read(f"{d}/x.wav", always_2d=True)
    return x, sr

if __name__ == "__main__":
    src, start, seconds, outdir = sys.argv[1], float(sys.argv[2]), float(sys.argv[3]), pathlib.Path(sys.argv[4])
    outdir.mkdir(parents=True, exist_ok=True)
    mid = smf(cut(midiinfo.read(src), start, seconds), PRE + seconds + 3)
    gain = None
    for spec in sys.argv[5:]:
        name, path = spec.split("=")
        x, sr = render(path, mid)
        x = x[int(PRE * sr):int((PRE + seconds) * sr)]
        if gain is None:
            gain = 0.9 / np.abs(x).max()
            print(f"gain {gain:.3f}")
        fade = np.minimum(1, np.minimum(np.arange(len(x)), len(x) - 1 - np.arange(len(x))) / (0.05 * sr))[:, None]
        sf.write(outdir / f"{name}.wav", x * gain * fade, sr, subtype="PCM_16")
        print(name, path, f"peak {np.abs(x).max() * gain:.2f}")
