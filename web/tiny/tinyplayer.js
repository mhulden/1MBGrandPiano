// A bare demo: pick a size of the Splendid piano, load it, play it.
// A .tpm is unpacked here (tpm.js) into an ordinary .pmod, which the shared engine plays.
import { unpack } from "./tpm.js";
import { decodeAttacks } from "../decode.js";
import { parsePmod } from "../pmod.js";
import { parseMidi } from "../midifile.js";

const $ = (id) => document.getElementById(id);
let context, node, wasm, token = 0, playing = false;

const say = (text, bad = false) => { $("status").textContent = text; $("status").classList.toggle("error", bad); };
const send = (msg, transfer) => node.port.postMessage(msg, transfer);

async function startAudio() {
  if (context) return;
  context = new AudioContext({ latencyHint: "interactive" });
  window.addEventListener("pointerdown", () => { if (context.state !== "running") context.resume(); });
  await context.audioWorklet.addModule("../worklet.js");
  node = new AudioWorkletNode(context, "pmod-piano", { numberOfInputs: 0, outputChannelCount: [2] });
  node.connect(context.destination);
  node.port.onmessage = ({ data }) => {
    if (data.type === "loaded") say(`${$("level").selectedOptions[0].text}. ${loadNote} Ready.`);
    else if (data.type === "error") say(data.message, true);
    else if (data.type === "song") {
      playing = data.playing;
      $("demo").textContent = playing ? "Stop demo" : "Play demo";
    }
  };
  send({ type: "param", name: "gain", value: 0.35 });
  send({ type: "param", name: "resonance", value: 1 });
  wasm = await (await fetch("../pianomodel.wasm")).arrayBuffer();
}

let loadNote = "";

async function load() {
  const mine = ++token, url = $("level").value;
  send({ type: "transport", action: "stop" });
  try {
    say("Loading…");
    const t0 = performance.now();
    const raw = await (await fetch(url)).arrayBuffer();
    const t1 = performance.now();
    let pmod, samples;
    if (url.endsWith(".tpm")) ({ pmod, samples } = unpack(raw));
    else { pmod = raw; samples = parsePmod(raw).samples; }
    const t2 = performance.now();
    const decoded = await decodeAttacks({ samples });
    const t3 = performance.now();
    const built = await new Promise((resolve, reject) => {
      const worker = new Worker("../builder.js", { type: "module" });
      worker.onmessage = ({ data }) => (data.error ? reject(new Error(data.error)) : resolve(data));
      worker.onerror = (e) => reject(new Error(e.message));
      worker.postMessage({ buffer: pmod, decoded, wasm, rate: context.sampleRate, maxVoices: 64 });
    });
    if (mine !== token) return;
    loadNote = `Download ${Math.round(t1 - t0)} ms, unpack ${Math.round(t2 - t1)} ms, attacks ${Math.round(t3 - t2)} ms, build ${Math.round(performance.now() - t3)} ms.`;
    send({ type: "load", ...built, wasm, maxVoices: 64 }, [built.state.memory]);
    $("demo").disabled = false;
  } catch (e) {
    if (mine === token) say(e.message, true);
  }
}

$("start").onclick = async () => {
  $("start").disabled = true;
  try {
    await startAudio();
    await load();
  } catch (e) { say(e.message, true); }
};
// before Start the menu only chooses; Start loads whatever is selected then
$("level").onchange = () => { if (wasm) load(); };

$("demo").onclick = async () => {
  if (playing) return send({ type: "transport", action: "stop" });
  const events = parseMidi(await (await fetch("demo.mid")).arrayBuffer());
  const flat = new Float64Array(4 * events.length);
  events.forEach((event, i) => flat.set(event, 4 * i));
  send({ type: "song", events: flat, play: true }, [flat.buffer]);
};

// computer keys and MIDI keyboards
const KEYS = "awsedftgyhujk";
window.addEventListener("keydown", (e) => {
  const i = KEYS.indexOf(e.key.toLowerCase());
  if (!node || i < 0 || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
  send({ type: "midi", data: [0x90, 60 + i, 80] });
});
window.addEventListener("keyup", (e) => {
  const i = KEYS.indexOf(e.key.toLowerCase());
  if (!node || i < 0) return;
  send({ type: "midi", data: [0x80, 60 + i, 0] });
});
navigator.requestMIDIAccess?.().then((access) => {
  const hook = (input) => { input.onmidimessage = (m) => node && send({ type: "midi", data: Array.from(m.data) }); };
  access.inputs.forEach(hook);
  access.onstatechange = () => access.inputs.forEach(hook);
}, () => {});
