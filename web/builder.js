// Builds a piano in a worker of its own. It takes seconds, and the audio thread
// must never stop for that long: iPadOS answers a stall by delaying all sound
// from then on. The finished engine is handed to the page, and on to the worklet.
import { parsePmod, buildModel } from "./pmod.js";
import { WasmEngine } from "./wasm.js";

self.onmessage = ({ data: { buffer, decoded, wasm, rate, maxVoices } }) => {
  try {
    const m = parsePmod(buffer);
    const info = {
      keys: m.regions.flatMap((g) => Array.from({ length: g.hikey - g.lokey + 1 }, (_, i) => g.lokey + i)),
      layers: m.nLayers, samples: m.samples.length,
    };
    if (wasm) {
      const state = new WasmEngine(wasm, buffer, decoded, rate, maxVoices).snapshot();
      self.postMessage({ ...info, state }, [state.memory]);
    } else {
      self.postMessage({ ...info, model: buildModel(buffer, decoded, rate) });
    }
  } catch (e) {
    self.postMessage({ error: e.message });
  }
};
