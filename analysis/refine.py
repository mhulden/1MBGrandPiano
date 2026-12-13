"""GPU refinement of the modal fit: gradient descent on multi-resolution spectra.

The noise tail enters the loss as expected power, |modes|^2 + ln2 * N, so no random
signal is needed during optimisation and L1 on log power matches the noise *median*.

    python analysis/refine.py            # all samples -> out/encoded.pkl
    python analysis/refine.py MF:60 ...  # a few, printing before/after errors
    python analysis/refine.py --keep 0.45   # trim out/encoded.pkl and re-refine
                                            #   -> out/encoded_trim.pkl
"""
import os, sys, time, pickle, math
import numpy as np, torch
from modal import *

DEV = "cuda"
GPU_CAP_BYTES = 2.0e9          # other jobs share this GPU
SIZES = (512, 2048, 8192)
torch.set_num_threads(4)

def power(sig, n):
    """sig (ch, N) -> STFT power (ch, bins, frames), scipy 'spectrum' scaling."""
    w = torch.hann_window(n, device=sig.device)
    S = torch.stft(sig, n, n // 4, window=w, return_complex=True, pad_mode="constant")
    return (S.real ** 2 + S.imag ** 2) / w.sum() ** 2

def with_mid(sig):             # L, R, (L+R)/2 : the mid term pins the stereo phase
    return torch.cat([sig, sig.mean(0, keepdim=True)])

def interp_matrix(x_new, x_old):
    """W such that W @ v == np.interp(x_new, x_old, v)."""
    eye = np.eye(len(x_old))
    return torch.tensor(np.stack([np.interp(x_new, x_old, e) for e in eye], 1),
                        dtype=torch.float32, device=DEV)

def synth_gpu(f, s, a, N, B=4096):
    """Same signal as modal.synth, as a block-factorised matrix product."""
    m = torch.arange(B, device=DEV, dtype=torch.float64)
    c0 = torch.arange(0, N, B, device=DEV, dtype=torch.float64)
    sig, w = s.double() / SR, 2 * math.pi * f.double() / SR

    def expo(n):                                  # e^{(-sig + i w) n}, (K, len(n))
        ph = torch.remainder(w[:, None] * n[None, :], 2 * math.pi)
        return torch.polar(torch.exp(-sig[:, None] * n[None, :]).float(), ph.float())

    E, C = expo(m), expo(c0)                      # (K, B), (K, blocks)
    out = [(E.T @ (C * a[:, c][:, None])).real.T.reshape(-1)[:N] for c in range(a.shape[1])]
    y = torch.stack(out)                          # (ch, N)
    ramp = int(0.002 * SR)
    fade = torch.ones(N, device=DEV)
    fade[:ramp] = torch.linspace(0, 1, ramp, device=DEV)
    return y * fade

class Target:
    """Spectra of one recording, and the loss of a (modes, noise) candidate against it."""

    def __init__(self, X, nT):
        N = X.shape[1]
        self.X, self.head = X, int(0.1 * SR)
        self.head_energy = (X[:, :self.head] ** 2).sum() + 1e-9
        centers = (EDGES[:-1] + EDGES[1:] - 1) / 2
        self.res = []
        for n in SIZES:
            t = np.arange(N // (n // 4) + 1) * (n // 4) / SR
            bins = np.arange(n // 2 + 1) * NFFT / n              # position on the noise grid
            Px = power(with_mid(X), n)
            freq = torch.arange(n // 2 + 1, device=DEV) * SR / n
            wf = 1 / (freq + 500.0)                                # roughly log-frequency weight
            wf = (wf / wf.mean())[None, :, None]
            wt = torch.tensor(np.where(t < 0.08, 0.2, 1.0), dtype=torch.float32, device=DEV)
            self.res.append((n, Px, torch.log(Px + 1e-11), wf * wt[None, None, :],
                             interp_matrix(t, TIMES[:nT]), interp_matrix(bins, centers)))

    def loss(self, y, db):
        return loss_fn(self.X, self.head, self.head_energy, self.res, y, db)

def _loss(X, head, head_energy, res, y, db):
    loss = ((y[:, :head] - X[:, :head]) ** 2).sum() / head_energy
    Y = with_mid(y)
    amp = 10 ** (db / 10)                                  # noise power at NFFT
    amp = torch.cat([amp, amp.mean(1, keepdim=True) / 2], 1)       # + mid channel
    for n, Px, logPx, w, Wt, Wf in res:
        dbn = 10 * torch.log10(amp + 1e-14)
        lin = torch.einsum("ft,tcb,kb->ckf", Wt, dbn, Wf)          # (ch, bins, frames)
        Pn = 10 ** (lin / 10) * (NFFT / n)
        Py = power(Y, n) + math.log(2) * Pn
        logPy = torch.log(Py + 1e-11)
        loss = loss + (w * (logPy - logPx).abs()).mean() / len(SIZES)
        mx, my = torch.sqrt(Px + 1e-14), torch.sqrt(Py + 1e-14)
        loss = loss + 0.5 * (mx - my).abs().sum() / mx.sum() / len(SIZES)
    return loss

def compiled(fn):
    """torch.compile halves the time of a fit, by fusing the loss's many small
    passes over memory. It builds C helpers, so it needs Python's headers:
    python3-dev, or a copy in .venv/pyhdr. Without them the loss runs as it is."""
    hdr = ROOT / ".venv" / "pyhdr"
    if hdr.exists():
        os.environ["CPATH"] = f"{hdr}/python3.12:{hdr}"
    torch._dynamo.config.suppress_errors = True
    return torch.compile(fn, dynamic=True)

loss_fn = compiled(_loss) if os.environ.get("COMPILE") == "1" else _loss

def trim(r, frac):
    """Keep the strongest fraction of modes (by energy); refine() then compensates."""
    e = (np.abs(r["a"]) ** 2).sum(1) / r["s"]
    keep = np.sort(np.argsort(-e)[:int(frac * len(e))])
    return dict(r, f=r["f"][keep], s=r["s"][keep], a=r["a"][keep])

def refine(r, x, iters=600, log=False):
    N = len(x)
    X = torch.tensor(x.T, dtype=torch.float32, device=DEV)
    K = len(r["f"])
    f0 = torch.tensor(r["f"], dtype=torch.float64, device=DEV)
    a0 = torch.tensor(r["a"], dtype=torch.complex64, device=DEV)
    scale = a0.abs().amax(1, keepdim=True) + 1e-5
    df = torch.zeros(K, device=DEV, requires_grad=True)             # units of 0.1 Hz
    ls = torch.tensor(np.log(r["s"]), dtype=torch.float32, device=DEV, requires_grad=True)
    u = torch.view_as_real(a0 / scale).clone().requires_grad_(True)
    nT = len(r["db"])
    db = torch.tensor(r["db"], dtype=torch.float32, device=DEV, requires_grad=True)  # (T,ch,band)

    target = Target(X, len(r["db"]))
    opt = torch.optim.Adam([{"params": [df], "lr": 0.15}, {"params": [ls], "lr": 0.02},
                            {"params": [u], "lr": 0.01}, {"params": [db], "lr": 0.25}])
    sched = torch.optim.lr_scheduler.CosineAnnealingLR(opt, iters, eta_min=0)
    for g in opt.param_groups:
        g.setdefault("initial_lr", g["lr"])

    def current():
        f = f0 + 0.1 * df.double()
        s = torch.exp(ls.clamp(math.log(0.02), math.log(60.0)))
        a = torch.view_as_complex(u.contiguous()) * scale
        return f, s, a

    for it in range(iters):
        f, s, a = current()
        loss = target.loss(synth_gpu(f, s, a, N), db)
        opt.zero_grad()
        loss.backward()
        opt.step()
        sched.step()
        if log and (it % 200 == 0 or it == iters - 1):
            print(f"    it {it:5d} loss {loss.item():.4f}")

    with torch.no_grad():
        f, s, a = (v.cpu().numpy() for v in current())
        noise_db = np.round(db.cpu().numpy() / 1.5) * 1.5
    f, s, a = quantize(f, s, a.astype(complex))
    out = dict(r, f=f, s=s, a=a, db=noise_db)
    y = synth(f, s, a, N)
    res = x - y
    sel = slice(int(.2 * SR), int(2 * SR))
    out["snr"] = 10 * np.log10((x[sel] ** 2).sum() / (res[sel] ** 2).sum())
    out["res"] = res[:len(r["res"])].astype(np.float32)
    return out

if __name__ == "__main__":
    from run import decode, err, floor_excess, OUT
    total = torch.cuda.get_device_properties(0).total_memory
    torch.cuda.set_per_process_memory_fraction(GPU_CAP_BYTES / total)
    keep = float(sys.argv[2]) if sys.argv[1:2] == ["--keep"] else None
    R = pickle.load(open(OUT / ("encoded.pkl" if keep else "encoded_init.pkl"), "rb"))
    target = OUT / ("encoded_trim.pkl" if keep else "encoded.pkl")
    if keep:
        R = [trim(r, keep) for r in R]
    if len(sys.argv) > 1 and not keep:
        want = [(a.split(":")[0], int(a.split(":")[1])) for a in sys.argv[1:]]
        for r in R:
            if (r["layer"], r["key"]) not in want:
                continue
            x, _ = load(r["path"])
            t = time.time()
            torch.cuda.reset_peak_memory_stats()
            q = refine(r, x)
            dt = time.time() - t
            print(f"{r['layer']} {r['key']} modes {len(r['f'])}->{len(q['f'])} {dt:.0f}s "
                  f"peak {torch.cuda.max_memory_allocated()/1e9:.2f} GB")
            for name, p in (("before", r), ("after", q)):
                y = decode(p, p["res"], 0.1)
                print(f"   {name:6s} third-octave 0-.1 {err(x,y,0,.1):.1f}  .1-2 {err(x,y,.1,2):.1f}"
                      f"  2-5 {err(x,y,2,5):.1f}  5+ {err(x,y,5,99):.1f} | floor {floor_excess(x,y):+.1f}"
                      f" | snr {p['snr']:.1f}")
    else:
        done, part = [], target.with_suffix(".partial.pkl")
        if part.exists():
            done = pickle.load(open(part, "rb"))
        have = {(r["layer"], r["key"]) for r in done}
        t = time.time()
        for i, r in enumerate(R):
            if (r["layer"], r["key"]) in have:
                continue
            x, _ = load(r["path"])
            for attempt in range(60):
                try:
                    done.append(refine(r, x))
                    break
                except torch.cuda.OutOfMemoryError:
                    print("GPU full, waiting", flush=True)
                    torch.cuda.empty_cache(); time.sleep(30)
            else:
                raise SystemExit("gave up: GPU memory unavailable")
            if len(done) % 10 == 0:
                pickle.dump(done, open(part, "wb"))
                print(f"{len(done)}/{len(R)}  {(time.time()-t)/60:.0f} min", flush=True)
        done.sort(key=lambda r: (r["key"], r["layer"]))
        pickle.dump(done, open(target, "wb"))
        part.unlink(missing_ok=True)       # only for resuming an interrupted run
        print("finished", len(done))
