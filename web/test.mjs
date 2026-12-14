// Checks both browser engines (the JavaScript port and the WebAssembly build)
// against the native C engine (build/pm_render), sample by sample, and measures
// their speed. Run with `make web-check`.
//
// node has no Opus decoder, so web/test_decode.py decodes the attacks first.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parsePmod, buildModel, Engine } from "./pmod.js";
import { WasmEngine } from "./wasm.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const modelPath = process.argv[2] ?? join(root, "out/splendid.pmod");   // or any model
const tmp = mkdtempSync(join(tmpdir(), "pmod-"));
const RATE = 48000;

const file = readFileSync(modelPath);
const buffer = file.buffer.slice(file.byteOffset, file.byteOffset + file.length);
execFileSync(join(root, ".venv/bin/python"), [join(root, "web/test_decode.py"), modelPath, join(tmp, "pcm")]);
const pcm = readFileSync(join(tmp, "pcm"));
let offset = 0;
const decoded = parsePmod(buffer).samples.map((s) => {
  const n = 2 * 960 * s.packets.length;
  const a = new Float32Array(pcm.buffer.slice(pcm.byteOffset + offset, pcm.byteOffset + offset + 4 * n));
  offset += 4 * n;
  return a;
});

let t0 = performance.now();
const model = buildModel(buffer, decoded, RATE);
console.log(`JavaScript model built in ${((performance.now() - t0) / 1000).toFixed(2)} s`);

const wasm = readFileSync(join(root, "web/pianomodel.wasm"));
t0 = performance.now();
new WasmEngine(wasm, buffer, decoded, RATE);
console.log(`WebAssembly model built in ${((performance.now() - t0) / 1000).toFixed(2)} s`);
const engines = {
  js: () => new Engine(model),
  wasm: () => new WasmEngine(wasm, buffer, decoded, RATE),
};

// events: [seconds, status, a, b]
function midiFile(events) {
  const varlen = (v) => {
    const out = [v & 127];
    while ((v >>= 7)) out.unshift((v & 127) | 128);
    return out;
  };
  let last = 0;
  const track = [];
  for (const [t, ...msg] of events) {
    const tick = Math.round(t * 1000);          // 500 ticks per quarter at 120 bpm
    track.push(...varlen(tick - last), ...msg);
    last = tick;
  }
  track.push(0, 0xff, 0x2f, 0);
  const n = track.length;
  return Buffer.from([77, 84, 104, 100, 0, 0, 0, 6, 0, 0, 0, 1, 1, 244,
    77, 84, 114, 107, n >> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255, ...track]);
}

function render(kind, events, frames, resonance) {
  const engine = engines[kind]();
  engine.setParam("resonance", resonance);       // as pm_render does
  engine.setParam("resonanceLevel", resonance);
  const left = new Float32Array(frames), right = new Float32Array(frames);
  let done = 0, i = 0;
  while (done < frames) {
    while (i < events.length && events[i][0] * RATE <= done + 0.5) engine.midi(events[i++].slice(1));
    let n = Math.min(256, frames - done);
    if (i < events.length) n = Math.min(n, Math.max(1, Math.round(events[i][0] * RATE - done)));
    engine.render(left.subarray(done, done + n), right.subarray(done, done + n));
    done += n;
  }
  return [left, right];
}

function compare(name, events, resonance) {
  writeFileSync(join(tmp, "a.mid"), midiFile(events));
  execFileSync(join(root, "build/pm_render"), [modelPath, join(tmp, "a.mid"), join(tmp, "a.wav"),
    "--rate", String(RATE), "--resonance", String(resonance)]);
  const wav = readFileSync(join(tmp, "a.wav"));
  const c = new Float32Array(wav.buffer.slice(wav.byteOffset + 44, wav.byteOffset + wav.length));
  const frames = c.length / 2;
  const results = Object.keys(engines).map((kind) => {
    const [left, right] = render(kind, events, frames, resonance);
    let signal = 0, error = 0;
    for (let n = 0; n < frames; n++) {
      signal += c[2 * n] ** 2 + c[2 * n + 1] ** 2;
      error += (c[2 * n] - left[n]) ** 2 + (c[2 * n + 1] - right[n]) ** 2;
    }
    return [kind, 10 * Math.log10(signal / (error + 1e-30))];
  });
  const ok = results.every(([, snr]) => snr > 50);
  console.log(`${ok ? "ok  " : "FAIL"} ${name.padEnd(34)} ${(frames / RATE).toFixed(1)} s, vs native: `
    + results.map(([kind, snr]) => `${kind} ${snr.toFixed(1)} dB`).join(", "));
  if (!ok) process.exitCode = 1;
}

const note = (t, key, vel, len) => [[t, 0x90, key, vel], [t + len, 0x80, key, 0]];
const song = (...notes) => notes.flat().sort((a, b) => a[0] - b[0]);

compare("single note", song(note(0, 60, 92, 2)), 0);
compare("soft (low-pass) and loud", song(note(0, 48, 35, 1), note(1.5, 72, 127, 1)), 0);
compare("between layers, transposed", song(note(0, 61, 80, 1), note(0.5, 37, 103, 1.5), note(1, 99, 66, 1)), 0);
compare("pedal, re-strike, resonance", song([[0, 0xb0, 64, 127], [2.5, 0xb0, 64, 60], [3, 0xb0, 64, 0]],
  note(0.1, 48, 100, 0.3), note(0.4, 60, 90, 0.3), note(0.8, 60, 110, 0.2), note(1.2, 67, 70, 0.2)), 1);
compare("held silently, then struck", song(note(0, 48, 1, 3), note(0.5, 60, 110, 0.4)), 1);
compare("soft pedal, half and full", song([[0.3, 0xb0, 67, 127], [2, 0xb0, 67, 60], [4, 0xb0, 67, 0]],
  note(0.5, 40, 90, 1), note(0.6, 64, 45, 1), note(1, 72, 100, 1), note(2.2, 60, 70, 1), note(3, 33, 20, 1), note(4.2, 64, 90, 1)), 1);
compare("sostenuto, then pedal", song([[0.5, 0xb0, 66, 127], [0.7, 0xb0, 66, 100], [3, 0xb0, 64, 127], [3.5, 0xb0, 66, 0], [4, 0xb0, 64, 0]],
  note(0.1, 48, 100, 1), note(1.5, 60, 110, 0.3), note(2.2, 48, 90, 0.3)), 1);
compare("voice stealing (80 keys)", song(...Array.from({ length: 80 }, (_, i) => note(i * 0.02, 25 + i, 90, 1))), 1);

for (const voices of [8, 16, 32, 64]) {
  const load = Object.keys(engines).map((kind) => {
    const engine = engines[kind]();
    engine.sustain(1);
    for (let i = 0; i < voices; i++) engine.noteOn(33 + ((i * 7) % 63), 100);
    const left = new Float32Array(128), right = new Float32Array(128);
    const blocks = Math.floor((2 * RATE) / 128);
    t0 = performance.now();
    for (let b = 0; b < blocks; b++) engine.render(left, right);
    const used = (performance.now() - t0) / 1000;
    return `${kind} ${((100 * used) / ((blocks * 128) / RATE)).toFixed(0)} %`;
  });
  console.log(`     ${String(voices).padStart(2)} voices, share of one core: ${load.join(", ")}`);
}
rmSync(tmp, { recursive: true });
