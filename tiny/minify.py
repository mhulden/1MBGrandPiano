"""Minifier: shrink a .pmod to a .tpm, with levels from "same sound" to "smallest we still like".

    python tiny/minify.py levels
    python tiny/minify.py pack in.pmod out.tpm --level 3 [--drop-layers 1]
    python tiny/minify.py unpack in.tpm out.pmod                (same as tpm.py unpack)

Levels are cumulative. What they cost in sound was judged by ear on Splendid (level 1 and 3 sound like
the original model's 25 % fit, level 5 is the smallest we kept; level 6 has not been listened to).

For levels 1 and up, trim the modes first with `tiny/refit.py 0.25` (GPU, about 35 minutes) and export
that fit with analysis/export.py; the minifier only repacks what it is given.
"""
import sys, argparse, pathlib
sys.path.insert(0, pathlib.Path(__file__).parent.as_posix())
import pmodio, tpm, thin

O = tpm.Options
LEVELS = {
    0: ("same sound, entropy coded only", dict()),
    1: ("attack: 60 ms, 64 kb/s", dict(attack_ms=60, kbps=64)),
    2: ("attack: 50 ms, 48 kb/s, mono", dict(attack_ms=50, kbps=48, mono=1)),
    3: ("+ leave out the mid-soft layer (index 1 of 4)", dict(attack_ms=50, kbps=48, mono=1, drop=(1,))),
    4: ("+ coarser modes (4-bit phases, 1 dB, 10 % decay, 0.06 cent, weakest dropped) and 3 dB noise",
        dict(attack_ms=50, kbps=48, mono=1, drop=(1,), fq=3, aq=2, sq=2, pbits=4, pweak=0, prune_db=60, nq=2)),
    5: ("+ attack 40 ms, 32 kb/s (not listened to)",
        dict(attack_ms=40, kbps=32, mono=1, drop=(1,), fq=3, aq=2, sq=2, pbits=4, pweak=0, prune_db=60, nq=2)),
}

def minify(m, level, drop=None):
    """-> (tpm bytes, size parts)"""
    spec = dict(LEVELS[level][1])
    dropped = spec.pop("drop", ()) if drop is None else tuple(drop)
    if dropped:
        m = thin.thin(m, drop_layers=dropped)
    return tpm.pack(m, O(**spec))

if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["levels", "pack", "unpack"])
    ap.add_argument("src", nargs="?"); ap.add_argument("dst", nargs="?")
    ap.add_argument("--level", type=int, default=2)
    ap.add_argument("--drop-layers", type=int, nargs="*", default=None, help="replaces the layers a level drops")
    a = ap.parse_args()
    if a.cmd == "levels":
        for k, (text, _) in LEVELS.items(): print(k, text)
    elif a.cmd == "pack":
        data, parts = minify(pmodio.read(a.src), a.level, a.drop_layers)
        open(a.dst, "wb").write(data)
        print(f"{a.dst}: {len(data)} bytes  level {a.level}")
    else:
        pmodio.write(tpm.unpack(open(a.src, "rb").read()), a.dst)
