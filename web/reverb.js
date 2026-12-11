// Room reverb for the demo page; not part of the engine. A convolver with a
// generated impulse response, in parallel with the untouched dry signal.

const PREDELAY = 0.015;     // s

// Decaying noise that gets darker with time, as in a real room. `seconds` is the
// time to fall 60 dB. Each channel has unit energy, so the loudness of the
// reverb does not depend on its length.
function impulse(context, seconds) {
  const rate = context.sampleRate, skip = Math.round(PREDELAY * rate);
  const length = skip + Math.round(seconds * rate);
  const buffer = context.createBuffer(2, length, rate);
  for (let c = 0; c < 2; c++) {
    const x = buffer.getChannelData(c);
    let low = 0, energy = 0;
    for (let n = skip; n < length; n++) {
      const t = (n - skip) / rate;
      const cutoff = 9000 * Math.pow(0.2, t / seconds);                 // 9 kHz falling to 1.8 kHz
      low += (1 - Math.exp(-2 * Math.PI * cutoff / rate)) * (2 * Math.random() - 1 - low);
      x[n] = low * Math.exp(-6.9 * t / seconds) * Math.min(1, t / 0.01);
      energy += x[n] * x[n];
    }
    const g = 1 / Math.sqrt(energy);
    for (let n = skip; n < length; n++) x[n] *= g;
  }
  return buffer;
}

// Connects source -> destination, dry, with a reverb alongside. While the amount
// is zero the reverb is disconnected: the output is exactly the source.
export function createReverb(context, source, destination) {
  let amount = 0, seconds = 2, convolver = null, wet = null;
  source.connect(destination);

  function remove() {
    if (!convolver) return;
    source.disconnect(convolver);
    wet.disconnect();
    convolver = wet = null;
  }
  function add() {
    convolver = context.createConvolver();
    convolver.normalize = false;
    convolver.buffer = impulse(context, seconds);
    wet = context.createGain();
    wet.gain.value = amount;
    source.connect(convolver).connect(wet).connect(destination);
  }

  return {
    setAmount(value) {
      amount = value;
      if (!amount) remove();
      else if (wet) wet.gain.setTargetAtTime(amount, context.currentTime, 0.02);
      else add();
    },
    setDecay(value) {
      if (value === seconds) return;
      seconds = value;
      this.flush();
    },
    flush() {                 // drop the tail that is still sounding
      if (!convolver) return;
      remove();
      add();
    },
  };
}
