"""Decode every attack of a .pmod with libopus, for web/test.mjs.
Writes the raw 48 kHz float32 stereo output of each sample, one after another."""
import ctypes, struct, sys
import numpy as np

data = open(sys.argv[1], "rb").read()
pos = 0

def read(fmt):
    global pos
    values = struct.unpack_from("<" + fmt, data, pos)
    pos += struct.calcsize("<" + fmt)
    return values

_, version, _, n_layers, n_times, n_bands, n_samples, n_regions = read("4sIfIIIII")
centres = n_layers if version == 1 else 0
pos += 4 * (centres + n_times + n_bands + 1) + 12 * n_regions

lib = ctypes.CDLL("libopus.so.0")
lib.opus_decoder_create.restype = ctypes.c_void_p
lib.opus_decoder_destroy.argtypes = [ctypes.c_void_p]
lib.opus_decode_float.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int32,
                                  ctypes.c_void_p, ctypes.c_int, ctypes.c_int]
with open(sys.argv[2], "wb") as out:
    for _ in range(n_samples):
        n_modes, _, t = read("IIB3x")
        pos += 4 if version == 2 else 0          # level
        pos += 8 * n_modes + t * 2 * n_bands
        _, _, _, n_packets = read("fIHH")
        error = ctypes.c_int()
        decoder = ctypes.c_void_p(lib.opus_decoder_create(48000, 2, ctypes.byref(error)))
        pcm = np.zeros((960, 2), np.float32)
        for _ in range(n_packets):
            size, = read("H")
            assert lib.opus_decode_float(decoder, data[pos:pos + size], size, pcm.ctypes.data, 960, 0) == 960
            pos += size
            out.write(pcm.tobytes())
        lib.opus_decoder_destroy(decoder)
