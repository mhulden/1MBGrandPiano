// The page: loads a model, forwards MIDI / mouse / computer keys to the engine.
import { parsePmod, DEFAULTS } from "./pmod.js";
import { decodeAttacks } from "./decode.js";
import { createReverb } from "./reverb.js";
import { parseMidi, startsAfterPauses } from "./midifile.js";
import { createScore, scoredRecordings } from "./score.js";

const $ = (id) => document.getElementById(id);
const say = (text, isError = false) => {
  $("message").textContent = text;
  $("message").classList.toggle("error", isError);
};

let context = null, node = null, loading = false;
let loaded = null;      // the model in use, kept for switching engines
let reverb = null, meter = null, meterData = null;

// ---- engine ---------------------------------------------------------------
const post = (msg, transfer) => node && node.port.postMessage(msg, transfer);

async function startAudio() {
  if (context) return;
  context = new AudioContext({ latencyHint: "interactive" });
  // iPadOS can suspend or interrupt the audio; show it, and take any touch to resume
  const showState = () => { if ($("state")) $("state").textContent = context.state; };
  context.onstatechange = showState;
  showState();
  window.addEventListener("pointerdown", () => { if (context.state !== "running") context.resume(); });
  await context.audioWorklet.addModule("worklet.js");
  node = new AudioWorkletNode(context, "pmod-piano", { numberOfInputs: 0, outputChannelCount: [2] });
  node.port.postMessage({ type: "speed", value: Number($("speed").value) / 100 });
  // the engine and the reverb meet in `output`, where the peak is measured
  const output = context.createGain();
  output.connect(context.destination);
  meter = context.createAnalyser();
  meter.fftSize = 32768;          // longer than the time between two reports
  meterData = new Float32Array(meter.fftSize);
  output.connect(meter);
  reverb = createReverb(context, node, output);
  setReverb();
  node.port.onmessage = ({ data }) => {
    if (data.type === "song") {
      songReport(data);
    } else if (data.type === "loaded") {
      loading = false;
      markRange(data.keys);
      say(`Ready, ${data.engine}: ${data.samples} samples, ${data.layers} velocity layers, ${context.sampleRate} Hz.`);
    } else if (data.type === "error") {
      loading = false;
      say(data.message, true);
    } else if (data.type === "status") {
      $("voices").textContent = data.voices;
      const apart = Math.abs(gap) > 0.05 ? ` (clocks ${Math.round(1000 * gap)} ms apart)` : "";
      if ($("delay")) $("delay").textContent = `${Math.round(1000 * latency())} ms${apart}`;
      $("load").textContent = `${Math.round(100 * data.load)} %`;
      meter.getFloatTimeDomainData(meterData);
      const peak = meterData.reduce((m, x) => Math.max(m, Math.abs(x)), 0);
      $("peak").textContent = peak < 1e-5 ? "–" : `${(20 * Math.log10(peak)).toFixed(0)} dB`;
      $("peak").classList.toggle("error", peak > 1);
    }
  };
  sendParams();
}

// hand the model to the worklet, to be played by the chosen engine
async function build() {
  let wasm = null;
  if ($("engine").value === "wasm") {
    const response = await fetch("pianomodel.wasm");
    if (!response.ok) throw new Error("no pianomodel.wasm: run `make web`, or choose the JavaScript port");
    wasm = await response.arrayBuffer();
  }
  say("Building the model…");
  const request = { ...loaded, wasm, rate: context.sampleRate, maxVoices: 64 };
  const built = await inWorker(request);
  post({ type: "load", ...built, wasm, maxVoices: request.maxVoices }, built.state ? [built.state.memory] : []);
}

// off the audio thread, which must not stall (builder.js)
function inWorker(request) {
  const worker = new Worker("builder.js", { type: "module" });
  return new Promise((resolve, reject) => {
    worker.onmessage = ({ data }) => (data.error ? reject(new Error(data.error)) : resolve(data));
    worker.onerror = (e) => reject(new Error(e.message || "the model builder did not start"));
    worker.postMessage(request);
  }).finally(() => worker.terminate());
}

async function load(getBuffer, name) {
  if (loading) return;
  loading = true;
  try {
    await startAudio();
    await context.resume();
    say(`Reading ${name}…`);
    const buffer = await getBuffer();
    const model = parsePmod(buffer);
    const decoded = await decodeAttacks(model, (n, total) => say(`Decoding attacks ${n} / ${total}…`));
    loaded = { buffer, decoded };
    await build();
  } catch (e) {
    loading = false;
    say(e.message, true);
  }
}

