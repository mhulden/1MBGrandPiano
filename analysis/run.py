"""CPU encoder and evaluator.

    python analysis/run.py                  # fit every sample -> out/encoded_init.pkl, evaluate
    python analysis/run.py out/encoded.pkl  # evaluate an existing encoding (e.g. after refine.py)
"""
import os, sys, subprocess, tempfile, pickle
os.environ["OMP_NUM_THREADS"] = os.environ["OPENBLAS_NUM_THREADS"] = "1"
from concurrent.futures import ProcessPoolExecutor
from scipy.signal import stft
from modal import *

OUT = ROOT / "out"
ATTACKS = [0.05, 0.10, 0.20]
WORKERS = int(os.environ.get("WORKERS", 8))      # each takes a few hundred MB
SPANS = ["attack", "to 2 s", "2-5 s", "after 5 s"]

def third_octave_db(x):
    S = np.abs(stft(x.mean(1), SR, nperseg=2048, noverlap=1536)[2]) ** 2
    f = np.fft.rfftfreq(2048, 1 / SR)
    fc = 31.5 * 2 ** (np.arange(28) / 3)
    B = []
    for c in fc:
        sel = (f >= c / 2 ** (1 / 6)) & (f < c * 2 ** (1 / 6))
        if sel.any():
            B.append(S[sel].sum(0))
    return 10 * np.log10(np.array(B) + 1e-12)

def err(x, y, t0, t1):
    A, B = third_octave_db(x), third_octave_db(y)
    t = np.arange(A.shape[1]) * 512 / SR
    sel = (A > A.max() - 50) & ((t >= t0) & (t < t1))[None, :]
    return np.abs(A - B)[sel].mean() if sel.any() else np.nan

def floor_excess(x, y):
    """Narrow-band level of model minus original *between* partials (dB), 0.1-3 s."""
    A, B = (20 * np.log10(np.abs(stft(v.mean(1)[int(.1 * SR):int(3 * SR)], SR, nperseg=4096)[2]) + 1e-7)
            for v in (x, y))
    sel = (A < np.percentile(A, 70, axis=0)) & (np.fft.rfftfreq(4096, 1 / SR)[:, None] < 8000)
    return np.median((B - A)[sel])

def encode(item):
    (layer, key), path = item
    x, _ = load(path)
    f0 = 440 * 2 ** ((key - 69) / 12)
    f, s, a = quantize(*fit_modes(x, f0))
    y = synth(f, s, a, len(x))
    res = x - y
    db = noise_params(res, x)
    sel = slice(int(.2 * SR), int(2 * SR))
    snr = 10 * np.log10((x[sel] ** 2).sum() / (res[sel] ** 2).sum())
    return dict(layer=layer, key=key, path=path, f=f, s=s, a=a, db=db, snr=snr,
                res=res[:int(max(ATTACKS) * SR)].astype(np.float32), n=len(x))

def codec_roundtrip(blocks, kbps):
    """Opus-code all attack residuals as one stream; return decoded blocks and bytes."""
    joined = np.concatenate(blocks)
    scale = max(1.0, np.abs(joined).max())
    with tempfile.TemporaryDirectory() as d:
        sf.write(f"{d}/a.wav", joined / scale, SR, subtype="FLOAT")
        run = lambda *c: subprocess.run(["ffmpeg", "-loglevel", "error", "-y", *c], check=True)
        run("-i", f"{d}/a.wav", "-c:a", "libopus", "-b:a", f"{kbps}k", f"{d}/a.opus")
        run("-i", f"{d}/a.opus", "-ar", str(SR), "-c:a", "pcm_f32le", f"{d}/b.wav")
        z = sf.read(f"{d}/b.wav", always_2d=True)[0] * scale
        size = os.path.getsize(f"{d}/a.opus")
    z = np.pad(z, ((0, max(0, len(joined) - len(z))), (0, 0)))
    cuts = np.cumsum([len(b) for b in blocks])[:-1]
    return np.split(z[:len(joined)], cuts), size

