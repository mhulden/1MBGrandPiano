"""Prototype codec: damped-sinusoid modes + short attack residual + band-noise tail."""
import numpy as np
from scipy.signal import find_peaks, stft, istft
from scipy.ndimage import median_filter
from common import *

SR = 44100
FSTEP = 60000     # frequency steps per octave; coarser steps smear the beating in the tail
MODE_BYTES = 8    # frequency 3, decay 1, and (dB, phase) per channel

def candidates(x, f0, max_peaks=160):
    """Spectral peaks from an early and a late window, strongest first, min spacing."""
    spacing = float(np.clip(0.4 * f0, 7.0, 80.0))
    found = {}
    for t0, t1 in ((0.03, 0.5), (0.1, 2.5), (1.0, 6.0)):
        seg = x[int(t0 * SR):int(t1 * SR)]
        if len(seg) < SR // 5:
            continue
        n = 1 << int(np.ceil(np.log2(len(seg) * 2)))
        S = np.abs(np.fft.rfft(seg * np.hanning(len(seg))[:, None], n, axis=0))
        S = np.sqrt((S ** 2).sum(1))
        db = 20 * np.log10(S + 1e-9)
        floor = median_filter(db, size=max(31, int(3 * spacing * n / SR)))
        pk, _ = find_peaks(db, distance=max(1, int(spacing * n / SR)))
        for p in pk:
            f = p * SR / n
            if f > 0.6 * f0 and f < 16000 and db[p] > floor[p] + 10 and db[p] > db.max() - 75:
                found[f] = max(found.get(f, -1e9), db[p] - db.max())
    chosen = []
    for f, _ in sorted(found.items(), key=lambda kv: -kv[1]):
        if all(abs(f - g) >= spacing for g in chosen):
            chosen.append(f)
        if len(chosen) == max_peaks:
            break
    return np.array(sorted(chosen)), spacing

def fit_modes(x, f0, order=6, passes=2):
    """Fit, subtract, and fit again on what is left."""
    f, s, a = _fit_once(x, f0, order)
    for _ in range(passes - 1):
        g = _fit_once(x - synth(f, s, a, len(x)), f0, order)
        f, s, a = (np.concatenate(p) for p in zip((f, s, a), g))
    return f, s, refit_amps(x, f, s)