$("engine").onchange = async () => {
  $("engine").blur();           // or the computer keys would drive the menu
  if (!loaded || loading) return;
  loading = true;
  panic();
  try {
    await build();
  } catch (e) {
    loading = false;
    say(e.message, true);
  }
};

// the models that may lie next to this page
const MODELS = [
  { file: "splendid.pmod", name: "Splendid Grand" },
  { file: "salamander.pmod", name: "Salamander",
    credit: "Salamander Grand Piano samples by Alexander Holm, CC BY 3.0." },
  { file: "headroom-close.pmod", name: "Headroom Piano, close mic",
    credit: "Headroom Piano samples by Bengt Nilsson (SFZ by kinwie), CC BY 4.0." },
  { file: "headroom-mix.pmod", name: "Headroom Piano, close + Decca",
    credit: "Headroom Piano samples by Bengt Nilsson (SFZ by kinwie), CC BY 4.0." },
  { file: "d274-4006.pmod", name: "Steinway D-274, 4006 mics" },
  { file: "d274-mk4.pmod", name: "Steinway D-274, MK4 mics" },
  { file: "d274-u87.pmod", name: "Steinway D-274, U87 mics" },
];
const picked = () => MODELS[$("model").value];

async function listModels() {
  for (const [i, m] of MODELS.entries()) $("model").add(new Option(m.name, i));
  await Promise.all(MODELS.map(async (m, i) => {
    const response = await fetch(m.file, { method: "HEAD" }).catch(() => null);
    if (!response?.ok) {
      $("model").options[i].disabled = true;
      $("model").options[i].text += " (not built)";
      return;
    }
    const bytes = Number(response.headers.get("content-length"));
    if (bytes) $("model").options[i].text += `, ${(bytes / 1e6).toFixed(1)} MB`;
  }));
}
listModels();

const showCredit = (text = "") => { $("credit").textContent = text; };

function loadPicked() {
  const m = picked();
  if (loading) return;
  panic();
  showCredit(m.credit);
  load(async () => {
    const response = await fetch(m.file);
    if (!response.ok) throw new Error(`${m.file} is not next to this page: build it, or choose a file`);
    return response.arrayBuffer();
  }, m.file);
}
$("start").onclick = loadPicked;
$("model").onchange = () => {
  $("model").blur();            // or the computer keys would drive the menu
  if (context) loadPicked();    // switch straight away once the audio runs
};

$("file").onchange = () => {
  const file = $("file").files[0];
  if (!file) return;
  panic();
  showCredit();
  load(() => file.arrayBuffer(), file.name);
};

// ---- settings, folded away until asked for ----------------------------------
function showSettings(open) {
  $("settings").hidden = !open;
  $("fold").setAttribute("aria-expanded", open);
}
showSettings(localStorage.getItem("settings") === "open");
$("fold").onclick = () => {
  const open = $("settings").hidden;
  showSettings(open);
  localStorage.setItem("settings", open ? "open" : "closed");
  $("fold").blur();             // or space would press it again
};

// ---- controls -------------------------------------------------------------
const controls = ["gain", "noise", "attack", "damper", "velCurve", "resonanceLevel"];
// the resonance slider is in dB around the engine's own level; the engine takes a factor
const toParam = { resonanceLevel: (dB) => 10 ** (dB / 20) };
const initial = (name) => (name === "resonanceLevel" ? 0 : DEFAULTS[name]);

function sendParams() {
  for (const name of controls) {
    const value = Number($(name).value);
    post({ type: "param", name, value: toParam[name]?.(value) ?? value });
  }
  post({ type: "param", name: "resonance", value: $("resonance").checked ? 1 : 0 });
}
function showValues() {
  for (const name of controls) {
    const value = Number($(name).value);
    $(`${name}-value`).textContent = name === "resonanceLevel" ? `${value > 0 ? "+" : ""}${value} dB` : value.toFixed(2);
  }
}
for (const name of controls) {
  $(name).value = initial(name);
  $(name).oninput = () => { showValues(); sendParams(); };
}
showValues();
$("resonance").onchange = sendParams;
$("defaults").onclick = () => {
  for (const name of controls) $(name).value = initial(name);
  $("resonance").checked = true;
  $("reverb").value = 0;
  $("decay").value = 2;
  setReverb();
  showValues();
  sendParams();
};

