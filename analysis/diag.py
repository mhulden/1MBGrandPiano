import pickle, sys
from run import *
R = pickle.load(open(OUT / "encoded.pkl", "rb"))
db = lambda v: 10 * np.log10(np.mean(v ** 2) + 1e-20)
for layer, key in [("MF", 48), ("MF", 60), ("MF", 83), ("PP", 35)]:
    r = next(r for r in R if (r["layer"], r["key"]) == (layer, key))
    x, _ = load(r["path"])
    m = synth(r["f"], r["s"], r["a"], r["n"]); nz = noise_synth(r["db"], r["n"])
    print(layer, key, "modes", len(r["f"]))
    for t0, t1 in [(0, .1), (.1, .5), (.5, 1), (1, 2), (2, 3), (3, 5), (5, 8)]:
        s = slice(int(t0 * SR), int(t1 * SR))
        if len(x[s]) < 100: break
        print(f"  {t0}-{t1}s orig {db(x[s]):6.1f} modes {db(m[s]):6.1f} resid {db(x[s]-m[s]):6.1f} noise {db(nz[s]):6.1f}")
