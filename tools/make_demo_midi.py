"""Write demo.mid: Bach's C major prelude (BWV 846, first bars) with a crescendo
and pedal, then repeated notes, a chromatic run and loud chords.

    python tools/make_demo_midi.py out/demo.mid
"""
import struct, sys

TPQ = 480
events = []                                   # (tick, status, a, b)
note = lambda t, k, v, d: events.extend([(t, 0x90, k, v), (t + d, 0x80, k, 0)])
pedal = lambda t, v: events.append((t, 0xB0, 64, v))

# each bar is one chord, played twice as the prelude's arpeggio figure
bars = ["48 52 55 60 64", "48 50 57 62 65", "47 50 55 62 65", "48 52 55 60 64",
        "48 52 57 64 69", "48 50 54 57 62", "47 50 55 62 67", "47 48 52 55 60"]
t, step = 0, TPQ // 4
for i, bar in enumerate(bars):
    a, b, c, d, e = map(int, bar.split())
    vel = 45 + i * 9                          # pianissimo to fortissimo
    for half in range(2):
        pedal(t, 0)
        pedal(t + 20, 127)
        for j, k in enumerate([a, b, c, d, e, c, d, e]):
            length = 8 * step - j * step if j < 2 else step
            note(t + j * step, k, vel - (0 if j < 2 else 8), length)
        t += 8 * step
note(t, 36, 96, 4 * TPQ)
for k in (60, 64, 67, 72):
    note(t, k, 96, 4 * TPQ)
t += 5 * TPQ
pedal(t, 0)
for i in range(16):                           # one key, rising velocity
    note(t, 67, 30 + i * 6, TPQ // 5)
    t += TPQ // 3
t += TPQ
for i, k in enumerate(range(36, 97)):         # every key: shows the sample transitions
    note(t, k, 80, TPQ // 6)
    t += TPQ // 8
t += TPQ
for chord in ((29, 41, 57, 60, 65), (31, 43, 55, 59, 62), (24, 36, 60, 64, 67, 72)):
    pedal(t, 0)
    pedal(t + 20, 127)
    for k in chord:
        note(t, k, 118, TPQ)
    t += 2 * TPQ
pedal(t + 6 * TPQ, 0)

def varlen(n):
    out = [n & 127]
    while n > 127:
        n >>= 7
        out.append(128 | (n & 127))
    return bytes(reversed(out))

track, last = bytearray(b"\x00\xff\x51\x03" + (750000).to_bytes(3, "big")), 0   # 80 bpm
for tick, status, a, b in sorted(events, key=lambda e: (e[0], e[1] != 0x80)):
    track += varlen(tick - last) + bytes([status, a, b])
    last = tick
track += b"\x00\xff\x2f\x00"
open(sys.argv[1], "wb").write(b"MThd" + struct.pack(">IHHH", 6, 0, 1, TPQ) +
                              b"MTrk" + struct.pack(">I", len(track)) + track)
