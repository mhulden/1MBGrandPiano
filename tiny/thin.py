"""Drop samples from a .pmod: whole velocity layers, and every second key above a limit.

    python tiny/thin.py in.pmod out.pmod [--drop-layers 1] [--pair-above 60]

A dropped key's neighbour takes over its span, so the engine plays it by shifting the neighbour's
tones and decay rates by the missing semitones.
"""
import sys, argparse, pathlib
sys.path.insert(0, pathlib.Path(__file__).parent.as_posix())
import pmodio


def thin(m, drop_layers=(), pair_above=None):
    layers = [l for l in range(m["nl"]) if l not in drop_layers]
    regs = []
    for new, l in enumerate(layers):
        rs = sorted((dict(g) for g in m["regions"] if g["layer"] == l), key=lambda g: g["lo"])
        if pair_above is not None:
            out, i = [], 0
            while i < len(rs):
                g = rs[i]
                if g["lo"] >= pair_above and i + 1 < len(rs) and rs[i + 1]["lo"] == g["hi"] + 1 and rs[i + 1]["lo"] >= pair_above:
                    h = rs[i + 1]                       # keep the lower key's sample, take over the upper key
                    g["hi"] = h["hi"]; i += 2
                else:
                    i += 1
                out.append(g)
            rs = out
        for g in rs:
            g["layer"] = new
        regs += rs
    used = sorted({g["sample"] for g in regs}); remap = {s: i for i, s in enumerate(used)}
    for g in regs:
        g["sample"] = remap[g["sample"]]
    n = dict(m)
    n["nl"] = len(layers)
    n["centre"] = [m["centre"][l] for l in layers] if m["centre"] else []
    n["regions"] = regs
    n["samples"] = [m["samples"][s] for s in used]
    return n


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("src"); ap.add_argument("dst")
    ap.add_argument("--drop-layers", type=int, nargs="*", default=[])
    ap.add_argument("--pair-above", type=int, default=None)
    a = ap.parse_args()
    m = thin(pmodio.read(a.src), a.drop_layers, a.pair_above)
    pmodio.write(m, a.dst)
    print(f"{a.dst}: {len(m['samples'])} samples, {len(m['regions'])} regions, layers {m['centre']}")
