"""Play an encoding at any MIDI velocity, and test it against held-out layers.

    python analysis/velocity.py out/encoded.pkl
Writes a velocity sweep per demo key to out/listen/velocity/.
"""
import sys, pickle, pathlib
from concurrent.futures import ProcessPoolExecutor
from modal import *
from run import decode, err, OUT
# middle of each layer's velocity range in the SFZ; adjust for another instrument
CENTRE = {"PP": 54, "MP": 76, "MF": 92, "FF": 114}


def by_key(R):
    keys = {}
    for r in R:
        keys.setdefault(r["key"], {})[r["layer"]] = r
    return keys

def band_energy(f, s, a, T=1.0):
    """Energy over the first T seconds of a group of modes, cross terms (beating) included."""
    if len(f) == 0:
        return 0.0
    p = -s + 2j * np.pi * f
    z = p[:, None] + p.conj()[None, :]
    z = np.where(np.abs(z) < 1e-9, 1e-9, z)
    G = np.expm1(z * T) / z
    return float(sum(np.real(a[:, c] @ G @ a[:, c].conj()) for c in range(a.shape[1])) / 2)

def partial_gain(lo, hi, t, f0, limit_db=24):
    """Blend by partial level: the nearer layer's modes, unchanged in frequency, decay and
    phase, with one gain per partial moving its level toward the other layer's."""
    near, other, w = (lo, hi, t) if t < 0.5 else (hi, lo, 1 - t)
    spacing = float(np.clip(0.4 * f0, 7.0, 80.0))
    e = (np.abs(near["a"]) ** 2).sum(1) / near["s"]
    centres = []
    for f in near["f"][np.argsort(-e)]:
        if all(abs(f - c) >= spacing for c in centres):
            centres.append(f)
    centres = np.sort(centres)
    edges = np.concatenate([[0], (centres[1:] + centres[:-1]) / 2, [SR]])
    gain = np.ones(len(near["f"]))
    for a, b in zip(edges[:-1], edges[1:]):
        i = (near["f"] >= a) & (near["f"] < b)
        j = (other["f"] >= a) & (other["f"] < b)
        En = band_energy(near["f"][i], near["s"][i], near["a"][i])
        Eo = band_energy(other["f"][j], other["s"][j], other["a"][j])
        if En > 0:
            db = np.clip(10 * np.log10((Eo + 1e-12) / En), -limit_db, limit_db)
            gain[i] = 10 ** (w * db / 20)
    a = near["a"] * gain[:, None]
    total = np.sqrt(band_energy_sum(near, a) / (band_energy_sum(near, near["a"]) + 1e-30))
    n = min(len(lo["db"]), len(hi["db"]))
    return dict(near, a=a, db=(1 - t) * lo["db"][:n] + t * hi["db"][:n], res=near["res"] * total)

def band_energy_sum(r, a):
    return float((np.abs(a) ** 2 / r["s"][:, None]).sum())

def render(layers, vel, attack=0.1):
    names = sorted(layers, key=CENTRE.get)
    c = [CENTRE[l] for l in names]
    i = int(np.clip(np.searchsorted(c, vel) - 1, 0, len(c) - 2))
    t = float(np.clip((vel - c[i]) / (c[i + 1] - c[i]), 0, 1))
    f0 = 440 * 2 ** ((layers[names[i]]["key"] - 69) / 12)
    r = partial_gain(layers[names[i]], layers[names[i + 1]], t, f0)
    return decode(r, r["res"], attack) * (vel / 127) ** 2          # the SFZ's velocity gain law

def held_out(job):
    """Predict one layer from its two neighbours and compare, loudness matched."""
    layers, lo, mid, hi = job
    t = (CENTRE[mid] - CENTRE[lo]) / (CENTRE[hi] - CENTRE[lo])
    x, _ = load(layers[mid]["path"])
    near = layers[lo if t < 0.5 else hi]
    z0, z1 = load(layers[lo]["path"])[0], load(layers[hi]["path"])[0]
    n = min(len(z0), len(z1))
    q = partial_gain(layers[lo], layers[hi], t, 440 * 2 ** ((layers[lo]["key"] - 69) / 12))
    cands = {"per-partial level shift": decode(q, q["res"], 0.1),
             "nearest layer, rescaled": load(near["path"])[0],
             "nearest layer model, rescaled": decode(near, near["res"], 0.1),
             "audio crossfade of neighbours": (1 - t) * z0[:n] + t * z1[:n]}
    out = {}
    for name, y in cands.items():
        m = min(len(x), len(y), 3 * SR)
        y = y * np.sqrt((x[:m] ** 2).sum() / ((y[:m] ** 2).sum() + 1e-20))
        out[name] = (err(x[:m], y[:m], 0, 0.1), err(x[:m], y[:m], 0.1, 3.0))
    return out

if __name__ == "__main__":
    keys = by_key(pickle.load(open(sys.argv[1], "rb")))
    jobs = [(v, lo, mid, hi) for v in keys.values()
            for lo, mid, hi in (("PP", "MP", "MF"), ("MP", "MF", "FF")) if {lo, mid, hi} <= v.keys()]
    with ProcessPoolExecutor(8) as ex:
        E = list(ex.map(held_out, jobs))
    print(f"held-out layer, {len(jobs)} cases, median third-octave error in dB (attack / 0.1-3 s)")
    for name in E[0]:
        m = np.nanmedian([e[name] for e in E], axis=0)
        print(f"  {name:32s} {m[0]:.1f} / {m[1]:.1f}")

    out = OUT / "listen" / "velocity"
    out.mkdir(parents=True, exist_ok=True)
    for key in (35, 48, 60, 72):
        k = min(keys, key=lambda q: abs(q - key))
        notes = []
        for vel in np.linspace(45, 125, 17).round():
            y = render(keys[k], vel)[: int(1.2 * SR)]
            y = y * np.minimum(1, np.linspace(8, 0, len(y)))[:, None]
            notes.append(y)
        sf.write(out / f"sweep_key{k}.wav", np.clip(np.concatenate(notes), -1, 1), SR)