// reverb belongs to the page, not to the engine
function setReverb() {
  const amount = Number($("reverb").value), seconds = Number($("decay").value);
  $("reverb-value").textContent = amount ? amount.toFixed(2) : "dry";
  $("decay-value").textContent = `${seconds.toFixed(1)} s`;
  reverb?.setDecay(seconds);
  reverb?.setAmount(amount);
}
$("reverb").oninput = setReverb;
$("decay").onchange = setReverb;      // on release: each change builds a new impulse
$("decay").oninput = () => { $("decay-value").textContent = `${Number($("decay").value).toFixed(1)} s`; };

// ---- notes ----------------------------------------------------------------
const keyElements = new Map();

function show(key, down) {
  keyElements.get(key)?.classList.toggle("down", down);
}

// the pedals as drawn: [element, fully up below, fully down from] in controller values
const PEDAL = { 64: ["pedal", 32, 73],      // where the engine's half pedal begins and ends
                66: ["sostenuto", 64, 64],
                67: ["soft", 16, 96] };
function showPedal(cc, value) {
  const [id, up, down] = PEDAL[cc] ?? [], el = id && $(id);
  if (!el) return;
  el.classList.toggle("down", value >= down);
  el.classList.toggle("half", value >= up && value < down);
}

function midi(data) {
  const [status, a, b] = data;
  const type = status >> 4;
  if (type === 9 && b > 0) { show(a, true); $("last").textContent = `key ${a}, velocity ${b}`; }
  else if (type === 8 || type === 9) show(a, false);
  else if (type === 11) showPedal(a, b);
  post({ type: "midi", data: [status, a ?? 0, b ?? 0] });
}
const noteOn = (key, velocity = Number($("velocity").value)) => midi([0x90, key, velocity]);
const noteOff = (key) => midi([0x80, key, 0]);
const pedal = (down) => midi([0xb0, 64, down ? 127 : 0]);
const sostenuto = (down) => midi([0xb0, 66, down ? 127 : 0]);
const soft = (down) => midi([0xb0, 67, down ? 127 : 0]);

function panic() {
  post({ type: "reset" });
  reverb?.flush();
  waiting = [];
  clearKeys();
}
function clearKeys() {
  for (const el of keyElements.values()) el.classList.remove("down");
  for (const cc in PEDAL) showPedal(cc, 0);
}
function silence() {                        // the button and Esc also stop a recording
  transport("pause");
  panic();
}
$("panic").onclick = silence;
$("velocity").oninput = () => { $("velocity-value").textContent = $("velocity").value; };

// on-screen keyboard, 88 keys
const isBlack = (key) => [1, 3, 6, 8, 10].includes(key % 12);
let whites = 0;
for (let key = 21; key <= 108; key++) if (!isBlack(key)) whites++;
for (let key = 21, i = 0; key <= 108; key++) {
  const el = document.createElement("div");
  el.className = isBlack(key) ? "black" : "white";
  el.style.left = `${(100 / whites) * (isBlack(key) ? i - 0.3 : i)}%`;
  el.style.width = `${(100 / whites) * (isBlack(key) ? 0.6 : 1)}%`;
  if (!isBlack(key)) i++;
  el.title = `key ${key}`;
  el.dataset.key = key;
  $("keyboard").append(el);
  keyElements.set(key, el);
}
function markRange(keys) {
  const playable = new Set(keys);
  for (const [key, el] of keyElements) el.classList.toggle("missing", !playable.has(key));
}

let mouseKey = null;
function mouseTo(key) {
  if (key === mouseKey) return;
  if (mouseKey !== null) noteOff(mouseKey);
  mouseKey = key;
  if (key !== null) noteOn(key);
}
const keyAt = (e) => {
  const key = document.elementFromPoint(e.clientX, e.clientY)?.dataset?.key;
  return key ? Number(key) : null;
};
$("keyboard").onpointerdown = (e) => { e.preventDefault(); mouseTo(keyAt(e)); };
window.addEventListener("pointermove", (e) => { if (mouseKey !== null && e.buttons) mouseTo(keyAt(e) ?? mouseKey); });
window.addEventListener("pointerup", () => mouseTo(null));

