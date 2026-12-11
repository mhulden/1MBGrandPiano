"""Play a MIDI file with the original samples, using the same playing rules as the
C engine (layers, velocity gain, dampers, pedal), so the two can be compared.

    python analysis/reference_render.py out/demo.mid out/demo_samples.wav
"""
import sys, struct
from scipy.signal import butter, lfilter
from common import *
from export import sfz_regions

SR, GAIN, BLOCK = 44100, 0.35, 64

def read_midi(path):
    """Single-track files as written by tools/make_demo_midi.py."""
    d = open(path, "rb").read()
    tpq = struct.unpack(">H", d[12:14])[0]
    p, tick, tempo, last, now, out = 22, 0, 500000, 0, 0.0, []
    while p < len(d):
        v = 0
        while True:
            v = v << 7 | d[p] & 127
            p += 1
            if not d[p - 1] & 128:
                break
        tick += v
        now += (tick - last) * tempo * 1e-6 / tpq
        last = tick
        status = d[p]
        if status == 0xFF:
            kind, n = d[p + 1], d[p + 2]
            if kind == 0x51:
                tempo = int.from_bytes(d[p + 3:p + 3 + n], "big")
            p += 3 + n
        else:
            out.append((now, status >> 4, d[p + 1], d[p + 2]))
            p += 3
    return out

def pedal_hold(p):                   # the SFZ half-pedal curve, as in pm_engine.c
    return float(np.interp(p, [0, .25, .33, .50, .575, 1], [0, 0, .1, .3, 1, 1]))

if __name__ == "__main__":
    files = regions()
    zones = {}
    for layer, lo, hi, kc, offset, damper in sfz_regions():
        for k in range(lo, hi + 1):
            zones.setdefault((layer, k), (kc, offset, damper))

    def sample_for(key, vel):
        layer = "PP" if vel <= 67 else "MP" if vel <= 84 else "MF" if vel <= 100 else "FF"
        kc, offset, damper = zones[(layer, key)]
        x = load(files[(layer, kc)])[0][offset:]
        ratio = 2 ** ((key - kc) / 12)
        if ratio != 1:
            at = np.arange(int((len(x) - 1) / ratio)) * ratio
            x = np.stack([np.interp(at, np.arange(len(x)), x[:, c]) for c in range(2)], 1)
        if vel <= 40:
            b, a = butter(2, 1000, fs=SR)
            x = lfilter(b, a, x, axis=0)
        return x * (vel / 127) ** 2, (6.9 / damper if damper > 0 else 0)

    events = read_midi(sys.argv[1])
    out = np.zeros((int((events[-1][0] + 10) * SR), 2))
    voices, pedal, i = [], 0.0, 0
    for start in range(0, len(out) - BLOCK, BLOCK):
        while i < len(events) and events[i][0] * SR < start + BLOCK:
            _, kind, a, b = events[i]
            i += 1
            if kind == 9 and b:
                for v in voices:                       # re-struck string
                    if v["key"] == a:
                        v["kill"], v["down"] = 6.9 / 0.5, False
                x, damper = sample_for(a, b)
                voices.append(dict(key=a, x=x, pos=0, env=1.0, down=True, kill=0.0, damper=damper))
            elif kind in (8, 9):
                for v in voices:
                    if v["key"] == a:
                        v["down"] = False
            elif kind == 11 and a == 64:
                pedal = b / 127
        for v in voices:
            seg = v["x"][v["pos"]:v["pos"] + BLOCK]
            rate = v["kill"] + (0 if v["down"] else v["damper"] * (1 - pedal_hold(pedal)))
            nxt = v["env"] * np.exp(-rate * BLOCK / SR)
            ramp = np.linspace(v["env"], nxt, BLOCK, endpoint=False)[:len(seg), None]
            out[start:start + len(seg)] += GAIN * ramp * seg
            v["env"], v["pos"] = nxt, v["pos"] + BLOCK
        voices = [v for v in voices if v["pos"] < len(v["x"]) and v["env"] > 1e-4]
        if i >= len(events) and not voices:
            break
    out = out[:start + BLOCK]
    sf.write(sys.argv[2], out, SR)
    print(f"{sys.argv[2]}: {len(out) / SR:.1f} s, peak {np.abs(out).max():.2f}")
