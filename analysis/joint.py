"""EXPERIMENT, NOT PART OF THE PIPELINE: it lost to trimming the per-layer fit
(see METHODOLOGY.md).

Joint fit of all velocity layers of a key: one set of mode frequencies and decays,
per-layer complex amplitudes and noise levels.

Variants: "shared"  f and sigma common to all layers
          "corr"    common f and sigma plus a small penalised correction per layer
          "fshared" common f, free sigma per layer
Starts from the per-layer encoding (out/encoded.pkl).

    python analysis/joint.py test          # compare the variants on a few keys
    python analysis/joint.py all VARIANT   # every key -> out/encoded_joint.pkl
"""
import sys, time, pickle, math
import numpy as np, torch
from modal import *
from refine import DEV, GPU_CAP_BYTES, Target, synth_gpu, refine, trim

MODE_SHARED, MODE_LAYER, MODE_CORR = 5, 4, 2   # bytes: f+sigma+layer mask; 2x(dB,phase); df+dsigma
TEST_KEYS = [23, 35, 48, 60, 65, 72, 83, 91]

def cluster(layers):
    """Match modes across layers (at most one per layer per cluster).
    Returns f, sigma, weight per cluster and, per layer, the cluster of each mode."""
    energy = {l: (np.abs(r["a"]) ** 2).sum(1) / r["s"] for l, r in layers.items()}
    cf, cs, cw, members = [], [], [], []
    where = {l: np.zeros(len(r["f"]), int) for l, r in layers.items()}
    for l in sorted(layers, key=lambda l: -len(layers[l]["f"])):
        r = layers[l]
        e = energy[l] / (energy[l].max() + 1e-30)
        for i in np.argsort(-e):
            f, s, w = r["f"][i], r["s"][i], e[i] + 1e-9
            tol = max(0.3, f * 0.0006)                       # about 1 cent
            near = [j for j in range(len(cf)) if abs(cf[j] - f) < tol and l not in members[j]]
            if near:
                j = min(near, key=lambda j: abs(cf[j] - f))
                t = w / (cw[j] + w)
                cf[j] += t * (f - cf[j]); cs[j] *= (s / cs[j]) ** t; cw[j] += w
                members[j].add(l)
                where[l][i] = j
            else:
                where[l][i] = len(cf)
                cf.append(f); cs.append(s); cw.append(w); members.append({l})
    return np.array(cf), np.array(cs), np.array(cw), where

def joint_refine(layers, variant, iters=600, cap=1.0, prune_db=-60):
    names = list(layers)
    L = len(names)
    f_init, s_init, weight, _ = cluster(layers)
    top = np.argsort(-weight)[:int(cap * max(len(r["f"]) for r in layers.values()))]
    f_init, s_init = f_init[top], s_init[top]
    K = len(f_init)
    audio = [load(layers[l]["path"])[0] for l in names]
    targets = [Target(torch.tensor(x.T, dtype=torch.float32, device=DEV), len(layers[l]["db"]))
               for l, x in zip(names, audio)]
    a0 = torch.tensor(np.stack([refit_amps(x, f_init, s_init) for x in audio]),
                      dtype=torch.complex64, device=DEV)                 # (L, K, ch)
    scale = a0.abs().amax((0, 2))[None, :, None] + 1e-5
    f0 = torch.tensor(f_init, dtype=torch.float64, device=DEV)
    p = lambda t: t.clone().requires_grad_(True)
    df = p(torch.zeros(K, device=DEV))
    ls = p(torch.tensor(np.log(s_init), dtype=torch.float32, device=DEV))
    u = p(torch.view_as_real(a0 / scale))
    dbs = [p(torch.tensor(layers[l]["db"], dtype=torch.float32, device=DEV)) for l in names]
    cf = p(torch.zeros(L, K, device=DEV))        # per-layer corrections, units of 0.1 Hz
    cs = p(torch.zeros(L, K, device=DEV))        # and of log sigma
    groups = [{"params": [df], "lr": 0.15}, {"params": [ls], "lr": 0.02},
              {"params": [u], "lr": 0.01}, {"params": dbs, "lr": 0.25}]
    if variant == "corr":
        groups += [{"params": [cf], "lr": 0.05}, {"params": [cs], "lr": 0.02}]
    if variant == "fshared":
        groups += [{"params": [cs], "lr": 0.02}]
    opt = torch.optim.Adam(groups)
    sched = torch.optim.lr_scheduler.CosineAnnealingLR(opt, iters, eta_min=0)

    def current(i):
        f = f0 + 0.1 * (df + cf[i]).double()
        s = torch.exp((ls + cs[i]).clamp(math.log(0.02), math.log(60.0)))
        a = torch.view_as_complex(u[i].contiguous()) * scale[0]
        return f, s, a

    for _ in range(iters):
        opt.zero_grad()
        for i in range(L):          # one layer at a time keeps memory at the single-note level
            f, s, a = current(i)
            loss = targets[i].loss(synth_gpu(f, s, a, len(audio[i])), dbs[i])
            if variant == "corr":   # corrections cost something: 1 Hz or 50 % decay ~ 0.1 loss
                loss = loss + 0.01 * (cf[i].abs().mean() + 0.5 * cs[i].abs().mean() * 10) / 1.0
            loss.backward()
        opt.step()
        sched.step()

    out, used = {}, []
    for i, l in enumerate(names):
        with torch.no_grad():
            f, s, a = (v.cpu().numpy() for v in current(i))
            db = np.round(dbs[i].cpu().numpy() / 1.5) * 1.5
        a = a.astype(complex)
        mag = np.abs(a).max(1)
        energy = mag ** 2 / (2 * s)
        used.append((mag > mag.max() * 10 ** (-70 / 20)) & (energy > energy.max() * 10 ** (prune_db / 10)) & (mag < 4))
        f, s, a = quantize(f[used[-1]], s[used[-1]], a[used[-1]])
        x = audio[i]
        y = synth(f, s, a, len(x))
        sel = slice(int(.2 * SR), int(2 * SR))
        r = layers[l]
        out[l] = dict(r, f=f, s=s, a=a, db=db, id=np.nonzero(used[i])[0],res=(x - y)[:len(r["res"])].astype(np.float32),
                      snr=10 * np.log10((x[sel] ** 2).sum() / ((x - y)[sel] ** 2).sum()))
    used = np.array(used)
    bytes_ = used.any(0).sum() * MODE_SHARED + used.sum() * (MODE_LAYER + (MODE_CORR if variant != "shared" else 0))
    return out, int(bytes_)

