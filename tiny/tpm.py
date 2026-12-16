"""tinypmod: a smaller container for .pmod files, with adjustable loss.

    python tiny/tpm.py pack    in.pmod out.tpm [--preset NAME] [--fq 2 --pbits 5 ...]
    python tiny/tpm.py unpack  in.tpm  out.pmod
    python tiny/tpm.py presets

`pack` reads a .pmod (versions 1 and 2, engine/PMOD.md), quantises it as asked, rebuilds the
attack audio so that it still cancels what the quantised modes got wrong, and writes an entropy
coded file. `unpack` writes an ordinary .pmod, which the C engine and web/pmod.js play unchanged.
tinyplayer.js reads the .tpm directly. The file layout is described in tiny/TPM.md.
"""
import sys, struct, math, argparse, dataclasses
import numpy as np
sys.path.insert(0, __import__("pathlib").Path(__file__).parent.as_posix())
import pmodio, opusio
from rangecoder import Encoder, Decoder, Uint, zig, unzig

FSTEP, FRAME_UNIT = 60000, 1024
ATTACK_REF_S = 0.1                       # window of the attack audio in the input files


@dataclasses.dataclass
class Options:
    fq: int = 1                # frequency step, in 0.02 cent
    aq: int = 1                # amplitude step, in 0.5 dB
    sq: int = 1                # decay step, in 5 %
    pbits: int = 8             # phase bits of strong modes
    pweak: int = 8             # phase bits of weak modes (0 = a fixed pseudo-random phase)
    weak_db: float = 40.0      # weak: this far below the strongest mode of the sample
    prune_db: float = 0.0      # drop modes this far below the strongest mode (0 = keep all)
    nq: int = 1                # noise step, in 1.5 dB
    attack_ms: float = 100.0   # length of the stored attack
    kbps: float = 0.0          # Opus bitrate for it; 0 keeps the input's packets when nothing else changed
    scale_db: float = 0.5      # attack scale quantisation
    mono: int = 0              # 1: the attack is the same on both channels

PRESETS = {
    "pack":   Options(),                                                  # same sound, entropy coded
    "light":  Options(pbits=6, pweak=4, kbps=96),
    "medium": Options(pbits=5, pweak=3, aq=2, sq=2, fq=2, nq=2, attack_ms=60, kbps=64),
    "small":  Options(pbits=4, pweak=0, aq=2, sq=2, fq=3, nq=2, attack_ms=50, kbps=48, mono=1, prune_db=60),
}

# ---- parameters -----------------------------------------------------------
def mode_values(fc, sc, dl, pl, dr, pr):
    f = 2.0 ** (fc / FSTEP)
    sig = np.exp((sc - 128) * 0.05)
    A = [10.0 ** ((d * 0.5 - 115) / 20) for d in (dl, dr)]
    ph = [p * 2 * np.pi / 256 for p in (pl, pr)]
    return f, sig, A, ph

def synth(fc, sc, dl, pl, dr, pr, n, rate):
    """Modes of one sample over its first n samples: (n, 2), with the 2 ms fade-in."""
    if len(fc) == 0:
        return np.zeros((n, 2))
    f, sig, A, ph = mode_values(fc, sc, dl, pl, dr, pr)
    t = np.arange(n) / rate
    out = np.zeros((n, 2))
    for lo in range(0, len(f), 256):
        sl = slice(lo, lo + 256)
        env = np.exp(-np.outer(t, sig[sl]))
        arg = 2 * np.pi * np.outer(t, f[sl])
        for c in range(2):
            out[:, c] += (env * np.cos(arg + ph[c][sl]) * A[c][sl]).sum(1)
    return out * np.minimum(t / 0.002, 1)[:, None]

def window(n, ms, rate):
    g = np.zeros(n)
    b = int(ms / 1000 * rate); a = int(0.6 * b)
    g[:a] = 1
    g[a:b] = np.cos(np.linspace(0, np.pi / 2, b - a))[:max(0, min(n, b) - a)] if n > a else 0
    return g[:, None]

def scrambled_phase(i):
    return (i * 97 + 53) & 255

def order_by_life(dl, dr, sc):
    amp = np.maximum(dl, dr) * 0.5 - 115                     # dB
    return np.argsort(-(amp + 100) / np.exp((sc - 128) * 0.05), kind="stable")

