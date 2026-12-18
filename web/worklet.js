// Runs an engine on the audio thread: the C engine as WebAssembly, or the
// JavaScript port.
import { Engine } from "./pmod.js";
import { WasmEngine } from "./wasm.js";
import { Sequencer } from "./sequencer.js";

class PianoProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.engine = null;
    this.loading = null;    // the next engine on its way in
    this.blocks = 0;
    this.busy = 0;      // ms spent rendering since the last report
    this.params = {};
    this.song = new Sequencer(sampleRate);
    this.sinceSong = 0;
    this.port.onmessage = ({ data }) => this.receive(data);
  }

  receive(msg) {
    this.song.frame = currentFrame;
    if (msg.type === "load") {
      // the piano arrives built (builder.js); what is left is moved in piece by piece
      this.engine = null;     // let go of the old one first
      this.loading = this.adopt(msg);
    } else if (msg.type === "param") {
      this.params[msg.name] = msg.value;
      this.engine?.setParam(msg.name, msg.value);
    } else if (msg.type === "speed") {
      this.song.speed = msg.value;
    } else if (msg.type === "song") {
      this.song.load(this.engine, msg.events);
      if (msg.play) this.song.play(this.engine);
      this.report();
    } else if (msg.type === "transport") {
      if (msg.action === "seek") this.song.seek(this.engine, msg.seconds);
      else this.song[msg.action](this.engine);       // play, pause or stop
      this.report();
    } else if (this.engine) {
      if (msg.type === "midi") this.engine.midi(msg.data);
      else if (msg.type === "reset") this.engine.reset();
    }
  }

  *adopt(msg) {
    try {
      const engine = msg.state
        ? yield* WasmEngine.restore(msg.wasm, msg.state)
        : new Engine(msg.model, msg.maxVoices);
      for (const [name, value] of Object.entries(this.params)) engine.setParam(name, value);
      this.engine = engine;
      this.song.restore(engine);
      this.port.postMessage({ type: "loaded", keys: msg.keys, layers: msg.layers, samples: msg.samples,
        engine: msg.state ? "C engine (WebAssembly)" : "JavaScript port" });
    } catch (e) {
      this.port.postMessage({ type: "error", message: e.message });
    }
  }

  // where the recording is, and what it has just played (for the keyboard shown)
  report() {
    this.port.postMessage({ type: "song", playing: this.song.playing, seconds: this.song.seconds,
      length: this.song.length, events: this.song.take(), frame: this.song.frame, speed: this.song.speed });
    this.sinceSong = 0;
  }

  process(_inputs, outputs) {
    const [left, right] = outputs[0];
    if (this.loading?.next().done) this.loading = null;
    if (!this.engine || !right) return true;
    const t0 = Date.now();      // coarse, but right on average
    const playing = this.song.playing;
    this.song.render(this.engine, left, right, currentFrame);
    this.busy += Date.now() - t0;

    this.sinceSong += left.length;
    // notes are reported at once, the position 20 times a second
    if (playing && (this.song.sent.length || this.sinceSong >= sampleRate / 20 || !this.song.playing)) this.report();

    if (++this.blocks * left.length >= sampleRate / 4) {
      const load = this.busy / (1000 * this.blocks * left.length / sampleRate);
      this.port.postMessage({ type: "status", voices: this.engine.activeVoices(), load });
      this.blocks = this.busy = 0;
    }
    return true;
  }
}

registerProcessor("pmod-piano", PianoProcessor);
