#!/usr/bin/env python3
"""Put the MAESTRO recordings where the browser player finds them.

    python3 tools/make_maestro.py maestro-v2.0.0-midi.zip    # -> web/maestro/

Writes one .mid per recording (numbered: no name from the archive is used as a
path), index.json for the player's menus and the dataset's licence.

MAESTRO (Hawthorne et al., 2019, https://magenta.tensorflow.org/datasets/maestro)
is CC BY-NC-SA 4.0: non-commercial use, with credit, shared alike.
"""
import csv, io, json, pathlib, sys, zipfile

OUT = pathlib.Path(__file__).resolve().parent.parent / "web" / "maestro"

def main(path):
    z = zipfile.ZipFile(path)
    names = z.namelist()
    table = next(n for n in names if n.endswith(".csv"))
    root = table.rsplit("/", 1)[0] + "/" if "/" in table else ""
    rows = list(csv.DictReader(io.TextIOWrapper(z.open(table), "utf-8")))
    rows.sort(key=lambda r: (r["canonical_composer"], r["canonical_title"], r["year"], r["midi_filename"]))
    OUT.mkdir(parents=True, exist_ok=True)
    index = []
    for i, r in enumerate(rows):
        data = z.read(root + r["midi_filename"])
        if data[:4] != b"MThd":
            sys.exit(f"{r['midi_filename']} is not a MIDI file")
        (OUT / f"{i:04d}.mid").write_bytes(data)
        index.append([r["canonical_composer"], r["canonical_title"], int(r["year"]),
                      round(float(r["duration"])), f"{i:04d}.mid"])
    (OUT / "index.json").write_text(json.dumps(index, ensure_ascii=False, separators=(",", ":")), "utf-8")
    licence = root + "LICENSE"
    if licence in names:
        (OUT / "LICENSE").write_bytes(z.read(licence))
    print(f"{len(index)} recordings -> {OUT}")

if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    main(sys.argv[1])
