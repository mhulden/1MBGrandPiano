// Runs an engine on the audio thread: the C engine as WebAssembly, or the
// JavaScript port.
import { parsePmod, buildModel, Engine } from "./pmod.js";
import { WasmEngine } from "./wasm.js";
import { Sequencer } from "./sequencer.js";

class PianoProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.engine = null;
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
      this.engine = null;     // let go of the old one before building the next
      try {
        const engine = msg.wasm
          ? new WasmEngine(msg.wasm, msg.buffer, msg.decoded, sampleRate, msg.maxVoices)
          : new Engine(buildModel(msg.buffer, msg.decoded, sampleRate), msg.maxVoices);
        for (const [name, value] of Object.entries(this.params)) engine.setParam(name, value);
        this.engine = engine;
        this.song.restore(engine);
        const model = parsePmod(msg.buffer);
        const keys = model.regions.flatMap((g) => Array.from({ length: g.hikey - g.lokey + 1 }, (_, i) => g.lokey + i));
        this.port.postMessage({ type: "loaded", keys, layers: model.nLayers, samples: model.samples.length,
          engine: msg.wasm ? "C engine (WebAssembly)" : "JavaScript port" });
      } catch (e) {
        this.port.postMessage({ type: "error", message: e.message });
      }
    } else if (msg.type === "param") {
      this.params[msg.name] = msg.value;
      this.engine?.setParam(msg.name, msg.value);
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

  // where the recording is, and what it has just played (for the keyboard shown)
  report() {
    this.port.postMessage({ type: "song", playing: this.song.playing, seconds: this.song.seconds,
      length: this.song.length, events: this.song.take(), frame: this.song.frame });
    this.sinceSong = 0;
  }

  process(_inputs, outputs) {
    const [left, right] = outputs[0];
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
