from common import *
r = regions()
tot = 0; rows = []
for (l, k), p in sorted(r.items(), key=lambda kv: (kv[0][1], LAYERS.index(kv[0][0]))):
    i = sf.info(p); tot += i.duration
    x, sr = load(p)
    n = len(x); m = np.abs(x).max(1)
    onset = np.argmax(m > 0.05 * m.max()) / sr
    db = lambda s: 10*np.log10(np.mean(s**2) + 1e-20)
    rows.append((l, k, i.duration, i.channels, sr, i.subtype, onset, db(x[:sr//10]), db(x[-sr//4:])))
print("files", len(r), "total seconds %.0f" % tot, "raw MB %.1f" % (tot*44100*4/1e6))
for l in LAYERS:
    print(l, "keys:", sorted(k for (a, k) in r if a == l))
print("layer key dur ch sr fmt onset_ms level_first100ms_dB level_last250ms_dB")
for row in rows:
    if row[1] in (23, 36, 48, 60, 72, 84, 96, 108) or row[1] % 12 == 0:
        print(row[0], row[1], "%.2f" % row[2], row[3], row[4], row[5], "%.1f" % (row[6]*1000), "%.1f %.1f" % row[7:])
