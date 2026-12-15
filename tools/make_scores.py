#!/usr/bin/env python3
"""Engrave the scores of the recordings for the browser player.

    git clone --depth 1 https://github.com/CPJKU/asap-dataset data/nasap
    pip install verovio
    git clone --depth 1 https://github.com/pl-wnifc/humdrum-chopin-first-editions data/chopin-first-editions
    python3 -I tools/make_scores.py data/nasap maestro-v2.0.0-midi.zip data/chopin-first-editions   # -> web/scores/

For every MAESTRO recording that (n)ASAP has a score for, writes NNNN.json.gz
(when each note is struck and released, and where it is printed) and, once for
each score, sNNN.json.gz (one SVG per line of music). The player then needs no
engraver: it only shows these.

(n)ASAP (Peter et al., 2023; scores from ASAP, Foscarin et al., 2020) is
CC BY-NC-SA 4.0: non-commercial use, with credit, shared alike.

The third directory is optional and adds scores for Chopin recordings that
(n)ASAP has none for, the preludes among them (tools/chopin.py): the first
editions as typed in at the Fryderyk Chopin Institute (https://chopinscores.org),
CC BY 4.0.
"""
import collections, csv, io, json, pathlib, re, sys, zipfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path += [str(ROOT / "analysis"), str(ROOT / "tools")]
from chopin import chopin         # noqa: E402
from engraving import OUT, engrave, tidy, timeline, where_printed, write    # noqa: E402
from uc_midi import notes           # noqa: E402

def numbering(maestro_zip):
    """MAESTRO midi path -> the number tools/make_maestro.py gave the recording."""
    z = zipfile.ZipFile(maestro_zip)
    table = next(n for n in z.namelist() if n.endswith(".csv"))
    rows = list(csv.DictReader(io.TextIOWrapper(z.open(table), "utf-8")))
    rows.sort(key=lambda r: (r["canonical_composer"], r["canonical_title"], r["year"], r["midi_filename"]))
    return {r["midi_filename"]: i for i, r in enumerate(rows)}

def shift(performed, full):
    """Seconds from the start of the (n)ASAP excerpt to its place in the recording."""
    at = collections.defaultdict(list)
    for n in full:
        at[n["key"]].append(n["t"])
    votes = collections.Counter(round((t - n["t"]) * 100) for n in performed[:40] for t in at[n["key"]])
    return votes.most_common(1)[0][0] / 100

def segment(folder, stem, full, printed):
    table = folder / f"{stem}_note_alignments" / "note_alignment.tsv"
    if not table.exists():
        return None
    rows = list(csv.DictReader(open(table, encoding="utf-8"), delimiter="\t"))
    offset = shift(notes((folder / f"{stem}.mid").read_bytes())[0], full)
    at = collections.defaultdict(list)
    for n in full:
        at[n["key"]].append(n)
    out, played = [], 0
    for r in rows:
        if not r["midi_id"] or not r["onset"]:
            continue                                        # in the score, not played
        played += 1
        name = re.sub(r"-\d+$", "", r["xml_id"])            # the suffix counts repeats
        if name not in printed:
            continue                                        # played, not in the score
        t = float(r["onset"]) + offset
        n = min(at[int(r["pitch"])], key=lambda n: abs(n["t"] - t), default=None)
        if n is None or abs(n["t"] - t) > 0.05:
            continue
        off = n["off"] if n["off"] is not None else n["t"] + 0.2
        out.append((n["t"], max(off, n["t"] + 0.15), name, printed[name]))
    if played == 0 or len(out) < 0.5 * played:
        return None
    return timeline(out)

def main(nasap, maestro_zip, first_editions=None):
    nasap = pathlib.Path(nasap)
    number = numbering(maestro_zip)
    recordings = collections.defaultdict(list)          # number -> [(score, folder, stem)]
    for m in csv.DictReader(open(nasap / "metadata.csv", encoding="utf-8")):
        i = number.get(m["maestro_midi_performance"].replace("{maestro}/", ""))
        if i is not None:
            perf = pathlib.Path(m["midi_performance"])
            recordings[i].append((m["xml_score"], nasap / perf.parent, perf.stem))
    OUT.mkdir(parents=True, exist_ok=True)
    for old in OUT.glob("*.json.gz"):                   # what an earlier run wrote
        old.unlink()
    scores = {}                                          # xml path -> (name, note -> line)
    for k, xml in enumerate(sorted({x for parts in recordings.values() for x, _, _ in parts})):
        _, systems = engrave(tidy(nasap / xml))
        if systems is None:
            print("cannot engrave", xml)
            continue
        scores[xml] = (f"s{k:03d}", where_printed(systems))
        write(f"s{k:03d}.json.gz", systems)
    listed = []
    for i, parts in sorted(recordings.items()):
        full = notes((ROOT / "web" / "maestro" / f"{i:04d}.mid").read_bytes())[0]
        segments = []
        for xml, folder, stem in parts:
            if xml not in scores:
                continue
            s = segment(folder, stem, full, scores[xml][1])
            if s:
                segments.append({"score": scores[xml][0], **s})
            else:
                print("no usable alignment, left out:", folder / stem)
        if segments:
            write(f"{i:04d}.json.gz", sorted(segments, key=lambda s: s["from"]))
            listed.append(i)
    if first_editions:                                  # Chopin beyond (n)ASAP's matches
        index = json.loads((ROOT / "web" / "maestro" / "index.json").read_text("utf-8"))
        found, engraved = chopin(pathlib.Path(first_editions).resolve(), nasap, index, set(listed))
        for i, parts in found.items():
            write(f"{i:04d}.json.gz", parts)
        for name, systems in engraved.items():
            write(f"{name}.json.gz", systems)
        listed = sorted(listed + list(found))
    (OUT / "index.json").write_text(json.dumps(listed, separators=(",", ":")))
    (OUT / "LICENSE").write_bytes((nasap / "LICENSE.md").read_bytes())
    print(f"{len(listed)} recordings, {len(scores)} scores -> {OUT}")

if __name__ == "__main__":
    if len(sys.argv) not in (3, 4):
        sys.exit(__doc__)
    main(*sys.argv[1:])