// computer keyboard: two rows as piano keys, Z / X octave, V = sustain pedal, shift = sostenuto, C = soft pedal, space = play / pause
const LAYOUT = ["KeyA", "KeyW", "KeyS", "KeyE", "KeyD", "KeyF", "KeyT", "KeyG", "KeyY", "KeyH", "KeyU", "KeyJ",
  "KeyK", "KeyO", "KeyL", "KeyP", "Semicolon"];
let octave = 60;
const typed = new Map();      // physical key -> note, so an octave change cannot stick one

window.addEventListener("keydown", (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || e.target.type === "file" || e.target.type === "search" || e.target.id === "piece" || e.target.tagName === "SELECT" || e.target.tagName === "TEXTAREA" || e.target.type === "text") return;
  const i = LAYOUT.indexOf(e.code);
  if (e.code === "Space") { e.preventDefault(); if (!e.repeat) $("play").click(); }
  else if (e.code === "KeyV") { if (!e.repeat) pedal(true); }
  else if (e.code === "ShiftLeft" || e.code === "ShiftRight") { if (!e.repeat) sostenuto(true); }
  else if (e.code === "Escape") silence();
  else if (e.code === "KeyC") { if (!e.repeat) soft(true); }
  else if (e.code === "KeyZ") octave = Math.max(24, octave - 12);
  else if (e.code === "KeyX") octave = Math.min(96, octave + 12);
  else if (i >= 0 && !e.repeat) { typed.set(e.code, octave + i); noteOn(octave + i); }
});
window.addEventListener("keyup", (e) => {
  if (e.code === "Space") e.preventDefault();             // a focused button would be pressed again on release
  else if (e.code === "KeyV") pedal(false);
  else if (e.code === "ShiftLeft" || e.code === "ShiftRight") sostenuto(false);
  else if (e.code === "KeyC") soft(false);
  else if (typed.has(e.code)) { noteOff(typed.get(e.code)); typed.delete(e.code); }
});
window.addEventListener("blur", () => {         // key releases are lost with the focus
  for (const key of typed.values()) noteOff(key);
  typed.clear();
  mouseTo(null);
  pedal(false);
  sostenuto(false);
  soft(false);
});

// ---- recordings -------------------------------------------------------------
let index = [];                 // MAESTRO: [composer, title, year, seconds, file]
let playing = false, seeking = false, songLength = 0, position = 0;
let starts = [];                // where the music resumes after a pause, seconds
const LEAD_S = 0.3;             // a skip lands this much before the first note

// the last start at or before `seconds`
const startAt = (seconds) => starts.findLastIndex((t) => t - LEAD_S <= seconds + 0.01);

function showSection() {
  $("section").textContent = starts.length > 1 ? `section ${Math.max(0, startAt(position)) + 1} of ${starts.length}` : "";
}

// a tick under the seek bar at every start but the first
function showMarks(length) {
  $("marks").textContent = "";
  for (const t of starts.slice(1)) {
    const mark = document.createElement("i"), f = (t - LEAD_S) / length;
    mark.style.left = `calc(8px + (100% - 16px) * ${f.toFixed(5)})`;      // the thumb is about 16 px wide
    mark.title = clockText(t);
    $("marks").append(mark);
  }
}

function skip(to) {
  position = Math.max(0, to);
  transport("seek", position);
}

const clockText = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const transport = (action, seconds) => post({ type: "transport", action, seconds });

const score = createScore($("score"), (seconds) => { transport("pause"); skip(seconds); });
let scored = new Set();         // numbers of the recordings that have a score
let report = null, scoring = 0; // the last word from the sequencer

// where in the recording the sound being heard now is
function followScore() {
  if (!report) return;
  const behind = report.playing ? Math.max(0, report.frame - heardFrame()) / context.sampleRate : 0;
  score.update(Math.max(0, report.seconds - behind * Number($("speed").value) / 100));
  scoring = report.playing ? requestAnimationFrame(followScore) : 0;
}