def decode(r, res_block, attack):
    y = synth(r["f"], r["s"], r["a"], r["n"])
    g = attack_window(r["n"], attack)
    noise = noise_synth(r["db"], r["n"], seed=r["key"])
    m = int(attack * SR)
    out = y + noise * np.sqrt(np.clip(1 - g ** 2, 0, 1))
    out[:m] += res_block[:m] * g[:m]
    return out

def score(job):
    r, blk, attack = job
    x, _ = load(r["path"])
    y = decode(r, blk, attack)
    return (err(x, y, 0, attack), err(x, y, attack, 2.0), err(x, y, 2.0, 5.0), err(x, y, 5.0, 99),
            floor_excess(x, y))

def evaluate(R, listen_dir):
    nm = np.array([len(r["f"]) for r in R])
    mode_b, noise_b = int(nm.sum() * MODE_BYTES), int(sum(r["db"].size for r in R))
    print(f"samples {len(R)}  modes/sample median {np.median(nm):.0f} max {nm.max()}")
    print(f"waveform SNR of modes alone, 0.2-2 s: median {np.median([r['snr'] for r in R]):.1f} dB")
    print(f"mode data {mode_b/1e6:.2f} MB, noise envelopes {noise_b/1e6:.2f} MB (uncompressed)")
    best = None
    with ProcessPoolExecutor(WORKERS) as ex:
        for att in ATTACKS:
            blocks = [r["res"][:int(att * SR)] for r in R]
            dec, size = codec_roundtrip(blocks, 96)
            E = np.array(list(ex.map(score, [(r, d, att) for r, d in zip(R, dec)])))
            e = np.nanmedian(E, axis=0)
            print(f"attack {att*1000:3.0f} ms: attack data {size/1e6:.2f} MB, total "
                  f"{(size+mode_b+noise_b)/1e6:.2f} MB | third-octave error dB: "
                  + ", ".join(f"{n} {v:.1f}" for n, v in zip(SPANS, e))
                  + f" | floor excess {e[4]:+.1f} dB")
            if att == 0.10:
                best = dec
    # listening files: original then reconstruction, per note
    listen_dir.mkdir(parents=True, exist_ok=True)
    gap = np.zeros((SR // 2, 2))
    ab = []
    for layer, key in [("MF", 35), ("MF", 48), ("MF", 60), ("FF", 60), ("PP", 60), ("MF", 72), ("MF", 83)]:
        i = min((i for i, r in enumerate(R) if r["layer"] == layer),
                key=lambda i: abs(R[i]["key"] - key))     # nearest sampled key
        r = R[i]; x, _ = load(r["path"]); y = decode(r, best[i], 0.10)
        tag = f"{layer}_{key}"
        sf.write(listen_dir / f"{tag}_original.wav", x, SR)
        sf.write(listen_dir / f"{tag}_model.wav", np.clip(y, -1, 1), SR)
        sf.write(listen_dir / f"{tag}_modes_only.wav", np.clip(synth(r["f"], r["s"], r["a"], r["n"]), -1, 1), SR)
        n = min(len(x), 6 * SR)
        fade = np.minimum(1, np.linspace(10, 0, n))[:, None]
        ab += [x[:n] * fade, gap, np.clip(y[:n], -1, 1) * fade, gap, gap]
    sf.write(listen_dir / "ab_original_then_model.wav", np.concatenate(ab), SR)

if __name__ == "__main__":
    OUT.mkdir(exist_ok=True)
    if len(sys.argv) > 1:
        src = pathlib.Path(sys.argv[1])
        evaluate(pickle.load(open(src, "rb")), OUT / "listen" / src.stem)
    else:
        with ProcessPoolExecutor(WORKERS) as ex:
            R = list(ex.map(encode, regions().items()))
        pickle.dump(R, open(OUT / "encoded_init.pkl", "wb"))
        evaluate(R, OUT / "listen" / "encoded_init")