# ---- quantisation (the encoder's side; the decoder's formulas are in dequantise) -------
def quantise_modes(s, o):
    n = len(s["fc"])
    if n == 0:
        return dict(fq=np.zeros(0, int), sq=np.zeros(0, int), dlq=np.zeros(0, int), drq=np.zeros(0, int),
                    plq=np.zeros(0, int), prq=np.zeros(0, int))
    dl, dr = s["dl"], s["dr"]
    if o.prune_db > 0:
        top = max(dl.max(), dr.max())
        keep = np.maximum(dl, dr) >= top - 2 * o.prune_db
        s = {k: (v[keep] if k in ("fc", "sc", "dl", "pl", "dr", "pr") else v) for k, v in s.items()}
    idx = np.argsort(s["fc"], kind="stable")
    g = {k: s[k][idx] for k in ("fc", "sc", "dl", "pl", "dr", "pr")}
    q = dict(fq=np.round(g["fc"] / o.fq).astype(int), sq=np.round((g["sc"] - 128) / o.sq).astype(int),
             dlq=np.round(g["dl"] / o.aq).astype(int), drq=np.round(g["dr"] / o.aq).astype(int))
    top = max(q["dlq"].max(), q["drq"].max()) if len(g["fc"]) else 0
    q["top"] = int(top)
    weak = np.maximum(q["dlq"], q["drq"]) * o.aq < top * o.aq - 2 * o.weak_db
    for name, key in (("plq", "pl"), ("prq", "pr")):
        bits = np.where(weak, o.pweak, o.pbits)
        q[name] = np.where(bits > 0, np.round(g[key] * (1 << bits) / 256).astype(int) % (1 << np.maximum(bits, 1)), 0)
    q["weak"] = weak
    return q

def dequantise(q, o, n_expect=None):
    n = len(q["fq"])
    weak = np.maximum(q["dlq"], q["drq"]) * o.aq < q["top"] * o.aq - 2 * o.weak_db if n else np.zeros(0, bool)
    out = dict(fc=q["fq"] * o.fq, sc=q["sq"] * o.sq + 128,
               dl=np.clip(q["dlq"] * o.aq, 0, 255), dr=np.clip(q["drq"] * o.aq, 0, 255))
    for name, key in (("plq", "pl"), ("prq", "pr")):
        bits = np.where(weak, o.pweak, o.pbits)
        v = np.where(bits > 0, np.round(q[name] * 256 / (1 << np.maximum(bits, 1))).astype(int) % 256,
                     [scrambled_phase(i + (key == "pr") * 131) for i in range(n)])
        out[key] = v
    out["sc"] = np.clip(out["sc"], 0, 255)
    return {k: np.asarray(v, dtype=np.int64) for k, v in out.items()}

# ---- the stream -----------------------------------------------------------
class Models:
    def __init__(self, o):
        self.df, self.ds, self.da, self.dd = Uint(16), Uint(8), Uint(8), Uint(1)
        self.pd = Uint(1); self.nm = Uint(1); self.top = Uint(1); self.fr = Uint(1)
        self.nz0, self.nzt, self.nzr = Uint(2), Uint(3), Uint(2)
        self.ascale, self.a48, self.pre, self.plen = Uint(1), Uint(1), Uint(1), Uint(4)
        self.level = Uint(1); self.nt = Uint(1)
        self.reg = [Uint(1) for _ in range(8)]
        self.flag = [1024]

bl = lambda v: min(int(v).bit_length(), 15)

