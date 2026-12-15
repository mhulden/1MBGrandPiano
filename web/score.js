// The score of the recording being played, with the sounding notes coloured.
// scores/ holds lines of music engraved beforehand (tools/make_scores.py); only
// those near the one in view are put into the page, which keeps a long score light.

export async function scoredRecordings() {
  const response = await fetch("scores/index.json").catch(() => null);
  return new Set(response?.ok ? await response.json() : []);
}

async function unpack(file) {
  const response = await fetch(`scores/${file}`);
  if (!response.ok) throw new Error(`scores/${file} is missing: run tools/make_scores.py again`);
  let bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {       // unless the server has unpacked it
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
    bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}

// the last item whose time (first field) is at or before t
function lastAt(list, t) {
  let lo = 0, hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid][0] <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

export function createScore(box) {
  let segments = [], scores = new Map(), token = 0;
  let segment = null, lines = [], line = -1, lit = new Set(), time = 0;

  // lines are filled when they come near the view and emptied again when far away
  const near = new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) {
      if (isIntersecting === !!target.firstChild) continue;
      target.innerHTML = isIntersecting ? target.svg : "";
    }
    colour();
  }, { root: box, rootMargin: "150% 0px" });

  function show(next) {
    near.disconnect();
    box.textContent = "";
    segment = next;
    lines = [];
    line = -1;
    lit = new Set();
    if (!segment) return;
    for (const svg of scores.get(segment.score)) {
      const el = document.createElement("div");
      el.svg = svg;
      // its height before it is filled, from the drawing's own proportions
      const [, width, height] = svg.match(/viewBox="0 0 ([\d.]+) ([\d.]+)"/);
      el.style.aspectRatio = `${width} / ${height}`;
      box.append(el);
      lines.push(el);
    }
    box.scrollTop = 0;
    for (const el of lines) near.observe(el);
    // longest note, to know how far back a sounding one can have begun
    segment.longest ??= segment.notes.reduce((m, n) => Math.max(m, n[1] - n[0]), 0);
  }

  function sounding() {
    const found = new Set();
    if (!segment) return found;
    const notes = segment.notes;
    for (let i = lastAt(notes, time); i >= 0 && notes[i][0] > time - segment.longest - 0.01; i--)
      if (notes[i][1] > time) found.add(`${notes[i][3]} ${notes[i][2]}`);      // "line id"
    return found;
  }

  function mark(name, on) {
    const [i, id] = name.split(" ");
    lines[i]?.querySelector(`[id="${id}"]`)?.classList.toggle("sounding", on);
  }
  function colour() { for (const name of lit) mark(name, true); }

  function update(seconds) {
    time = seconds;
    // a score appears a little before its first note
    const next = segments.find((s) => time >= s.from - 30 && time < s.to) ?? null;
    if (segments.length) box.classList.toggle("between", !next);
    if (next !== segment) show(next);
    if (!segment) return;
    const now = sounding();
    for (const name of lit) if (!now.has(name)) mark(name, false);
    for (const name of now) if (!lit.has(name)) mark(name, true);
    lit = now;
    const i = lastAt(segment.turns, time), at = segment.turns[Math.max(0, i)][1];
    if (at !== line) {            // the line being played goes to the top, the next one below it
      const smooth = line >= 0 && Math.abs(at - line) === 1;
      line = at;
      box.scrollTo({ top: lines[at].offsetTop - 4, behavior: smooth ? "smooth" : "auto" });
    }
  }

  function clear() {
    token++;
    segments = [];
    scores = new Map();
    show(null);
    box.classList.remove("between");
    box.hidden = true;
  }

  async function load(number) {
    clear();
    const mine = token;
    const found = await unpack(`${String(number).padStart(4, "0")}.json.gz`);
    const names = [...new Set(found.map((s) => s.score))];
    const drawn = await Promise.all(names.map((name) => unpack(`${name}.json.gz`)));
    if (mine !== token) return;               // another piece was chosen meanwhile
    segments = found;
    scores = new Map(names.map((name, i) => [name, drawn[i]]));
    box.hidden = false;
    update(time);
  }

  return { load, clear, update };
}
