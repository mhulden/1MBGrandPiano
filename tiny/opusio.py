"""Opus through libopus (ctypes) for the short attack audio, and resampling helpers."""
import ctypes
import numpy as np
from scipy.signal import resample_poly

_lib = ctypes.CDLL("libopus.so.0")
_lib.opus_encoder_create.restype = ctypes.c_void_p
_lib.opus_decoder_create.restype = ctypes.c_void_p
_lib.opus_encoder_destroy.argtypes = [ctypes.c_void_p]
_lib.opus_decoder_destroy.argtypes = [ctypes.c_void_p]
_lib.opus_encode_float.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_int32]
_lib.opus_decode_float.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int32, ctypes.c_void_p, ctypes.c_int, ctypes.c_int]


def decode(packets, preskip, frames):
    """Opus packets -> (frames, 2) float32 at 48 kHz, as PMOD.md describes."""
    err = ctypes.c_int()
    dec = ctypes.c_void_p(_lib.opus_decoder_create(48000, 2, ctypes.byref(err)))
    pcm = np.zeros((960 * len(packets), 2), np.float32)
    for i, p in enumerate(packets):
        n = _lib.opus_decode_float(dec, p, len(p), pcm[i * 960:].ctypes.data, 960, 0)
        assert n == 960
    _lib.opus_decoder_destroy(dec)
    return pcm[preskip:preskip + frames]


def encode(x48, bitrate, vbr=True, complexity=10):
    """(n, 2) float32 at 48 kHz -> (preskip, [packets])."""
    err = ctypes.c_int()
    enc = ctypes.c_void_p(_lib.opus_encoder_create(48000, 2, 2049, ctypes.byref(err)))
    _lib.opus_encoder_ctl(enc, 4002, ctypes.c_int32(int(bitrate)))
    _lib.opus_encoder_ctl(enc, 4010, ctypes.c_int32(complexity))
    _lib.opus_encoder_ctl(enc, 4006, ctypes.c_int32(1 if vbr else 0))
    look = ctypes.c_int32()
    _lib.opus_encoder_ctl(enc, 4027, ctypes.byref(look))
    frames = int(np.ceil((len(x48) + look.value) / 960))
    pcm = np.zeros((frames * 960, 2), np.float32)
    pcm[:len(x48)] = x48
    buf = ctypes.create_string_buffer(4000)
    packets = []
    for i in range(frames):
        block = np.ascontiguousarray(pcm[i * 960:(i + 1) * 960])
        n = _lib.opus_encode_float(enc, block.ctypes.data, 960, buf, 4000)
        assert n > 0
        packets.append(buf.raw[:n])
    _lib.opus_encoder_destroy(enc)
    return look.value, packets


def to48(x, rate):
    g = np.gcd(48000, int(round(rate)))
    return resample_poly(x, 48000 // g, int(round(rate)) // g, axis=0).astype(np.float32)


def from48(x, rate):
    g = np.gcd(48000, int(round(rate)))
    return resample_poly(x, int(round(rate)) // g, 48000 // g, axis=0).astype(np.float32)
