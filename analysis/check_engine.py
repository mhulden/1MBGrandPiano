"""Regression test: the C engine must reproduce the Python decoder.

    make && python analysis/export.py && python analysis/check_engine.py
"""
import sys, pickle, subprocess, tempfile, struct, pathlib
from modal import *
from export import sfz_regions, ATTACK
from velocity import CENTRE, by_key, partial_gain
from run import OUT, decode, err, floor_excess

TOOL, MODEL = ROOT / "build" / "pm_render", OUT / "splendid.pmod"

def engine(key, vel, seconds, noise=0):
    with tempfile.TemporaryDirectory() as d:
        subprocess.run([TOOL, MODEL, "--note", str(key), str(vel), str(seconds), f"{d}/x.wav",
                        "--gain", "1", "--noise", str(noise), "--resonance", "0"], check=True, capture_output=True)
        return sf.read(f"{d}/x.wav", always_2d=True)[0]

def play(events, seconds, resonance):
    """Render a list of (time, status, a, b) events through the engine."""
    def varlen(n):
        out = [n & 127]
        while n > 127:
            n >>= 7
            out.append(128 | (n & 127))
        return bytes(reversed(out))
    track, last = bytearray(), 0                    # default tempo: 960 ticks per second
    for t, status, a, b in sorted(events) + [(seconds, 0xB0, 3, 0)]:
        tick = int(round(t * 960))
        track += varlen(tick - last) + bytes([status, a, b])
        last = tick
    track += b"\x00\xff\x2f\x00"
    with tempfile.TemporaryDirectory() as d:
        pathlib.Path(d, "x.mid").write_bytes(b"MThd" + struct.pack(">IHHH", 6, 0, 1, 480)
                                             + b"MTrk" + struct.pack(">I", len(track)) + track)
        subprocess.run([TOOL, MODEL, f"{d}/x.mid", f"{d}/x.wav", "--gain", "1", "--noise", "0",
                        "--resonance", str(resonance)], check=True, capture_output=True)
        x = sf.read(f"{d}/x.wav", always_2d=True)[0]
    n = int(seconds * SR)
    return np.pad(x, ((0, max(0, n - len(x))), (0, 0)))[:n]

def resonance_checks():
    """Behaviour of the open strings, as on a real piano. Returns the failures."""
    def added(events, t0, t1):              # level of the resonance alone, dB
        d = play(events, 5, 1) - play(events, 5, 0)
        return 10 * np.log10((d[int(t0 * SR):int(t1 * SR)] ** 2).mean() + 1e-20)
    strike = [(0.5, 0x90, 60, 110), (1.0, 0x80, 60, 0)]         # a short loud C4
    silent = lambda key: [(0.0, 0x90, key, 1), (4.9, 0x80, key, 0)]
    res = {
        "C3 held silently": added(silent(48) + strike, 1.5, 3),
        "F#3 held silently": added(silent(54) + strike, 1.5, 3),
        "no key held": added(strike, 1.5, 3),
        "pedal down": added([(0.0, 0xB0, 64, 127)] + strike, 1.5, 3),
        "pedal lifted at 2 s": added([(0.0, 0xB0, 64, 127), (2.0, 0xB0, 64, 0)] + strike, 3, 4.5),
        "pedal kept down": added([(0.0, 0xB0, 64, 127)] + strike, 3, 4.5),
    }
    for name, v in res.items():
        print(f"  {name:22s} {v:6.1f} dB")
    bad = []
    if res["C3 held silently"] < res["F#3 held silently"] + 6: bad.append("octave does not resonate")
    if res["C3 held silently"] < res["no key held"] + 6: bad.append("held string does not resonate")
    if res["pedal down"] < res["no key held"] + 6: bad.append("pedal adds nothing")
    if res["pedal lifted at 2 s"] > res["pedal kept down"] - 20: bad.append("dampers do not stop it")
    return bad

def python(r, vel, seconds, offset):
    """Modes + stored attack (no noise) with the velocity gain, as the decoder defines it."""
    y = synth(r["f"], r["s"], r["a"], r["n"])
    m = int(ATTACK * SR)
    y[:m] += r["res"][:m] * attack_window(r["n"], ATTACK)[:m]
    return y[offset:offset + int(seconds * SR)] * (vel / 127) ** 2

def snr(ref, got, t0, t1):
    a, b = ref[int(t0 * SR):int(t1 * SR)], got[int(t0 * SR):int(t1 * SR)]
    return 10 * np.log10((a ** 2).sum() / (((a - b) ** 2).sum() + 1e-20))

