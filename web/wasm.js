// The C engine compiled to WebAssembly (`make web`), behind the same interface as
// the Engine class of pmod.js. No browser APIs: runs in an AudioWorklet and in node.

// the order of pm_param in pianomodel.h
const PARAMS = ["gain", "noise", "attack", "damper", "velCurve", "resonance", "resonanceLevel"];

const PAGE = 65536;            // of WebAssembly memory
const CHUNK = 256 * 1024;      // copied per step of `restore`, well under a millisecond

// a fresh instance of the engine; `decodedAttack` hands it samples while a model loads
function instantiate(wasm, decodedAttack) {
  const module = new WebAssembly.Module(wasm);
  const imports = { env: { decoded_attack: decodedAttack }, wasi_snapshot_preview1: {} };
  // the C library drags in a few file functions that are never reached
  for (const i of WebAssembly.Module.imports(module))
    if (i.module === "wasi_snapshot_preview1") imports[i.module][i.name] = () => 8;
  const c = new WebAssembly.Instance(module, imports).exports;
  c._initialize?.();
  return c;
}

export class WasmEngine {
  // `wasm`: bytes of pianomodel.wasm; `buffer`: the .pmod file;
  // `decoded[i]`: Opus output of sample i (interleaved stereo, 48 kHz)
  constructor(wasm, buffer, decoded, rate, maxVoices = 64) {
    let next = 0;
    this.c = instantiate(wasm, (ptr, frames) => {
      const pcm = decoded[next++];
      if (!pcm) return -1;
      const n = Math.min(frames, pcm.length / 2);
      new Float32Array(this.c.memory.buffer, ptr, 2 * n).set(pcm.subarray(0, 2 * n));
      return n;
    });

    const data = this.alloc(buffer.byteLength), err = this.alloc(200);
    new Uint8Array(this.c.memory.buffer).set(new Uint8Array(buffer), data);
    const model = this.c.pm_model_load(data, buffer.byteLength, rate, err, 200);
    if (!model) {
      const bytes = new Uint8Array(this.c.memory.buffer, err, 200);
      throw new Error(String.fromCharCode(...bytes.subarray(0, bytes.indexOf(0))));  // no TextDecoder in a worklet
    }
    this.c.free(data);
    this.c.free(err);
    this.engine = this.c.pm_engine_create(model, maxVoices);
    if (!this.engine) throw new Error("out of memory");
    this.size = 4096;
    this.left = this.alloc(4 * this.size);
    this.right = this.alloc(4 * this.size);
  }

  // all there is to an engine is its memory and where things are in it, so one
  // built on another thread can be moved here
  snapshot() {
    const { engine, left, right, size } = this;
    return { memory: this.c.memory.buffer.slice(0), engine, left, right, size };
  }

  // a generator, so that the caller can spread the copying over many calls
  static *restore(wasm, { memory, ...fields }) {
    const e = Object.create(WasmEngine.prototype);
    e.c = instantiate(wasm, () => -1);
    yield;
    const more = memory.byteLength - e.c.memory.buffer.byteLength;
    if (more > 0) e.c.memory.grow(more / PAGE);
    const from = new Uint8Array(memory), to = new Uint8Array(e.c.memory.buffer);
    for (let at = 0; at < from.length; at += CHUNK) {
      yield;
      to.set(from.subarray(at, at + CHUNK), at);
    }
    return Object.assign(e, fields);
  }

  alloc(bytes) {
    const p = this.c.malloc(bytes);
    if (!p) throw new Error("out of memory");
    return p;
  }

  setParam(name, value) {
    const id = PARAMS.indexOf(name);
    if (id >= 0) this.c.pm_engine_set_param(this.engine, id, value);
  }

  noteOn(key, velocity) { this.c.pm_engine_note_on(this.engine, key, velocity); }
  noteOff(key) { this.c.pm_engine_note_off(this.engine, key); }
  sustain(amount) { this.c.pm_engine_sustain(this.engine, amount); }
  soft(amount) { this.c.pm_engine_soft(this.engine, amount); }
  sostenuto(down) { this.c.pm_engine_sostenuto(this.engine, down ? 1 : 0); }
  allNotesOff() { this.c.pm_engine_all_notes_off(this.engine); }
  reset() { this.c.pm_engine_reset(this.engine); }
  activeVoices() { return this.c.pm_engine_active_voices(this.engine); }
  isSilent() { return !!this.c.pm_engine_is_silent(this.engine); }

  render(left, right) {
    for (let done = 0; done < left.length; ) {
      const n = Math.min(left.length - done, this.size);
      this.c.pm_engine_render(this.engine, this.left, this.right, n);
      if (this.viewL?.buffer !== this.c.memory.buffer || this.viewL.length !== n) {
        this.viewL = new Float32Array(this.c.memory.buffer, this.left, n);
        this.viewR = new Float32Array(this.c.memory.buffer, this.right, n);
      }
      left.set(this.viewL, done);
      right.set(this.viewR, done);
      done += n;
    }
  }

  // a raw MIDI message: notes, sustain pedal, all notes / all sound off
  midi([status, a, b]) {
    const type = status >> 4;
    if (type === 9) this.noteOn(a, b);
    else if (type === 8) this.noteOff(a);
    else if (type === 11) {
      if (a === 64) this.sustain(b / 127);
      else if (a === 66) this.sostenuto(b >= 64);
      else if (a === 67) this.soft(b / 127);
      else if (a === 123) this.allNotesOff();
      else if (a === 120) this.reset();
    }
  }
}
