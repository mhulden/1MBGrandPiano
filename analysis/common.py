"""Shared loading: parse the SFZ into {(layer, midi_key): flac path}."""
import re, pathlib
import numpy as np, soundfile as sf

ROOT = pathlib.Path(__file__).resolve().parents[1]
INST = ROOT / "data" / "SplendidGrandPiano"
LAYERS = ["PP", "MP", "MF", "FF"]

def regions():
    files = {p.name.lower(): p for p in (INST / "Samples").glob("*.flac")}
    out = {}
    lines = [l for f in LAYERS for l in (INST / "Data" / f"{f}.txt").read_text().splitlines()]
    for line in lines:
        m = re.search(r"pitch_keycenter=(\d+).*sample=(.+?)\.\$EXT", line)
        if not m:
            continue
        key, name = int(m[1]), m[2].strip()
        layer = name.split()[0].upper()
        p = files.get(name.lower() + ".flac")
        if layer in LAYERS and p:
            out.setdefault((layer, key), p)
    return out

def load(path):
    x, sr = sf.read(path, dtype="float64", always_2d=True)
    return x, sr
