// Runs an engine on the audio thread: the C engine as WebAssembly, or the
// JavaScript port.
import { parsePmod, buildModel, Engine } from "./pmod.js";
import { WasmEngine } from "./wasm.js";

class PianoProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.engine = null;
    this.blocks = 0;
    this.busy = 0;      // ms spent rendering since the last report
    this.params = {};
    this.port.onmessage = ({ data }) => this.receive(data);
  }

  receive(msg) {
    if (msg.type === "load") {
      this.engine = null;     // let go of the old one before building the next
      try {
        const engine = msg.wasm
          ? new WasmEngine(msg.wasm, msg.buffer, msg.decoded, sampleRate, msg.maxVoices)
          : new Engine(buildModel(msg.buffer, msg.decoded, sampleRate), msg.maxVoices);
        for (const [name, value] of Object.entries(this.params)) engine.setParam(name, value);
        this.engine = engine;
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
    } else if (this.engine) {
      if (msg.type === "midi") this.engine.midi(msg.data);
      else if (msg.type === "reset") this.engine.reset();
    }
  }

  process(_inputs, outputs) {
    const [left, right] = outputs[0];
    if (!this.engine || !right) return true;
    const t0 = Date.now();      // coarse, but right on average
    this.engine.render(left, right);
    this.busy += Date.now() - t0;

    if (++this.blocks * left.length >= sampleRate / 4) {
      const load = this.busy / (1000 * this.blocks * left.length / sampleRate);
      this.port.postMessage({ type: "status", voices: this.engine.activeVoices(), load });
      this.blocks = this.busy = 0;
    }
    return true;
  }
}

registerProcessor("pmod-piano", PianoProcessor);
