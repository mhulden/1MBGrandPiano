import sys
import matplotlib; matplotlib.use("Agg")
import matplotlib.pyplot as plt
from common import *
SRC = sys.argv[1] if len(sys.argv) > 1 else "encoded"
fig, ax = plt.subplots(3, 3, figsize=(15, 10), constrained_layout=True)
for row, tag in zip(ax, ["MF_35", "MF_60", "MF_83"]):
    for a, kind in zip(row, ["original", "model", "modes_only"]):
        x, sr = load(ROOT / "out" / "listen" / SRC / f"{tag}_{kind}.wav")
        a.specgram(x.mean(1) + 1e-9, NFFT=2048, Fs=sr, noverlap=1536, vmin=-130, vmax=-30)
        a.set(title=f"{tag} {kind}", ylim=(0, 8000), xlim=(0, 4))
fig.savefig(ROOT / "out" / f"spectrograms_{SRC}.png", dpi=100)
