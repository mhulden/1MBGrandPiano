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

const AHEAD = 0.03;       // seconds: a note counts as sounding this much before its onset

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

export function createScore(box, onSeek = () => {}) {
  let segments = [], scores = new Map(), token = 0;
  let segment = null, lines = [], line = -1, lit = new Set(), time = 0;
  let last = -2, measure = null;       // the note begun last, and the measure it is in: [line, id]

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
    last = -2; measure = null;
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
    for (let i = lastAt(notes, time + AHEAD); i >= 0 && notes[i][0] > time - segment.longest - 0.01; i--)
      if (notes[i][1] > time) found.add(`${notes[i][3]} ${notes[i][2]}`);      // "line id"
    return found;
  }

  function mark(name, on) {
    const [i, id] = name.split(" ");
    lines[i]?.querySelector(`[id="${id}"]`)?.classList.toggle("sounding", on);
  }
  // the measure being played gets a tinted band behind it
  function band(on) {
    if (!measure) return;
    const [i, id] = measure, el = lines[i]?.querySelector(`[id="${id}"]`);
    if (!el) return;
    el.querySelector(":scope > .measure-now")?.remove();
    if (!on) return;
    // the extent of the staff lines: the measure's own bounding box also takes in slurs, hairpins and
    // the like, which run on into the next measures
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, space = 0;
    try {
      for (const path of el.querySelectorAll(":scope > .staff > path")) {
        const b = path.getBBox();
        x0 = Math.min(x0, b.x); x1 = Math.max(x1, b.x + b.width); y0 = Math.min(y0, b.y); y1 = Math.max(y1, b.y + b.height);
      }
      const first = el.querySelectorAll(":scope > .staff")[0]?.querySelectorAll(":scope > path");
      if (first?.length >= 5) space = (first[4].getBBox().y - first[0].getBBox().y) / 4;
    } catch { return; }
    if (!(x1 > x0)) return;
    const pad = 3 * space, rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
    rect.setAttribute("class", "measure-now");
    for (const [k, v] of Object.entries({ x: x0, y: y0 - pad, width: x1 - x0, height: y1 - y0 + 2 * pad })) rect.setAttribute(k, v);
    el.prepend(rect);
  }
  function colour() {
    for (const name of lit) mark(name, true);
    if (segment && last >= 0 && !measure) follow(segment.notes[last]);      // its line was not drawn yet
    band(true);
  }

  function follow(note) {
    const next = note && lines[note[3]]?.querySelector(`[id="${note[2]}"]`)?.closest(".measure")?.id;
    if (!next) return;
    if (measure && measure[0] === note[3] && measure[1] === next) return;
    band(false);
    measure = [note[3], next];
    band(true);
  }

  // the times a note of the score is played at (a repeat plays it more than once)
  function playedAt(line, id) {
    segment.times ??= new Map();
    if (!segment.times.size) for (const n of segment.notes) {
      const key = `${n[3]} ${n[2]}`;
      if (!segment.times.has(key)) segment.times.set(key, []);
      segment.times.get(key).push(n[0]);
    }
    return segment.times.get(`${line} ${id}`) ?? [];
  }
  const nearest = (list) => list.reduce((a, t) => (Math.abs(t - time) < Math.abs(a - time) ? t : a), list[0]);

  // a click on a note goes to that note, one inside a measure to the start of the measure
  box.addEventListener("click", (event) => {
    if (!segment) return;
    let el = event.target;
    while (el && el.parentNode !== box) el = el.parentNode;
    const i = lines.indexOf(el);
    if (i < 0) return;
    let found = event.target.closest?.(".note");
    if (found) {
      const at = playedAt(i, found.id);
      if (at.length) return onSeek(nearest(at) - 0.005);
    }
    const measures = [...el.querySelectorAll(".measure")];
    found = measures.find((m) => { const r = m.getBoundingClientRect(); return event.clientX >= r.left && event.clientX <= r.right; });
    if (!found) return;
    const at = [...found.querySelectorAll(".note")].map((n) => playedAt(i, n.id)).filter((a) => a.length).map(nearest);
    if (at.length) onSeek(Math.min(...at) - 0.005);
  });

  function update(seconds) {
    time = seconds;
    // a score appears a little before its first note
    const next = segments.find((s) => time >= s.from - 30 && time < s.to) ?? null;
    if (segments.length) box.classList.toggle("between", !next);
    if (next !== segment) show(next);
    if (!segment) return;
    const k = lastAt(segment.notes, time + AHEAD);
    if (k !== last) { last = k; follow(k >= 0 ? segment.notes[k] : null); }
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
