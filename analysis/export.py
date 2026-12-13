"""Pack an encoding into the binary model file the C engine loads.

    python analysis/export.py [out/encoded.pkl] [out/splendid.pmod]

The layout and the meaning of every field are specified in engine/PMOD.md.
"""
import re, sys, struct, ctypes, pickle, pathlib
from scipy.signal import resample_poly
from modal import *
from velocity import CENTRE

VERSION = 1
ATTACK = 0.1
UNDAMPED = 5.0          # SFZ release times above this mean "no damper"
RELEASE_CC = 0.7        # added by the SFZ's release controller at its default

def opus_encode(x48, bitrate=96000):
    lib = ctypes.CDLL("libopus.so.0")
    lib.opus_encoder_create.restype = ctypes.c_void_p
    lib.opus_encoder_destroy.argtypes = [ctypes.c_void_p]
    lib.opus_encode_float.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int,
                                      ctypes.c_char_p, ctypes.c_int32]
    err = ctypes.c_int()
    enc = ctypes.c_void_p(lib.opus_encoder_create(48000, 2, 2049, ctypes.byref(err)))  # AUDIO
    assert err.value == 0
    lib.opus_encoder_ctl(enc, 4002, ctypes.c_int32(bitrate))                          # SET_BITRATE
    look = ctypes.c_int32()
    lib.opus_encoder_ctl(enc, 4027, ctypes.byref(look))                               # GET_LOOKAHEAD
    frames = int(np.ceil((len(x48) + look.value) / 960))
    pcm = np.zeros((frames * 960, 2), np.float32)
    pcm[:len(x48)] = x48
    buf = ctypes.create_string_buffer(4000)
    packets = []
    for i in range(frames):
        block = np.ascontiguousarray(pcm[i * 960:(i + 1) * 960])
        n = lib.opus_encode_float(enc, block.ctypes.data, 960, buf, 4000)
        assert n > 0
        packets.append(buf.raw[:n])
    lib.opus_encoder_destroy(enc)
    return look.value, packets

def sfz_regions():
    out = []
    for layer in LAYERS:
        for line in (INST / "Data" / f"{layer}.txt").read_text().splitlines():
            kv = dict(re.findall(r"(\w+)=([^\s]+)", line))
            if "pitch_keycenter" not in kv:
                continue
            release = float(kv.get("ampeg_release", 0))
            damper = 0.0 if release >= UNDAMPED else release + RELEASE_CC
            out.append((layer, int(kv["lokey"]), int(kv["hikey"]), int(kv["pitch_keycenter"]),
                        int(kv.get("offset", 0)), damper))
    return out

def pack_sample(r, level=None):
    """`level` (version 2 only) scales everything the reader decodes for this sample."""
    f, s, a = r["f"], r["s"], r["a"]
    # longest-lived first, so the engine can drop dead modes by shortening its loop
    life = np.log(np.maximum(np.abs(a).max(1), 2e-5) / 2e-5) / s
    order = np.argsort(-life)
    f, s, a = f[order], s[order], a[order]
    code = np.round(np.log2(f) * FSTEP).astype(np.int64)
    assert code.min() >= 0 and code.max() < 2 ** 24
    decay = np.clip(np.round(np.log(s) / 0.05) + 128, 0, 255).astype(int)
    db = np.clip(np.round((20 * np.log10(np.abs(a) + 1e-12) + 115) / 0.5), 0, 255).astype(int)
    ph = np.round(np.angle(a) / (2 * np.pi) * 256).astype(int) % 256
    out = [struct.pack("<IIB3x", len(f), r["n"], len(r["db"]))]
    if level is not None:
        out.append(struct.pack("<f", level))
    for i in range(len(f)):
        out.append(int(code[i]).to_bytes(3, "little") +
                   bytes([decay[i], db[i, 0], ph[i, 0], db[i, 1], ph[i, 1]]))
    out.append(np.clip(np.round(r["db"] / 1.5), -128, 127).astype(np.int8).tobytes())
    m = int(ATTACK * SR)
    tail = r["res"][:m] * attack_window(r["n"], ATTACK)[:m]      # fade stored in the data
    x48 = resample_poly(tail, 160, 147, axis=0)
    scale = max(1.0, float(np.abs(x48).max()))
    preskip, packets = opus_encode((x48 / scale).astype(np.float32))
    out.append(struct.pack("<fIHH", scale, len(x48), preskip, len(packets)))
    out += [struct.pack("<H", len(p)) + p for p in packets]
    return b"".join(out), sum(len(p) for p in packets)

if __name__ == "__main__":
    src = sys.argv[1] if len(sys.argv) > 1 else ROOT / "out" / "encoded.pkl"
    dst = sys.argv[2] if len(sys.argv) > 2 else ROOT / "out" / "splendid.pmod"
    R = pickle.load(open(src, "rb"))
    index = {(r["layer"], r["key"]): i for i, r in enumerate(R)}
    regs = [g for g in sfz_regions() if (g[0], g[3]) in index]
    n_bands = len(EDGES) - 1
    head = [b"PMOD", struct.pack("<I", VERSION),
            struct.pack("<fIIIII", SR, len(LAYERS), len(TIMES), n_bands, len(R), len(regs)),
            np.array([CENTRE[l] for l in LAYERS], "<f4").tobytes(),
            np.array(TIMES, "<f4").tobytes(),
            np.maximum((EDGES - 0.5) * SR / NFFT, 0).astype("<f4").tobytes()]
    for layer, lo, hi, kc, offset, damper in regs:
        head.append(struct.pack("<BBBBHHf", LAYERS.index(layer), lo, hi, kc,
                                index[(layer, kc)], offset, damper))
    packed = [pack_sample(r) for r in R]
    blob = b"".join(head + [p[0] for p in packed])
    pathlib.Path(dst).write_bytes(blob)
    modes = sum(len(r["f"]) for r in R) * MODE_BYTES
    print(f"{dst}: {len(blob)/1e6:.2f} MB  ({len(R)} samples, {len(regs)} regions; modes "
          f"{modes/1e6:.2f} MB, attack audio {sum(p[1] for p in packed)/1e6:.2f} MB)")
