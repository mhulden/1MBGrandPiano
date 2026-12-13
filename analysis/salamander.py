"""Model of the Salamander Grand Piano (Yamaha C5, by Alexander Holm, CC-BY 3.0),
8 of its 16 velocity layers, using the D-274 pipeline (d274.py).

    data/Salamander/SalamanderGrandPianoV3_48khz24bit/   the unpacked 48 kHz/24 bit archive
    python analysis/salamander.py prepare   # 44.1 kHz copies and out/salamander/takes.tsv
    python analysis/salamander.py encode    # CPU fit
    python analysis/salamander.py refine    # GPU (resumable)
    python analysis/salamander.py export    # -> out/salamander/salamander.pmod
    python analysis/salamander.py check     # C engine against the Python decoder

The retuned SFZ is followed for tuning, velocity ranges, velocity curve and
release time. Each sample is prepared once: resampled to 44.1 kHz with its tuning
correction built in, and the silence before the hammer removed. Each take stands
for the middle of its SFZ velocity range.
"""
import os, re, sys, time, pickle
from fractions import Fraction
from scipy.signal import resample_poly
import d274
from d274 import *
from d274_select import spread

NAME = "salamander"
PACK = ROOT / "data" / "Salamander" / "SalamanderGrandPianoV3_48khz24bit"
PREPARED = ROOT / "data" / "Salamander" / "prepared"
KEEP = 8
PRE_ROLL = 0.003                # s kept before the onset

d274.OUT = OUT = ROOT / "out" / NAME
d274.TOP_DAMPED = 88            # the SFZ's upper group (release 5 s) has no dampers

def sfz():
    """The note regions of the retuned SFZ, group opcodes included."""
    regions, group = [], {}
    for line in (PACK / "SalamanderGrandPianoV3Retuned.sfz").read_text().splitlines():
        line = line.split("//")[0].strip()
        kv = dict(re.findall(r"(\w+)=([^\s]+)", line))
        if line.startswith("<group>"):
            group = kv
        elif line.startswith("<region>") and "trigger" not in group and "on_locc64" not in group:
            g = {**group, **kv}
            if "sample" in g and "lokey" in g:
                regions.append({"pitch_keycenter": "60", **g})      # SFZ default
    return regions

def veltrack(regions, velocity):
    """The SFZ's velocity gain."""
    t = float(regions[0].get("amp_veltrack", 100)) / 100
    return 1 - t + t * (velocity / 127) ** 2

def prepare_one(g):
    name = g["sample"].split("\\")[-1]
    x, sr = sf.read(PACK / g["sample"].replace("\\", "/"), always_2d=True)
    ratio = Fraction(SR / sr * 2 ** (-float(g.get("tune", 0)) / 1200)).limit_denominator(2000)
    x = resample_poly(x, ratio.numerator, ratio.denominator, axis=0)
    a = np.abs(x).max(1)
    x = x[max(int(np.argmax(a > 0.05 * a.max())) - int(PRE_ROLL * SR), 0):]
    sf.write(PREPARED / name, x, SR, subtype="FLOAT")
    velocity = int(round((int(g.get("lovel", 1)) + int(g.get("hivel", 127))) / 2))
    velocity = max(velocity, 20) if int(g.get("lovel", 1)) <= 1 else velocity
    return dict(key=int(g["pitch_keycenter"]), layer=int(re.search(r"v(\d+)\.", name)[1]),
                velocity=velocity, file=name, level=10 * np.log10(np.mean(x[:SR] ** 2) + 1e-20))

def prepare():
    PREPARED.mkdir(exist_ok=True)
    OUT.mkdir(parents=True, exist_ok=True)
    regions = sfz()
    with ProcessPoolExecutor(4) as ex:
        S = list(ex.map(prepare_one, regions, chunksize=4))
    lines = ["key\tletter\ttake\tvelocity\tlevel_db\tfile"]
    used = np.zeros(17, int)
    for key in sorted({s["key"] for s in S}):
        # spread the kept layers evenly over loudness as the SFZ plays it
        rows = sorted((s for s in S if s["key"] == key),
                      key=lambda s: s["level"] + 20 * np.log10(veltrack(regions, s["velocity"])))
        u = np.array([s["level"] + 20 * np.log10(veltrack(regions, s["velocity"])) for s in rows])
        for s in sorted((rows[i] for i in spread(u, KEEP)), key=lambda s: s["velocity"]):
            used[s["layer"]] += 1
            lines.append(f"{key}\tv\t{s['layer']}\t{s['velocity']}\t{s['level']:.1f}\t{s['file']}")
    (OUT / "takes.tsv").write_text("\n".join(lines) + "\n")
    print(f"{len(S)} samples prepared, {len(lines) - 1} chosen; keys that use layer 1..16:",
          " ".join(map(str, used[1:])))

def takes():
    rows = (l.split("\t") for l in (OUT / "takes.tsv").read_text().splitlines()[1:])
    return {PREPARED / c[5]: (int(c[0]), c[1], int(c[2]), int(c[3])) for c in rows}

def levels(R):
    """Per-take factor: recorded level, the SFZ's velocity gain, loudest peak at 0.9."""
    regions = sfz()
    gain = [veltrack(regions, r["velocity"]) / r["gain"] for r in R]
    top = 0.9 / max(PEAK * g for g in gain)
    return [top * g for g in gain]

d274.levels = levels

if __name__ == "__main__":
    step = sys.argv[1]
    if step == "prepare":
        prepare()
    elif step == "encode":
        t = time.time()
        T = takes()
        with ProcessPoolExecutor(int(os.environ.get("JOBS", 4))) as ex:
            R = list(ex.map(encode, [(k, letter, take, p) for p, (k, letter, take, _) in T.items()]))
        for r in R:
            r["velocity"] = T[r["path"]][3]
        pickle.dump(R, open(OUT / f"{NAME}_init.pkl", "wb"))
        print(f"{len(R)} samples in {(time.time() - t) / 60:.1f} min")
    elif step == "refine":
        refine_all(NAME)
    elif step == "export":
        release = float(sfz()[0]["ampeg_release"])
        export_model(NAME, {k: release for k in range(d274.LOWEST, d274.HIGHEST + 1)})
    elif step == "check":
        check(NAME)
