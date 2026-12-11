// Decodes the stored Opus attacks with the browser's own decoder (WebCodecs).
// An AudioWorklet cannot do this, so it happens on the main thread.

async function decodeSample(sample) {
  const out = new Float32Array(2 * 960 * sample.packets.length);
  let got = 0, failure = null;
  const decoder = new AudioDecoder({
    output(data) {
      const plane = new Float32Array(data.numberOfFrames);
      for (let c = 0; c < 2; c++) {
        data.copyTo(plane, { planeIndex: c, format: "f32-planar" });
        for (let n = 0; n < plane.length && 2 * (got + n) + c < out.length; n++) out[2 * (got + n) + c] = plane[n];
      }
      got += data.numberOfFrames;
      data.close();
    },
    error(e) { failure = e; },
  });
  decoder.configure({ codec: "opus", sampleRate: 48000, numberOfChannels: 2 });
  sample.packets.forEach((packet, i) =>
    decoder.decode(new EncodedAudioChunk({ type: "key", timestamp: i * 20000, data: packet })));
  await decoder.flush();
  decoder.close();
  if (failure) throw failure;
  if (got !== 960 * sample.packets.length) throw new Error(`Opus decoder returned ${got} frames`);
  return out;
}

export async function decodeAttacks(model, progress = () => {}) {
  if (!("AudioDecoder" in globalThis))
    throw new Error("this browser has no WebCodecs audio decoder (use Chrome, Edge or Firefox, on localhost or https)");
  const decoded = [];
  for (let i = 0; i < model.samples.length; i += 8) {
    decoded.push(...(await Promise.all(model.samples.slice(i, i + 8).map(decodeSample))));
    progress(decoded.length, model.samples.length);
  }
  return decoded;
}
