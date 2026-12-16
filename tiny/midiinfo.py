"""Minimal MIDI reader for choosing and cutting test passages (notes + pedal), no dependencies."""
import struct

def read(path):
    d = open(path, "rb").read()
    fmt, ntr, div = struct.unpack(">HHH", d[8:14]); pos = 14; evs = []; tempos = [(0, 500000)]
    for _ in range(ntr):
        assert d[pos:pos+4] == b"MTrk"; n = struct.unpack(">I", d[pos+4:pos+8])[0]; p = pos + 8; end = p + n; pos = end
        tick = 0; run = 0
        def vl():
            nonlocal p
            v = 0
            while True:
                b = d[p]; p += 1; v = v << 7 | b & 127
                if not b & 128: return v
        while p < end:
            tick += vl(); b = d[p]
            if b == 0xFF:
                typ = d[p+1]; p += 2; ln = vl()
                if typ == 0x51: tempos.append((tick, int.from_bytes(d[p:p+3], "big")))
                p += ln; continue
            if b in (0xF0, 0xF7):
                p += 1; p += vl(); continue
            if b & 128: run = b; p += 1
            k = run >> 4
            if k in (8, 9, 0xB, 0xA, 0xE): evs.append((tick, run, d[p], d[p+1])); p += 2
            else: evs.append((tick, run, d[p], 0)); p += 1
    tempos.sort(); evs.sort(key=lambda e: e[0])
    def secs(tick):
        t = 0.0; last = 0; tp = 500000
        for tt, v in tempos:
            if tt >= tick: break
            t += (tt - last) * tp / 1e6 / div; last = tt; tp = v
        return t + (tick - last) * tp / 1e6 / div
    return [(secs(t), s, a, b) for t, s, a, b in evs]
