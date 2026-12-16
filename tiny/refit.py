"""Trim the full fit to a fraction of its strongest modes and refine again, into out/tiny/.

    python tiny/refit.py 0.25            -> out/tiny/encoded_keep25.pkl

Same as `analysis/refine.py --keep F`, but with its own output file, so the existing
encoded_trim.pkl is left alone. Resumes from a .partial file if interrupted.
"""
import sys, time, pickle, pathlib
ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "analysis"))
import torch
import refine as rf
from modal import load

frac = float(sys.argv[1])
target = ROOT / "out" / "tiny" / f"encoded_keep{round(frac * 100)}.pkl"
torch.cuda.set_per_process_memory_fraction(rf.GPU_CAP_BYTES / torch.cuda.get_device_properties(0).total_memory)
R = [rf.trim(r, frac) for r in pickle.load(open(ROOT / "out" / "encoded.pkl", "rb"))]
part = target.with_suffix(".partial.pkl")
done = pickle.load(open(part, "rb")) if part.exists() else []
have = {(r["layer"], r["key"]) for r in done}
t = time.time()
for r in R:
    if (r["layer"], r["key"]) in have:
        continue
    x, _ = load(r["path"])
    for attempt in range(60):
        try:
            done.append(rf.refine(r, x)); break
        except torch.cuda.OutOfMemoryError:
            print("GPU full, waiting", flush=True); torch.cuda.empty_cache(); time.sleep(30)
    else:
        raise SystemExit("GPU memory unavailable")
    if len(done) % 10 == 0:
        pickle.dump(done, open(part, "wb"))
        print(f"{len(done)}/{len(R)}  {(time.time() - t) / 60:.0f} min", flush=True)
done.sort(key=lambda r: (r["key"], r["layer"]))
pickle.dump(done, open(target, "wb"))
part.unlink(missing_ok=True)
print("finished", len(done), flush=True)