def by_key(R):
    keys = {}
    for r in R:
        keys.setdefault(r["key"], {})[r["layer"]] = r
    return keys

if __name__ == "__main__":
    from run import decode, err, floor_excess, OUT
    torch.set_num_threads(4)
    torch.cuda.set_per_process_memory_fraction(GPU_CAP_BYTES / torch.cuda.get_device_properties(0).total_memory)
    keys = by_key(pickle.load(open(OUT / "encoded.pkl", "rb")))

    def score(r):
        x, _ = load(r["path"])
        y = decode(r, r["res"], 0.1)
        return [err(x, y, 0, .1), err(x, y, .1, 2), err(x, y, 2, 5), err(x, y, 5, 99), floor_excess(x, y), r["snr"]]

    def retry(*args):
        for _ in range(60):
            try:
                return joint_refine(*args)
            except torch.cuda.OutOfMemoryError:
                print("GPU full, waiting", flush=True)
                torch.cuda.empty_cache(); time.sleep(30)
        raise SystemExit("gave up: GPU memory unavailable")

    if sys.argv[1] == "test":
        def report(name, notes, nbytes, t):
            m = np.nanmean([score(r) for r in notes], axis=0)
            print(f"{name:10s} 0-.1 {m[0]:.2f}  .1-2 {m[1]:.2f}  2-5 {m[2]:.2f}  5+ {m[3]:.2f}  floor {m[4]:+.2f}"
                  f"  snr {m[5]:.1f}  mode data {nbytes/1e3:.0f} kB  ({time.time()-t:.0f}s)", flush=True)
        base = [r for k in TEST_KEYS for r in keys[k].values()]
        report("per-layer", base, sum(len(r["f"]) for r in base) * MODE_BYTES, time.time())
        for variant, cap in (("shared", 1.0), ("shared", 0.7), ("corr", 1.0)):
            t = time.time()
            res = [retry(keys[k], variant, 600, cap) for k in TEST_KEYS]
            notes = [r for o, _ in res for r in o.values()]
            pickle.dump(notes, open(OUT / f"test_{variant}_{int(cap*100)}.pkl", "wb"))
            report(f"{variant} {cap}", notes, sum(b for _, b in res), t)
        for frac in (0.7, 0.45):          # the fair comparison: trim the per-layer fit too
            t = time.time()
            notes = []
            for r in base:
                x, _ = load(r["path"])
                notes.append(refine(trim(r, frac), x))
            report(f"per-layer {frac}", notes, sum(len(r["f"]) for r in notes) * MODE_BYTES, t)
    else:
        variant = sys.argv[2]
        done, nbytes, t = [], 0, time.time()
        for i, (k, layers) in enumerate(sorted(keys.items())):
            out, b = retry(layers, variant)
            done += out.values(); nbytes += b
            if i % 5 == 4:
                print(f"{i+1}/{len(keys)} keys  {(time.time()-t)/60:.0f} min", flush=True)
        pickle.dump(done, open(OUT / "encoded_joint.pkl", "wb"))
        print(f"finished {len(done)} samples; mode data {nbytes/1e6:.3f} MB ({variant})")
