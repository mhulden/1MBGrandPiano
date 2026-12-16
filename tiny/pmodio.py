"""Read and write .pmod files (format: engine/PMOD.md), versions 1 and 2. Standalone."""
import struct
import numpy as np


def read(path):
    d = open(path, "rb").read()
    assert d[:4] == b"PMOD"
    version = struct.unpack_from("<I", d, 4)[0]
    assert version in (1, 2)
    rate, nl, nt, nb, ns, nr = struct.unpack_from("<fIIIII", d, 8)
    pos = 32
    m = dict(version=version, rate=rate, nl=nl, nt=nt, nb=nb)
    m["centre"] = []
    if version == 1:
        m["centre"] = list(struct.unpack_from(f"<{nl}f", d, pos)); pos += 4 * nl
    m["times"] = list(struct.unpack_from(f"<{nt}f", d, pos)); pos += 4 * nt
    m["bands"] = list(struct.unpack_from(f"<{nb + 1}f", d, pos)); pos += 4 * (nb + 1)
    m["regions"] = []
    for _ in range(nr):
        layer, lo, hi, kc, smp, off, damp = struct.unpack_from("<BBBBHHf", d, pos); pos += 12
        m["regions"].append(dict(layer=layer, lo=lo, hi=hi, kc=kc, sample=smp, offset=off, damper=damp))
    m["samples"] = []
    for _ in range(ns):
        n, frames, ntm = struct.unpack_from("<IIB", d, pos); pos += 12
        s = dict(frames=frames, nt=ntm, level=1.0)
        if version == 2:
            s["level"] = struct.unpack_from("<f", d, pos)[0]; pos += 4
        raw = np.frombuffer(d, np.uint8, 8 * n, pos).reshape(n, 8); pos += 8 * n
        s["fc"] = (raw[:, 0].astype(np.int64) | raw[:, 1].astype(np.int64) << 8 | raw[:, 2].astype(np.int64) << 16)
        s["sc"] = raw[:, 3].astype(np.int64)
        s["dl"], s["pl"], s["dr"], s["pr"] = (raw[:, i].astype(np.int64) for i in (4, 5, 6, 7))
        cells = ntm * 2 * nb
        s["noise"] = np.frombuffer(d, np.int8, cells, pos).astype(np.int64).reshape(ntm, 2, nb); pos += cells
        s["scale"], s["a48"], s["preskip"], npk = struct.unpack_from("<fIHH", d, pos); pos += 12
        s["packets"] = []
        for _ in range(npk):
            ln = struct.unpack_from("<H", d, pos)[0]; pos += 2
            s["packets"].append(bytes(d[pos:pos + ln])); pos += ln
        m["samples"].append(s)
    assert pos == len(d), "trailing bytes"
    return m


def write(m, path):
    out = bytearray(b"PMOD" + struct.pack("<I", m["version"]))
    out += struct.pack("<fIIIII", m["rate"], m["nl"], m["nt"], m["nb"], len(m["samples"]), len(m["regions"]))
    if m["version"] == 1:
        out += struct.pack(f"<{m['nl']}f", *m["centre"])
    out += struct.pack(f"<{m['nt']}f", *m["times"]) + struct.pack(f"<{m['nb'] + 1}f", *m["bands"])
    for g in m["regions"]:
        out += struct.pack("<BBBBHHf", g["layer"], g["lo"], g["hi"], g["kc"], g["sample"], g["offset"], g["damper"])
    for s in m["samples"]:
        n = len(s["fc"])
        out += struct.pack("<IIB3x", n, s["frames"], s["nt"])
        if m["version"] == 2:
            out += struct.pack("<f", s["level"])
        raw = np.zeros((n, 8), np.uint8)
        for i, v in enumerate((s["fc"] & 255, s["fc"] >> 8 & 255, s["fc"] >> 16 & 255, s["sc"], s["dl"], s["pl"], s["dr"], s["pr"])):
            raw[:, i] = v
        out += raw.tobytes() + s["noise"].astype(np.int8).tobytes()
        out += struct.pack("<fIHH", s["scale"], s["a48"], s["preskip"], len(s["packets"]))
        for p in s["packets"]:
            out += struct.pack("<H", len(p)) + p
    open(path, "wb").write(bytes(out))