let staleSaid = false;
function songReport(data) {
  // a worklet kept from before the speed slider cannot change speed: say so, once
  if (data.speed === undefined && !staleSaid) { staleSaid = true; say("The browser kept an old worklet.js or sequencer.js: reload with Ctrl+Shift+R (Cmd+Shift+R) for the speed slider to work.", true); }
  follow(data.frame);
  report = data;
  if (!scoring) followScore();
  playing = data.playing;
  if (data.length !== songLength) showMarks(data.length);
  songLength = data.length;
  position = data.seconds;
  showSection();
  $("play").textContent = playing ? "Pause" : "Play";
  for (const event of data.events) {
    if (event[0] >> 4 === 11 && event[1] === 123) {      // all let go: drop what is still waiting
      waiting = [];
      clearKeys();
    } else waiting.push(event);
  }
  if (waiting.length && !drawing) drawing = requestAnimationFrame(drawDue);
  if (!seeking) $("seek").value = songLength ? data.seconds / songLength : 0;
  $("time").textContent = `${clockText(data.seconds)} / ${clockText(songLength)}`;
}

// The audio thread is ahead of the loudspeaker by the output latency, so what a
// recording plays is drawn when it can be heard.
let waiting = [], drawing = 0;

// The audio thread's frames are placed on the page's clock by when its reports
// arrive, the quickest of the last few seconds. context.currentTime would do
// that in one step, but the frames need not agree with it in every browser.
let arrivals = [], gap = 0;     // [when, when - frame time], ms; frames - currentTime, s

function follow(frame) {
  const now = performance.now(), seconds = frame / context.sampleRate;
  arrivals = arrivals.filter(([when]) => now - when < 3000);
  arrivals.push([now, now - 1000 * seconds]);
  gap = seconds - context.currentTime;
}

// seconds from rendering to hearing, as far as the browser tells
function latency() {
  if (context.outputLatency > 0) return context.outputLatency + (context.baseLatency || 0);
  const behind = context.currentTime - (context.getOutputTimestamp?.().contextTime ?? 0);
  return behind > 0 && behind < 0.5 ? behind : context.baseLatency || 0;
}

// the output frame coming out of the loudspeaker now
function heardFrame() {
  const late = 1000 * latency() + Number($("sync").value);
  const offset = Math.min(...arrivals.map((a) => a[1]));
  return (performance.now() - late - offset) / 1000 * context.sampleRate;
}

function drawDue() {
  const heard = heardFrame();
  let n = 0;
  for (; n < waiting.length && waiting[n][3] <= heard; n++) {
    const [status, a, b] = waiting[n], type = status >> 4;
    if (type === 9 || type === 8) show(a, type === 9 && b > 0);
    else showPedal(a, b);
  }
  waiting.splice(0, n);
  drawing = waiting.length ? requestAnimationFrame(drawDue) : 0;
}

// a correction by hand, for what the browser does not report (Bluetooth, mostly)
function showSync() {
  const ms = Number($("sync").value);
  $("sync-value").textContent = `${ms > 0 ? "+" : ""}${ms} ms`;
}
$("sync").value = localStorage.getItem("sync") ?? 0;
$("sync").oninput = () => { showSync(); localStorage.setItem("sync", $("sync").value); };
showSync();

// audio must run and a piano must be loaded (or on its way) before anything plays
async function ready() {
  await startAudio();
  await context.resume();
  if (!loaded && !loading) loadPicked();
}

async function playSong(getBuffer, title, number) {
  try {
    const events = parseMidi(await getBuffer());
    await ready();
    starts = startsAfterPauses(events);
    songLength = 0;                     // draw the marks again
    // packed, so that the audio thread need not unpack thousands of arrays
    const packed = new Float64Array(4 * events.length);
    events.forEach((event, i) => packed.set(event, 4 * i));
    post({ type: "song", events: packed, play: true }, [packed.buffer]);
    $("song-title").textContent = title;
    if (scored.has(number)) score.load(number).catch((e) => say(e.message, true));
    else score.clear();
    for (const id of ["play", "stop", "seek", "previous", "next"]) $(id).disabled = false;
  } catch (e) {
    say(e.message, true);
  }
}

function playPiece(i) {
  const [composer, title, year, , file] = index[i];
  playSong(async () => {
    const response = await fetch(`maestro/${file}`);
    if (!response.ok) throw new Error(`maestro/${file} is missing: run tools/make_maestro.py again`);
    return response.arrayBuffer();
  }, `${composer}: ${title} (${year})`, Number.parseInt(file, 10));
}