if __name__ == "__main__":
    R = pickle.load(open(OUT / "encoded.pkl", "rb"))
    keys = by_key(R)
    offsets = {(g[0], g[3]): g[4] for g in sfz_regions()}
    failed = []

    print("at a layer's own velocity (SNR in dB, attack / sustain):")
    for layer, key in [("MF", 35), ("MF", 60), ("FF", 48), ("PP", 72), ("MP", 83), ("FF", 23)]:
        r, vel = keys[key][layer], CENTRE[layer]
        ref = python(r, vel, 3, offsets[(layer, key)])
        got = engine(key, vel, 3)[:len(ref)]
        a, b = snr(ref, got, 0, ATTACK), snr(ref, got, ATTACK, 2)
        print(f"  {layer} {key:3d}: {a:5.1f} / {b:5.1f}")
        if a < 18 or b < 40:          # the attack is Opus coded, the modes are not
            failed.append(f"{layer}{key}")

    print("between layers (partial-level blend):")
    for key, vel in [(60, 84), (48, 103), (72, 65)]:
        layers = keys[key]
        names = sorted(layers, key=CENTRE.get)
        i = max(j for j in range(len(names) - 1) if CENTRE[names[j]] < vel)
        t = (vel - CENTRE[names[i]]) / (CENTRE[names[i + 1]] - CENTRE[names[i]])
        q = partial_gain(layers[names[i]], layers[names[i + 1]], t, 440 * 2 ** ((key - 69) / 12))
        ref = python(q, vel, 3, offsets[(names[i + (t >= 0.5)], key)])
        got = engine(key, vel, 3)[:len(ref)]
        b = snr(ref, got, ATTACK, 2)
        print(f"  key {key} velocity {vel}: sustain {b:5.1f}")
        if b < 35:
            failed.append(f"blend {key}/{vel}")

    print("noise floor, engine minus Python level in dB per time span:")
    for layer, key in [("MF", 35), ("PP", 60), ("FF", 48)]:
        r, vel, off = keys[key][layer], CENTRE[layer], offsets[(layer, key)]
        got = (engine(key, vel, 3, 1) - engine(key, vel, 3, 0))
        m = int(ATTACK * SR)
        ref = noise_synth(r["db"], r["n"], seed=1)[off:off + len(got)] * (vel / 127) ** 2
        diffs = []
        for t0, t1 in [(0.12, 0.35), (0.35, 1.0), (1.0, 2.8)]:
            s = slice(int(t0 * SR), int(t1 * SR))
            diffs.append(10 * np.log10((got[s] ** 2).mean() / (ref[s] ** 2).mean()))
        print(f"  {layer} {key:3d}: " + "  ".join(f"{d:+.1f}" for d in diffs))
        if max(map(abs, diffs)) > 3:          # the Python noise is not exact either, see below
            failed.append(f"noise {layer}{key}")

    print("sympathetic resonance:")
    failed += resonance_checks()

    print("against the original recordings (every 5th sample, medians):")
    scores = {"engine": [], "python": []}
    for r in R[::5]:
        x, _ = load(r["path"])
        off = offsets[(r["layer"], r["key"])]
        x = x[off:]
        n = min(len(x), 8 * SR)
        outs = {"python": decode(r, r["res"], ATTACK)[off:off + n] * (CENTRE[r["layer"]] / 127) ** 2,
                "engine": engine(r["key"], CENTRE[r["layer"]], n / SR, 1)}
        ref = x[:n] * (CENTRE[r["layer"]] / 127) ** 2
        for name, y in outs.items():
            m = min(len(ref), len(y))
            a, b = ref[:m], y[:m]
            # the metrics use absolute thresholds: bring both back to the recording's level
            g = (127 / CENTRE[r["layer"]]) ** 2
            a, b = a * g, b * g
            scores[name].append([err(a, b, 0, ATTACK), err(a, b, ATTACK, 2), err(a, b, 2, 5),
                                 err(a, b, 5, 99), floor_excess(a, b)])
    for name, v in scores.items():
        m = np.nanmedian(v, axis=0)
        print(f"  {name}: third-octave dB {m[0]:.1f} / {m[1]:.1f} / {m[2]:.1f} / {m[3]:.1f}, floor excess {m[4]:+.1f}")
    if np.any(np.nanmedian(scores["engine"], axis=0)[:4] > np.nanmedian(scores["python"], axis=0)[:4] + 0.5):
        failed.append("engine further from the recordings than Python")

    print("FAILED: " + ", ".join(failed) if failed else "all checks passed")
    sys.exit(bool(failed))