def refit_amps(x, f, s, ridge=1e-4, power=0.5):
    """Joint weighted least squares for all amplitudes with the poles held fixed.
    The Gram matrix of damped exponentials is a geometric series, so only the
    right-hand side needs a pass over the audio."""
    if len(f) == 0:
        return np.zeros((0, x.shape[1]), complex)
    q = (-s + 2j * np.pi * f) / SR
    p = np.concatenate([q, q.conj()])          # x = sum c e^{pn}, real by symmetry
    K = len(p)
    G = np.zeros((K, K), complex)
    b = np.zeros((K, x.shape[1]), complex)
    B = 4096
    E = np.exp(np.outer(q.conj(), np.arange(B)))
    marks = [int(t * SR) for t in (0.008, 0.1, 0.5, 1.5, 4.0)] + [len(x)]
    for n0, n1 in zip(marks[:-1], marks[1:]):
        n1 = min(n1, len(x))
        if n1 - n0 < 64:
            continue
        w = 1.0 / (np.mean(x[n0:n1] ** 2) + 1e-6) ** power
        z = p.conj()[:, None] + p[None, :]
        den = np.expm1(z)
        small = np.abs(den) < 1e-12
        S = np.exp(z * n0) * np.expm1(z * (n1 - n0)) / np.where(small, 1, den)
        S[small] = n1 - n0
        G += w * S
        for c0 in range(n0, n1, B):                      # e^{p(c0+m)} = e^{p c0} e^{p m}
            seg = x[c0:min(c0 + B, n1)]
            half = np.exp(q.conj() * c0)[:, None] * (E[:, :len(seg)] @ seg)
            b[:K // 2] += w * half
    b[K // 2:] = b[:K // 2].conj()                       # x is real
    d = np.sqrt(np.real(np.diag(G)))
    Gn = G / np.outer(d, d)
    c = np.linalg.solve(Gn + ridge * np.eye(K), b / d[:, None]) / d[:, None]
    return 2 * c[:len(f)]

def _fit_once(x, f0, order):
    """x: (N, ch). Returns freq[Hz], sigma[1/s], complex amp (K, ch) at t=0."""
    cand, spacing = candidates(x, f0)
    N = len(x) + SR
    X = np.fft.rfft(x, N, axis=0)
    freqs, sigmas, amps = [], [], []
    for i, fc in enumerate(cand):
        lo = (cand[i - 1] + fc) / 2 if i else fc - spacing
        hi = (cand[i + 1] + fc) / 2 if i + 1 < len(cand) else fc + spacing
        lo, hi = max(lo, fc - spacing), min(hi, fc + spacing)
        bw = max(fc - lo, hi - fc)
        k0 = int(round(fc * N / SR))
        half = int(np.ceil(1.6 * bw * N / SR))
        M = 2 * half
        k = np.arange(-half, half)
        if k0 - half < 0 or k0 + half >= len(X):
            continue
        H = np.clip((1.5 * bw - np.abs(k) * SR / N) / (0.4 * bw), 0, 1)
        H = 0.5 - 0.5 * np.cos(np.pi * H)
        sub = np.zeros((M, x.shape[1]), complex)
        sub[k % M] = X[k0 + k] * H[:, None]
        y = np.fft.ifft(sub, axis=0) * (M / N)
        fs = M * SR / N
        m0 = int(np.ceil((0.03 + 1.0 / bw) * fs))
        m1 = int(min(len(x) / SR - 1.0 / bw, 12.0) * fs)
        n = m1 - m0
        if n < 12:
            continue
        seg = y[m0:m1]
        L = min(80, n // 2)
        Hk = np.concatenate([np.lib.stride_tricks.sliding_window_view(seg[:, c], L).T
                             for c in range(seg.shape[1])], axis=1)
        # eigenvectors of H H^H = left singular vectors of H
        w, U = np.linalg.eigh(Hk @ Hk.conj().T)
        p = min(order, L - 1)
        Us = U[:, ::-1][:, :p]
        z = np.linalg.eigvals(np.linalg.lstsq(Us[:-1], Us[1:], rcond=None)[0])
        z = z[np.abs(z) > 1e-6]
        s = np.log(z) * fs
        f = k0 * SR / N + s.imag / (2 * np.pi)
        sig = np.clip(-s.real, 0.05, 25.0)
        keep = (f >= lo) & (f < hi) & (-s.real > -0.5)
        if not keep.any():
            continue
        f, sig = f[keep], sig[keep]
        t = np.arange(m0, m1) / fs
        V = np.exp(np.outer(t, -sig + 2j * np.pi * (f - k0 * SR / N)))
        a = 2 * np.linalg.lstsq(V, seg, rcond=1e-4)[0]
        freqs += list(f); sigmas += list(sig); amps += list(a)
    return np.array(freqs), np.array(sigmas), np.array(amps).reshape(-1, x.shape[1])

def quantize(f, s, a):
    """Round to what MODE_BYTES per stereo mode would hold; prune inaudible modes."""
    if len(f) == 0:
        return f, s, a
    energy = (np.abs(a) ** 2).sum(1) / (2 * s)
    peak = np.abs(a).max()
    keep = (np.abs(a).max(1) > peak * 10 ** (-70 / 20)) & (energy > energy.max() * 1e-7) \
        & (np.abs(a).max(1) < 4.0)
    f, s, a = f[keep], s[keep], a[keep]
    f = 2 ** (np.round(np.log2(f) * FSTEP) / FSTEP)              # 0.02 cent, 24 bit
    s = np.exp(np.round(np.log(s) / 0.05) * 0.05)                 # 5 % steps, 8 bit
    mag = 10 ** (np.round(20 * np.log10(np.abs(a) + 1e-9) / 0.5) * 0.5 / 20)
    ph = np.round(np.angle(a) / (2 * np.pi) * 256) / 256 * 2 * np.pi
    return f, s, mag * np.exp(1j * ph)

def synth(f, s, a, n, ch=2):
    out = np.zeros((n, ch))
    for fk, sk, ak in zip(f, s, a):
        amax = np.abs(ak).max()
        m = min(n, int(max(0.0, np.log(amax / 2e-5)) / sk * SR) + 1)
        e = np.exp((-sk + 2j * np.pi * fk) * np.arange(m) / SR)
        out[:m] += (e[:, None] * ak[None, :]).real
    ramp = int(0.002 * SR)
    out[:ramp] *= np.linspace(0, 1, ramp)[:, None]
    return out

# ---- stochastic tail: band levels at a few log-spaced times -----------------
NFFT, HOP = 1024, 256
EDGES = np.unique(np.round(np.geomspace(1, NFFT // 2 + 1, 25)).astype(int))
EDGES[0] = 0
TIMES = np.array([0, .03, .07, .12, .2, .35, .6, 1.0, 1.7, 3.0, 5.0, 8.0, 12.0, 20.0])

def _spec(x):
    return stft(x.T, SR, nperseg=NFFT, noverlap=NFFT - HOP)[2]   # (ch, bins, frames)

def noise_params(res, x):
    """Residual level per band and time, capped (after the onset) by the floor
    between partials of the original, measured with a window that resolves them."""
    S = np.abs(_spec(res)) ** 2
    LONG = 4096
    P = np.abs(stft(x.T, SR, nperseg=LONG, noverlap=LONG - HOP)[2]) ** 2
    tp = np.arange(P.shape[2]) * HOP / SR
    f_long = np.arange(P.shape[1]) * SR / LONG
    t = np.arange(S.shape[2]) * HOP / SR
    out = []
    for i, tc in enumerate(TIMES):
        lo = (TIMES[i - 1] + tc) / 2 if i else 0
        hi = (TIMES[i + 1] + tc) / 2 if i + 1 < len(TIMES) else 1e9
        sel = (t >= lo) & (t <= hi)
        if not sel.any():
            break
        # median over bins *and* frames: leftover partials must not be smeared into noise
        out.append(np.stack([np.median(S[:, a:b][:, :, sel], axis=(1, 2))
                             for a, b in zip(EDGES[:-1], EDGES[1:])], 1) / np.log(2))
        selp = (tp >= lo) & (tp <= hi)
        if tc >= 0.2 and selp.any():
            for j, (a, b) in enumerate(zip(EDGES[:-1], EDGES[1:])):
                fa, fb = a * SR / NFFT, b * SR / NFFT
                wide = (f_long >= fa - 150) & (f_long < fb + 150)    # enough bins in the bass
                floor = np.percentile(P[:, wide][:, :, selp], 25, axis=(1, 2)) / -np.log(0.75)
                out[-1][:, j] = np.minimum(out[-1][:, j], floor * LONG / NFFT)
    db = 10 * np.log10(np.array(out) + 1e-14)                    # (T, ch, band)
    return np.round(db / 1.5) * 1.5

def noise_synth(db, n, seed=0):
    w = np.random.default_rng(seed).standard_normal((n, db.shape[1]))
    W = _spec(w)
    W /= np.sqrt((np.abs(W) ** 2).mean(axis=(1, 2), keepdims=True))
    t = np.arange(W.shape[2]) * HOP / SR
    centers = (EDGES[:-1] + EDGES[1:] - 1) / 2
    for c in range(db.shape[1]):
        per_t = np.stack([np.interp(t, TIMES[:len(db)], db[:, c, b]) for b in range(db.shape[2])])
        per_bin = np.stack([np.interp(np.arange(W.shape[1]), centers, per_t[:, j])
                            for j in range(len(t))], 1)
        W[c] *= 10 ** (per_bin / 20)
    y = istft(W, SR, nperseg=NFFT, noverlap=NFFT - HOP)[1].T
    return y[:n]

def attack_window(n, attack):
    """Complementary fade: stored residual -> synthetic noise."""
    g = np.zeros(n)
    a, b = int(attack * 0.6 * SR), int(attack * SR)
    g[:a] = 1
    g[a:b] = np.cos(np.linspace(0, np.pi / 2, b - a))[:n - a] if n > a else 0
    return g[:, None]