function listPieces() {
  const composer = $("composer").value, words = $("search").value.toLowerCase().split(/\s+/).filter(Boolean);
  $("piece").textContent = "";
  const only = $("with-score").checked;
  for (const [i, [c, title, year, seconds, file]] of index.entries()) {
    const has = scored.has(Number.parseInt(file, 10));
    if (only && !has) continue;
    const text = `${c} ${title} ${year}`.toLowerCase();
    if ((composer && c !== composer) || !words.every((w) => text.includes(w))) continue;
    $("piece").add(new Option(`${has ? "♪ " : ""}${composer ? "" : `${c}: `}${title} (${year}, ${clockText(seconds)})`, i));
  }
}

async function listRecordings() {
  const response = await fetch("maestro/index.json").catch(() => null);
  if (!response?.ok) return;                  // not set up: MIDI files can still be opened
  index = await response.json();
  scored = await scoredRecordings();
  $("scores-hint").hidden = !scored.size;
  $("composer").add(new Option("all composers", ""));
  for (const c of new Set(index.map((r) => r[0]))) $("composer").add(new Option(c, c));
  listPieces();
  $("maestro").hidden = false;
}
listRecordings();

$("composer").onchange = () => { $("composer").blur(); listPieces(); };
$("search").oninput = listPieces;
$("with-score").onchange = () => { $("with-score").blur(); listPieces(); };
$("piece").ondblclick = () => { if ($("piece").value) playPiece(Number($("piece").value)); };
$("piece").onkeydown = (e) => { if (e.key === "Enter" && $("piece").value) playPiece(Number($("piece").value)); };
$("play-piece").onclick = () => {
  $("play-piece").blur();
  if ($("piece").options.length) playPiece(Number($("piece").value || $("piece").options[0].value));
};
$("midi-file").onchange = () => {
  const file = $("midi-file").files[0];
  if (file) playSong(() => file.arrayBuffer(), file.name);
};
$("play").onclick = async () => {
  $("play").blur();
  await ready();
  transport(playing ? "pause" : "play");
};
// slower or faster, without changing the pitch: the recording's clock runs at this fraction of real time
$("speed").oninput = () => {
  const percent = Number($("speed").value);
  $("speed-value").textContent = `${percent}%`;
  post({ type: "speed", value: percent / 100 });
};
$("speed").ondblclick = () => { $("speed").value = 100; $("speed").oninput(); };
$("stop").onclick = () => { $("stop").blur(); transport("stop"); };
$("previous").onclick = () => {
  $("previous").blur();
  // the start of this section, or of the one before when hardly into it
  const i = startAt(position - 2);
  skip(i < 0 ? 0 : starts[i] - LEAD_S);
};
$("next").onclick = () => {
  $("next").blur();
  const t = starts.find((t) => t - LEAD_S > position + 0.05);
  if (t !== undefined) skip(t - LEAD_S);
};
$("seek").oninput = () => {
  seeking = true;
  $("time").textContent = `${clockText($("seek").value * songLength)} / ${clockText(songLength)}`;
};
$("seek").onchange = () => {
  seeking = false;
  transport("seek", $("seek").value * songLength);
  $("seek").blur();
};

// ---- MIDI input -------------------------------------------------------------
async function setupMidi() {
  const select = $("input");
  const unavailable = (why) => { select.innerHTML = `<option>${why}</option>`; select.disabled = true; };
  if (!navigator.requestMIDIAccess) return unavailable("no Web MIDI in this browser");
  let access;
  try {
    access = await navigator.requestMIDIAccess();
  } catch {
    return unavailable("MIDI access was refused");
  }
  const connect = () => {
    const inputs = [...access.inputs.values()];
    const chosen = select.value;
    select.innerHTML = "";
    select.add(new Option(inputs.length ? "all inputs" : "no MIDI input found", ""));
    for (const input of inputs) select.add(new Option(input.name, input.id));
    select.value = inputs.some((i) => i.id === chosen) ? chosen : "";
    select.disabled = !inputs.length;
    for (const input of inputs)
      input.onmidimessage = ({ data }) => {
        if (data[0] < 0xf0 && (!select.value || select.value === input.id)) midi(data);
      };
  };
  access.onstatechange = connect;
  select.onchange = panic;      // do not leave notes of the previous input hanging
  connect();
}
setupMidi();
// always start dry, even where the browser restores form values on reload
$("reverb").value = 0;
setReverb();