def put_sample(enc, M, o, q, nz, a, s, version):
    n = len(q["fq"])
    enc.cat = 'header'
    M.nm.put(enc, n)
    M.nt.put(enc, s["nt"])
    M.fr.put(enc, (s["frames"] + FRAME_UNIT - 1) // FRAME_UNIT)
    if version == 2:
        M.level.put(enc, zig(int(round(20 * math.log10(s["level"]) * 4))))
    if n:
        M.top.put(enc, q["top"])
    pf, ps, pa, dfl = 0, 0, 0, 0
    for i in range(n):
        enc.cat = 'f'
        d = q["fq"][i] - pf; pf = q["fq"][i]
        M.df.put(enc, d, min(dfl, 15))
        c = min(bl(d), 7)
        enc.cat = 'decay'
        M.ds.put(enc, zig(q["sq"][i] - ps), c); ps = q["sq"][i]
        enc.cat = 'amp'
        M.da.put(enc, zig(q["dlq"][i] - pa), c); pa = q["dlq"][i]
        M.dd.put(enc, zig(q["drq"][i] - q["dlq"][i]))
        dfl = bl(d)
        weak = max(q["dlq"][i], q["drq"][i]) * o.aq < q["top"] * o.aq - 2 * o.weak_db
        bits = o.pweak if weak else o.pbits
        enc.cat = 'phase'
        if bits:
            enc.direct(int(q["plq"][i]), bits)
            M.pd.put(enc, zig(((q["prq"][i] - q["plq"][i] + (1 << bits) // 2) % (1 << bits)) - (1 << bits) // 2))
    # noise: first time point predicted from the band below, later ones from the time before
    enc.cat = 'noise'
    nzq = nz
    for t in range(nzq.shape[0]):
        for b in range(nzq.shape[2]):
            pred = nzq[t - 1, 0, b] if t else (nzq[0, 0, b - 1] if b else 0)
            (M.nzt if t else M.nz0).put(enc, zig(int(nzq[t, 0, b] - pred)), min(b, 2) if t else int(b > 0))
            M.nzr.put(enc, zig(int(nzq[t, 1, b] - nzq[t, 0, b])), int(t > 0))
    enc.cat = 'attack'
    sq_, a48, pre, packets = a
    M.ascale.put(enc, sq_)
    M.a48.put(enc, a48)
    M.pre.put(enc, zig(pre - 312))
    for k, p in enumerate(packets):
        M.plen.put(enc, len(p), min(k, 3))

def get_sample(dec, M, o, nb, version):
    n = M.nm.get(dec)
    s = dict(nt=M.nt.get(dec))
    s["frames"] = M.fr.get(dec) * FRAME_UNIT
    s["level"] = 10 ** (unzig(M.level.get(dec)) / 4 / 20) if version == 2 else 1.0
    q = dict(top=M.top.get(dec) if n else 0)
    for k in ("fq", "sq", "dlq", "drq", "plq", "prq"):
        q[k] = np.zeros(n, int)
    pf, ps, pa, dfl = 0, 0, 0, 0
    for i in range(n):
        d = M.df.get(dec, min(dfl, 15)); pf += d; q["fq"][i] = pf
        c = min(bl(d), 7)
        ps += unzig(M.ds.get(dec, c)); q["sq"][i] = ps
        pa += unzig(M.da.get(dec, c)); q["dlq"][i] = pa
        q["drq"][i] = pa + unzig(M.dd.get(dec))
        dfl = bl(d)
        weak = max(q["dlq"][i], q["drq"][i]) * o.aq < q["top"] * o.aq - 2 * o.weak_db
        bits = o.pweak if weak else o.pbits
        if bits:
            q["plq"][i] = dec.direct(bits)
            q["prq"][i] = (q["plq"][i] + unzig(M.pd.get(dec))) % (1 << bits)
    nz = np.zeros((s["nt"], 2, nb), int)
    for t in range(s["nt"]):
        for b in range(nb):
            pred = nz[t - 1, 0, b] if t else (nz[0, 0, b - 1] if b else 0)
            nz[t, 0, b] = pred + unzig((M.nzt if t else M.nz0).get(dec, min(b, 2) if t else int(b > 0)))
            nz[t, 1, b] = nz[t, 0, b] + unzig(M.nzr.get(dec, int(t > 0)))
    sq_ = M.ascale.get(dec)
    a48 = M.a48.get(dec)
    pre = unzig(M.pre.get(dec)) + 312
    npk = -(-(a48 + pre) // 960)
    lens = [M.plen.get(dec, min(k, 3)) for k in range(npk)]
    return s, q, nz, (sq_, a48, pre, lens)

# ---- pack -------------------------------------------------------------------
def attack_of(s, m):
    """Input's attack audio at the source rate, x scale x its window already applied."""
    x48 = opusio.decode(s["packets"], s["preskip"], s["a48"]) * s["scale"]
    return opusio.from48(x48, m["rate"])

def pack(m, o, verbose=False):
    rate = m["rate"]
    version = m["version"]
    enc = Encoder(); M = Models(o)
    blobs = []
    stats = dict(modes=0, noise=0, attack=0, other=0, modes_n=0)
    lossy_modes = (o.fq, o.aq, o.sq, o.pbits, o.pweak) != (1, 1, 1, 8, 8) or o.prune_db > 0
    change_attack = lossy_modes or o.attack_ms != 100 or o.kbps > 0 or o.mono
    # regions first
    put_regions(enc, M, m)
    for s in m["samples"]:
        q = quantise_modes(s, o)
        nzq = np.round(s["noise"] / o.nq).astype(int)
        npk_in = s["packets"]
        before = len(enc.out)
        if change_attack:
            atk = attack_of(s, m)
            n_old = len(atk)
            L = int(round(o.attack_ms / 1000 * rate)); L = min(L, n_old)
            w_old = window(n_old, 100, rate)
            if len(q["fq"]):
                d = dequantise(q, o)
                new = synth(d["fc"], d["sc"], d["dl"], d["pl"], d["dr"], d["pr"], n_old, rate)
                old = synth(s["fc"], s["sc"], s["dl"], s["pl"], s["dr"], s["pr"], n_old, rate)
                e = (old - new) * s["level"]
            else:
                e = np.zeros((n_old, 2))
            base = atk / np.maximum(w_old, 0.7)               # the recording minus the old modes (to 80 ms)
            tgt = (base + e)[:L] * window(L, o.attack_ms, rate)
            if o.mono:
                tgt = np.repeat(tgt.mean(1, keepdims=True), 2, 1)
            x48 = opusio.to48(tgt, rate)
            peak = float(np.abs(x48).max())
            sq_ = int(math.ceil(20 * math.log10(max(peak, 1.0)) / o.scale_db))
            scale = 10 ** (sq_ * o.scale_db / 20)
            kb = o.kbps or 96
            pre, packets = opusio.encode((x48 / scale).astype(np.float32), kb * 1000)
            a = (sq_, len(x48), pre, packets)
        else:
            sq_ = int(round(20 * math.log10(max(s["scale"], 1.0)) / o.scale_db))
            a = (sq_, s["a48"], s["preskip"], npk_in)
            q_scale_ok = abs(10 ** (sq_ * o.scale_db / 20) - s["scale"]) < 1e-3 * s["scale"]
            assert q_scale_ok or o.scale_db != 0.5, "scale not on the grid"
        put_sample(enc, M, o, q, nzq, a, s, version)
        blobs += list(a[3])
    stream = enc.finish()
    head = header(m, o, len(stream), len(m["samples"]))
    payload = b"".join(blobs)
    parts = dict(head=len(head), stream=len(stream), packets=len(payload))
    parts.update({k: round(v / 8) for k, v in enc.cost.items()})
    return head + stream + payload, parts

def header(m, o, stream_len, ns):
    h = bytearray(b"TPM1")
    h += struct.pack("<BBHBBBBBBBB", m["version"], 0, int(round(m["rate"])), m["nl"], m["nt"], m["nb"],
                     o.fq, o.aq, o.sq, o.pbits, o.pweak)
    h += struct.pack("<HBBBf", ns, o.nq, int(round(o.weak_db)), int(o.scale_db * 10), 0.0)
    h += struct.pack("<I", stream_len)
    if m["version"] == 1:
        h += struct.pack(f"<{m['nl']}f", *m["centre"])
    h += struct.pack(f"<{m['nt']}f", *m["times"]) + struct.pack(f"<{m['nb'] + 1}f", *m["bands"])
    return bytes(h)

def put_regions(enc, M, m):
    R = m["regions"]
    M.reg[0].put(enc, len(R))
    prev = dict(layer=0, lo=0, hi=0, kc=0, sample=-1, offset=0, damper=0.0)
    for g in R:
        M.reg[1].put(enc, g["layer"])
        M.reg[2].put(enc, zig(g["lo"] - prev["lo"]))
        M.reg[3].put(enc, g["hi"] - g["lo"])
        M.reg[4].put(enc, zig(g["kc"] - g["lo"]))
        M.reg[5].put(enc, zig(g["sample"] - prev["sample"] - 1))
        M.reg[6].put(enc, g["offset"])
        same = g["damper"] == prev["damper"]
        enc.bit(M.flag, 0, int(not same))
        if not same:
            enc.direct(struct.unpack("<I", struct.pack("<f", g["damper"]))[0], 32)
        prev = g

def get_regions(dec, M):
    n = M.reg[0].get(dec)
    R, prev = [], dict(lo=0, sample=-1, damper=0.0)
    for _ in range(n):
        g = dict(layer=M.reg[1].get(dec))
        g["lo"] = prev["lo"] + unzig(M.reg[2].get(dec))
        g["hi"] = g["lo"] + M.reg[3].get(dec)
        g["kc"] = g["lo"] + unzig(M.reg[4].get(dec))
        g["sample"] = prev["sample"] + 1 + unzig(M.reg[5].get(dec))
        g["offset"] = M.reg[6].get(dec)
        if dec.bit(M.flag, 0):
            g["damper"] = struct.unpack("<f", struct.pack("<I", dec.direct(32)))[0]
        else:
            g["damper"] = prev["damper"]
        R.append(g); prev = g
    return R

# ---- unpack -------------------------------------------------------------------
def unpack(data):
    assert data[:4] == b"TPM1"
    version, _f, rate, nl, nt, nb, fq, aq, sq, pbits, pweak = struct.unpack_from("<BBHBBBBBBBB", data, 4)
    ns, nq, weak_db, scale_db10, _r = struct.unpack_from("<HBBBf", data, 16)
    stream_len = struct.unpack_from("<I", data, 25)[0]
    pos = 29
    o = Options(fq=fq, aq=aq, sq=sq, pbits=pbits, pweak=pweak, weak_db=float(weak_db), nq=nq, scale_db=scale_db10 / 10)
    m = dict(version=version, rate=float(rate), nl=nl, nt=nt, nb=nb, centre=[])
    if version == 1:
        m["centre"] = list(struct.unpack_from(f"<{nl}f", data, pos)); pos += 4 * nl
    m["times"] = list(struct.unpack_from(f"<{nt}f", data, pos)); pos += 4 * nt
    m["bands"] = list(struct.unpack_from(f"<{nb + 1}f", data, pos)); pos += 4 * (nb + 1)
    dec = Decoder(data[pos:pos + stream_len]); blob = pos + stream_len
    M = Models(o)
    m["regions"] = get_regions(dec, M)
    m["samples"] = []
    for _ in range(ns):
        s, q, nz, (sq_, a48, pre, lens) = get_sample(dec, M, o, nb, version)
        d = dequantise(q, o)
        order = order_by_life(d["dl"], d["dr"], d["sc"]) if len(d["fc"]) else np.zeros(0, int)
        s.update({k: v[order] for k, v in d.items()})
        s["noise"] = (nz * o.nq).clip(-128, 127)
        s["scale"] = 10 ** (sq_ * o.scale_db / 20)
        s["a48"], s["preskip"] = a48, pre
        s["packets"] = []
        for ln in lens:
            s["packets"].append(bytes(data[blob:blob + ln])); blob += ln
        m["samples"].append(s)
    assert blob == len(data), (blob, len(data))
    return m

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["pack", "unpack", "presets"])
    ap.add_argument("src", nargs="?"); ap.add_argument("dst", nargs="?")
    ap.add_argument("--preset", default="pack")
    for f in dataclasses.fields(Options):
        ap.add_argument("--" + f.name.replace("_", "-"), type=type(f.default), default=None)
    a = ap.parse_args()
    if a.cmd == "presets":
        for k, v in PRESETS.items(): print(k, v)
        return
    if a.cmd == "pack":
        o = dataclasses.replace(PRESETS[a.preset], **{f.name: getattr(a, f.name) for f in dataclasses.fields(Options)
                                                          if getattr(a, f.name) is not None})
        data, parts = pack(pmodio.read(a.src), o)
        open(a.dst, "wb").write(data)
        print(f"{a.dst}: {len(data)} bytes  {parts}")
    else:
        pmodio.write(unpack(open(a.src, "rb").read()), a.dst)

if __name__ == "__main__":
    main()
