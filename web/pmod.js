// pianomodel in JavaScript: a port of engine/pm_model.c, pm_engine.c and
// pm_resonance.c. No browser APIs, so it runs in an AudioWorklet and in node.
// The C engine is the reference; web/test.mjs checks that the two agree.
// The file format is specified in engine/PMOD.md.

const PI = Math.PI;
const KEYS = 128, BLOCK = 64, NOISE_LEN = 32768, SPARE_VOICES = 8, PARTIALS = 24, LANES = 8;
const FSTEP = 60000, STFT_BINS = 513, GAIN_LIMIT_DB = 24;
const ATTACK_S = 0.1, NOISE_FADE_S = 0.06, TAIL_S = 2.0, RAMP_S = 0.002, SWITCH_S = 0.05;
const COUPLING = 1.2, SIGMA_G3 = 0.35, MIN_SIGMA = 0.25, MAX_SIGMA = 2.0, QUIET = 1e-6;
const HOP = 512;                  // spectral synthesis: samples per frame ...
const FFT = 4 * HOP;              // ... from an inverse FFT this long, of which the middle half is used
const TAPS = 8;                   // spectrum bins per mode and frame
const SPEC = FFT + 2 * TAPS;      // a frame's spectrum, bins -TAPS ...

export const DEFAULTS = {
  gain: 0.35, noise: 1, attack: 1, damper: 1, velCurve: 2, resonance: 1, resonanceLevel: 1,
};

const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);
const spacingFor = (key) => clamp(0.4 * 440 * Math.pow(2, (key - 69) / 12), 7, 80);

// ---- file -----------------------------------------------------------------
// Splits a .pmod into numbers and byte ranges. Throws on a damaged file.
export function parsePmod(buffer) {
  const view = new DataView(buffer), bytes = new Uint8Array(buffer);
  let pos = 0;
  const need = (n) => {
    if (pos + n > bytes.length) throw new Error("damaged model file");
    pos += n;
    return pos - n;
  };
  const u8 = () => view.getUint8(need(1));
  const u16 = () => view.getUint16(need(2), true);
  const u32 = () => view.getUint32(need(4), true);
  const f32 = () => view.getFloat32(need(4), true);
  const floats = (n) => Array.from({ length: n }, f32);

  need(4);
  const magic = String.fromCharCode(...bytes.subarray(0, 4)), version = u32();
  if (magic !== "PMOD" || (version !== 1 && version !== 2))
    throw new Error("not a pmod file");
  const m = { recordedDynamics: version === 2, sourceRate: f32() };
  m.nLayers = u32(); m.nTimes = u32(); m.nBands = u32();
  const nSamples = u32(), nRegions = u32();
  if (m.sourceRate < 8000 || m.nLayers < 1 || m.nLayers > (version === 1 ? 4 : 16) || m.nTimes < 1 || m.nTimes > 16
      || m.nBands < 1 || m.nBands > 32 || nSamples > 4096 || nRegions > 2048)
    throw new Error("not a pmod file");
  m.centre = version === 1 ? floats(m.nLayers) : [];
  m.times = floats(m.nTimes);
  m.bandHz = floats(m.nBands + 1);
  m.regions = Array.from({ length: nRegions }, () => ({
    layer: u8(), lokey: u8(), hikey: u8(), keycentre: u8(), sample: u16(), offset: u16(), damper: f32(),
  }));
  const badLayer = (l) => (version === 1 ? l >= m.nLayers : l < 1 || l > 127);
  if (m.regions.some((g) => badLayer(g.layer) || g.sample >= nSamples))
    throw new Error("damaged model file");

  m.samples = Array.from({ length: nSamples }, () => {
    const s = { nModes: u32(), frames: u32(), nTimes: u8() };
    need(3);
    s.level = m.recordedDynamics ? f32() : 1;       // applies to modes, noise and attack
    if (s.nModes > 100000 || s.nTimes < 1 || s.nTimes > m.nTimes || !(s.level > 0 && s.level < 1e3))
      throw new Error("damaged model file");
    s.modeBytes = bytes.subarray(need(8 * s.nModes), pos);
    const cells = s.nTimes * 2 * m.nBands;
    const at = need(cells);
    s.noiseRaw = new Int8Array(buffer, at, cells);
    s.attackScale = f32(); s.attackFrames48 = u32(); s.preskip = u16();
    const nPackets = u16();
    if (s.attackFrames48 > 480000) throw new Error("damaged model file");
    s.packets = Array.from({ length: nPackets }, () => {
      const len = u16();
      return bytes.subarray(need(len), pos);
    });
    return s;
  });
  return m;
}

// ---- load time ------------------------------------------------------------
// The encoder fitted levels that run linearly in dB between band centres. The
// tables here are flat within a band, so give each band the same total power.
function toBandPower(m, db, at) {
  const nb = m.nBands, edge = [], out = [];
  for (let b = 0; b <= nb; b++)
    edge.push(b === 0 ? 0 : Math.floor(m.bandHz[b] * 1024 / m.sourceRate + 0.5 + 1e-3));
  const centre = Array.from({ length: nb }, (_, b) => (edge[b] + edge[b + 1] - 1) / 2);
  for (let b = 0; b < nb; b++) {
    let sum = 0, n = 0;
    for (let k = edge[b]; k < edge[b + 1] && k < STFT_BINS; k++, n++) {
      let j = 0;
      while (j + 2 < nb && k > centre[j + 1]) j++;
      const x = nb > 1 ? clamp((k - centre[j]) / (centre[j + 1] - centre[j]), 0, 1) : 0;
      const v = db[at + j] + (nb > 1 ? x * (db[at + j + 1] - db[at + j]) : 0);
      sum += Math.pow(10, v / 10);
    }
    out.push(n ? 10 * Math.log10(sum / n) : db[at + b]);
  }
  for (let b = 0; b < nb; b++) db[at + b] = out[b];
}

// Windowed-sinc conversion from 48 kHz. The weights depend only on where an
// output sample falls between two input samples, so they are kept and reused.
const MAX_PHASES = 1024;
const resamplers = new Map();

function resampler(rate) {
  let rs = resamplers.get(rate);
  if (rs) return rs;
  const step = 48000 / rate, cutoff = step > 1 ? 1 / step : 1, half = Math.floor(24 / cutoff);
  let phases = 0;
  if (Number.isInteger(rate)) {
    let a = 48000, b = rate;
    while (b) [a, b] = [b, a % b];
    if (rate / a <= MAX_PHASES) phases = rate / a;
  }
  const weights = new Float64Array(Math.max(phases, 1) * 2 * half);
  rs = { rate, step, cutoff, half, phases, weights };
  for (let p = 0; p < phases; p++) sincWeights(rs, p / phases, p * 2 * half);
  resamplers.set(rate, rs);
  return rs;
}

function sincWeights({ cutoff, half, weights }, frac, at) {
  for (let m = 0; m < 2 * half; m++) {
    const d = frac + (half - 1 - m), x = PI * d * cutoff;
    const sinc = Math.abs(x) < 1e-9 ? 1 : Math.sin(x) / x;
    weights[at + m] = cutoff * sinc * (0.5 + 0.5 * Math.cos(PI * d / half));
  }
}

function resample(input, nIn, rate) {
  const rs = resampler(rate), { step, half, phases, weights } = rs;
  const n = Math.ceil(nIn / step);
  if (rate === 48000) return input.slice(0, 2 * n);
  const out = new Float32Array(2 * n), every = phases ? rate / phases : 1;
  for (let i = 0; i < n; i++) {
    let c, at = 0;
    if (phases) {
      const pos = i * 48000;                      // position, in 1/rate
      c = Math.floor(pos / rate);
      at = ((pos % rate) / every) * 2 * half;
    } else {
      c = Math.floor(i * step);
      sincWeights(rs, i * step - c, 0);
    }
    const first = c - half + 1;
    const from = Math.max(-first, 0), to = Math.min(2 * half, nIn - first);
    let l = 0, r = 0;
    for (let m = from; m < to; m++) {
      l += weights[at + m] * input[2 * (first + m)];
      r += weights[at + m] * input[2 * (first + m) + 1];
    }
    out[2 * i] = l;
    out[2 * i + 1] = r;
  }
  return out;
}

// `decoded` is the plain Opus output of the sample: interleaved stereo, 48 kHz
function readSample(m, raw, decoded, rate) {
  const n = raw.nModes, b = raw.modeBytes;
  const s = {
    nModes: n, nTimes: raw.nTimes, seconds: raw.frames / m.sourceRate,
    freq: new Float32Array(n), sigma: new Float32Array(n),
    aLre: new Float32Array(n), aLim: new Float32Array(n),
    aRre: new Float32Array(n), aRim: new Float32Array(n),
  };
  for (let i = 0; i < n; i++) {
    const o = 8 * i;
    s.freq[i] = Math.pow(2, (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) / FSTEP);
    s.sigma[i] = Math.exp((b[o + 3] - 128) * 0.05);
    for (let c = 0; c < 2; c++) {
      const a = raw.level * Math.pow(10, (b[o + 4 + 2 * c] * 0.5 - 115) / 20);
      const ph = b[o + 5 + 2 * c] * (2 * PI / 256);
      (c ? s.aRre : s.aLre)[i] = a * Math.cos(ph);
      (c ? s.aRim : s.aLim)[i] = a * Math.sin(ph);
    }
  }
  s.noiseDb = Float32Array.from(raw.noiseRaw, (v) => 1.5 * v + 20 * Math.log10(raw.level));
  for (let i = 0; i < s.noiseDb.length; i += m.nBands) toBandPower(m, s.noiseDb, i);

  const frames = raw.attackFrames48, skip = raw.preskip;
  if (2 * (skip + frames) > decoded.length) throw new Error("attack audio too short");
  const pcm = new Float32Array(2 * frames);
  for (let i = 0; i < 2 * frames; i++) pcm[i] = decoded[2 * skip + i] * (raw.level * raw.attackScale);
  s.attack = resample(pcm, frames, rate);
  s.attackFrames = s.attack.length / 2;
  return s;
}

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const wr = Math.cos(2 * PI / len), wi = Math.sin(2 * PI / len);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti;
        re[a] += tr; im[a] += ti;
        const t = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = t;
      }
    }
  }
}

// one looped, unit-variance noise signal per band
function buildNoise(m) {
  const n = NOISE_LEN, re = new Float64Array(n), im = new Float64Array(n);
  let seed = 12345;
  m.noise = Array.from({ length: m.nBands }, () => new Float32Array(n));
  for (let b = 0; b < m.nBands; b++) {
    re.fill(0);
    im.fill(0);
    let used = 0;
    for (let k = 1; k < n / 2; k++) {
      const hz = k * m.rate / n;
      if (hz < m.bandHz[b] || hz >= m.bandHz[b + 1]) continue;
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const ph = seed * (2 * PI / 4294967296);
      re[k] = Math.cos(ph);
      im[k] = Math.sin(ph);
      used++;
    }
    if (!used) continue;
    fft(re, im);
    const g = 1 / Math.sqrt(used / 2);
    for (let i = 0; i < n; i++) m.noise[b][i] = re[i] * g;
  }
  m.bandVar = Float32Array.from({ length: m.nBands },
    (_, b) => (1024 / 1.5) * (m.bandHz[b + 1] - m.bandHz[b]) / (m.sourceRate / 2));
}

// ---- spectral templates ---------------------------------------------------
// A frame of a mode is synthesised by inverse FFT from a few bins (FFT-1
// additive synthesis); see engine/pm_model.c.
const KERNEL = [0.35875, -0.48829, 0.14128, -0.01168];          // 4-term Blackman-Harris

const spectral = (() => {
  const twRe = new Float32Array(FFT), twIm = new Float32Array(FFT);   // stage h starts at h - 1
  for (let h = 1; h < FFT; h <<= 1)
    for (let k = 0; k < h; k++) {
      twRe[h - 1 + k] = Math.cos(PI * k / h);
      twIm[h - 1 + k] = Math.sin(PI * k / h);
    }
  const bitrev = new Int16Array(FFT);
  for (let i = 0; i < FFT; i++) {
    let r = 0;
    for (let b = 1, x = i; b < FFT; b <<= 1, x >>= 1) r = (r << 1) | (x & 1);
    bitrev[i] = r;
  }
  const window = new Float32Array(FFT), shape = new Float32Array(2 * HOP);
  for (let n = 0; n < FFT; n++) {
    let k = 0;
    for (let i = 0; i < 4; i++) k += KERNEL[i] * Math.cos(2 * PI * i * n / FFT);
    window[n] = k;
  }
  for (let n = 0; n < 2 * HOP; n++) {           // Hann over the kernel window
    const hann = 0.5 - 0.5 * Math.cos(PI * n / HOP), x = 2 * PI * (n + HOP) / FFT;
    let k = 0;
    for (let i = 0; i < 4; i++) k += KERNEL[i] * Math.cos(i * x);
    shape[n] = hann / k;
  }
  return { twRe, twIm, bitrev, window, shape };
})();

// The bins of one frame of a mode of `cycles` per sample decaying by `s` per
// sample. Writes TAPS complex values at tap[at] and returns the bin of the first.
// Each is a sum of seven geometric series; only 14 different ones are needed,
// all with the same numerator.
const gRe = new Float64Array(14), gIm = new Float64Array(14);
const STEP_RE = Math.cos(2 * PI / FFT), STEP_IM = Math.sin(2 * PI / FFT);

function spectralTaps(cycles, s, tap, at) {
  const b = cycles * FFT, whole = Math.floor(b), first = whole - TAPS / 2 + 1;
  const decay = Math.exp(-s), end = Math.exp(-s * FFT);
  const nr = 1 - end * Math.cos(2 * PI * b), ni = -end * Math.sin(2 * PI * b);
  const lowest = b - whole - 7;
  let c = Math.cos(2 * PI * lowest / FFT), sn = Math.sin(2 * PI * lowest / FFT);
  for (let u = 0; u < 14; u++) {
    const dr = 1 - decay * c, di = -decay * sn, d = dr * dr + di * di;
    if (d < 1e-24) { gRe[u] = FFT; gIm[u] = 0; }
    else { gRe[u] = (nr * dr + ni * di) / d; gIm[u] = (ni * dr - nr * di) / d; }
    const x = c * STEP_RE - sn * STEP_IM;
    sn = c * STEP_IM + sn * STEP_RE;
    c = x;
  }
  const grow = Math.exp(s * HOP) / FFT, ar = grow * Math.cos(2 * PI * b * HOP / FFT),
    ai = -grow * Math.sin(2 * PI * b * HOP / FFT);
  const k0 = KERNEL[0], k1 = 0.5 * KERNEL[1], k2 = 0.5 * KERNEL[2], k3 = 0.5 * KERNEL[3];
  for (let j = 0; j < TAPS; j++) {
    const u = 10 - j;
    const xr = k0 * gRe[u] + k1 * (gRe[u - 1] + gRe[u + 1]) + k2 * (gRe[u - 2] + gRe[u + 2]) + k3 * (gRe[u - 3] + gRe[u + 3]);
    const xi = k0 * gIm[u] + k1 * (gIm[u - 1] + gIm[u + 1]) + k2 * (gIm[u - 2] + gIm[u + 2]) + k3 * (gIm[u - 3] + gIm[u + 3]);
    tap[at + 2 * j] = ar * xr - ai * xi;
    tap[at + 2 * j + 1] = ar * xi + ai * xr;
  }
  return first;
}

// In-place inverse FFT of length FFT on re[TAPS...], im[TAPS...], unscaled; the
// output is in bit-reversed order.
function inverseFft(re, im) {
  const { twRe, twIm } = spectral;
  for (let h = FFT / 2; h >= 1; h >>= 1)
    for (let i = TAPS; i < TAPS + FFT; i += 2 * h)
      for (let k = 0; k < h; k++) {
        const a = i + k, b = a + h, wr = twRe[h - 1 + k], wi = twIm[h - 1 + k];
        const ar = re[a], ai = im[a], br = re[b], bi = im[b];
        const dr = ar - br, di = ai - bi;
        re[a] = ar + br;
        im[a] = ai + bi;
        re[b] = dr * wr - di * wi;
        im[b] = dr * wi + di * wr;
      }
}

// a layer of a key: transposed and at the output rate, modes longest-lived first
function buildProgram(m, s, ratio, start) {
  const keep = [];
  for (let i = 0; i < s.nModes; i++) if (s.freq[i] * ratio < 0.49 * m.rate) keep.push(i);
  const n = keep.length, padded = Math.max(LANES, Math.ceil(n / LANES) * LANES);
  const p = { sample: s, n, padded, ratio, start };      // arrays padded with silent modes
  for (const name of ["cr", "ci", "aLre", "aLim", "aRre", "aRim", "z0re", "z0im", "life", "gainUp", "gainDown",
    "hr", "hi"])
    p[name] = new Float32Array(padded);
  p.tap = new Float32Array(2 * TAPS * padded);          // each mode's spectrum in one frame ...
  p.bin = new Int32Array(padded);                       // ... and its first bin
  keep.forEach((i, j) => {
    const f = s.freq[i] * ratio, sg = s.sigma[i] * ratio;
    const w = 2 * PI * f / m.rate, r = Math.exp(-sg / m.rate);
    p.cr[j] = r * Math.cos(w);
    p.ci[j] = r * Math.sin(w);
    const hop = Math.pow(r, HOP);
    p.hr[j] = hop * Math.cos(w * HOP);
    p.hi[j] = hop * Math.sin(w * HOP);
    p.bin[j] = spectralTaps(f / m.rate, sg / m.rate, p.tap, 2 * TAPS * j);
    p.aLre[j] = s.aLre[i]; p.aLim[j] = s.aLim[i];
    p.aRre[j] = s.aRre[i]; p.aRim[j] = s.aRim[i];
    // the phase at `start` is that of the untransposed recording
    const amp = Math.exp(-s.sigma[i] * start), ph = 2 * PI * s.freq[i] * start;
    p.z0re[j] = amp * Math.cos(ph);
    p.z0im[j] = amp * Math.sin(ph);
    const a = Math.max(Math.hypot(s.aLre[i], s.aLim[i]), Math.hypot(s.aRre[i], s.aRim[i]));
    p.life[j] = Math.log(Math.max(a * amp, 1e-6) / 1e-6) / sg;
  });
  for (let j = n - 2; j >= 0; j--) if (p.life[j] < p.life[j + 1]) p.life[j] = p.life[j + 1];
  return p;
}

// ---- velocity blending: one gain per partial toward the neighbouring layer --
function gather(p, limitHz) {
  const s = p.sample, out = [];
  for (let i = 0; i < s.nModes && out.length < p.n; i++) {
    const f = s.freq[i] * p.ratio;
    if (f >= limitHz) continue;       // same test and order as buildProgram
    const q = {
      f, sigma: s.sigma[i] * p.ratio, index: out.length,
      arL: s.aLre[i], aiL: s.aLim[i], arR: s.aRre[i], aiR: s.aRim[i],
    };
    q.energy = (q.arL * q.arL + q.aiL * q.aiL + q.arR * q.arR + q.aiR * q.aiR) / q.sigma;
    out.push(q);
  }
  return out;
}

// energy over the first second of a set of modes, beating cross terms included
function groupEnergy(g) {
  let total = 0;
  for (let i = 0; i < g.length; i++) {
    const x = g[i];
    for (let j = i; j < g.length; j++) {
      const y = g[j];
      const zr = -(x.sigma + y.sigma), zi = 2 * PI * (x.f - y.f);
      const e = Math.exp(zr), nr = e * Math.cos(zi) - 1, ni = e * Math.sin(zi);
      const d = zr * zr + zi * zi;
      const Gr = (nr * zr + ni * zi) / d, Gi = (ni * zr - nr * zi) / d;
      const v = (x.arL * y.arL + x.aiL * y.aiL) * Gr - (x.aiL * y.arL - x.arL * y.aiL) * Gi
              + (x.arR * y.arR + x.aiR * y.aiR) * Gr - (x.aiR * y.arR - x.arR * y.aiR) * Gi;
      total += (i === j ? 1 : 2) * v;
    }
  }
  return total / 2;
}

function partialGains(near, other, key, limitHz, gain) {
  const a = gather(near, limitHz), b = gather(other, limitHz);
  const spacing = spacingFor(key);
  a.sort((x, y) => y.energy - x.energy);
  const centre = [];
  for (const q of a) if (!centre.some((c) => Math.abs(q.f - c) < spacing)) centre.push(q.f);
  centre.sort((x, y) => x - y);
  for (let k = 0; k < centre.length; k++) {
    const lo = k ? (centre[k - 1] + centre[k]) / 2 : 0;
    const hi = k + 1 < centre.length ? (centre[k] + centre[k + 1]) / 2 : 1e9;
    const group = a.filter((q) => q.f >= lo && q.f < hi);
    const En = groupEnergy(group);
    if (En <= 0) continue;
    const Eo = groupEnergy(b.filter((q) => q.f >= lo && q.f < hi));
    const db = clamp(10 * Math.log10((Math.max(Eo, 0) + 1e-12) / En), -GAIN_LIMIT_DB, GAIN_LIMIT_DB);
    for (const q of group) gain[q.index] = db;
  }
}

// overlap of the template at t[ta] (from bin tb) and u[ua] (from ub), u conjugated;
// with mirror, t's image at minus its frequency (conjugated) instead of t
function overlap(t, ta, tb, u, ua, ub, mirror, out, at) {
  let sr = 0, si = 0;
  for (let j = 0; j < TAPS; j++) {
    const k = (mirror ? -(tb + j) : tb + j) - ub;
    if (k < 0 || k >= TAPS) continue;
    const ar = t[ta + 2 * j], ai = mirror ? -t[ta + 2 * j + 1] : t[ta + 2 * j + 1];
    const br = u[ua + 2 * k], bi = -u[ua + 2 * k + 1];
    sr += ar * br - ai * bi;
    si += ar * bi + ai * br;
  }
  out[at] = sr;
  out[at + 1] = si;
}

// the modes of program p that reach the strings of bank b
function findNear(p, b) {
  const start = new Int32Array(PARTIALS + 1), modes = [], values = [], x = new Float32Array(4);
  for (let k = 0; k < b.n; k++) {
    start[k] = modes.length;
    for (let j = 0; j < p.n; j++) {
      const apart = p.bin[j] - b.bin[k];
      if ((apart >= TAPS || apart <= -TAPS) && p.bin[j] + b.bin[k] > 0) continue;
      overlap(p.tap, 2 * TAPS * j, p.bin[j], b.tap, 2 * TAPS * k, b.bin[k], false, x, 0);
      overlap(p.tap, 2 * TAPS * j, p.bin[j], b.tap, 2 * TAPS * k, b.bin[k], true, x, 2);
      if (!x[0] && !x[1] && !x[2] && !x[3]) continue;
      modes.push(j);
      values.push(x[0], x[1], x[2], x[3]);
    }
  }
  start.fill(modes.length, b.n);
  p.nearStart = start;
  p.nearMode = Int32Array.from(modes);
  p.near = Float32Array.from(values);
}

// the resonators of one key's open strings, one step per frame
function buildBank(m, key) {
  let p = null;
  for (let l = m.nLayers - 2; l >= 0 && !p; l--) p = m.program[key][l];       // a medium-loud layer
  for (let l = 0; l < m.nLayers && !p; l++) p = m.program[key][l];
  const bank = { n: 0, freq: [], bin: new Int32Array(PARTIALS), tap: new Float32Array(2 * TAPS * PARTIALS) };
  for (const name of ["hr", "hi", "couple", "lateRe", "lateIm", "outL", "outR"])
    bank[name] = new Float32Array(PARTIALS);
  if (!p) return bank;
  let power = 0;                                        // sum of the kernel squared
  for (const w of spectral.window) power += w * w;
  const s = p.sample, all = [];
  for (let i = 0; i < s.nModes; i++) {
    const f = s.freq[i] * p.ratio;
    if (f >= 0.45 * m.rate) continue;
    const aL = Math.hypot(s.aLre[i], s.aLim[i]), aR = Math.hypot(s.aRre[i], s.aRim[i]);
    all.push({ f, sigma: s.sigma[i] * p.ratio, aL, aR, amp: Math.hypot(aL, aR) });
  }
  all.sort((x, y) => y.amp - x.amp);
  const spacing = spacingFor(key);
  for (const q of all) {
    if (bank.n >= PARTIALS || q.amp < 0.01 * all[0].amp) break;
    if (bank.freq.some((f) => Math.abs(q.f - f) < spacing)) continue;
    // tune to the mode of this partial that carries the most energy
    let tune = q.f, most = 0;
    const reach = Math.min(spacing, 0.015 * q.f);
    for (const o of all) {
      const energy = o.amp * o.amp / o.sigma;
      if (Math.abs(o.f - q.f) < reach && energy > most) { most = energy; tune = o.f; }
    }
    const sigma = clamp(SIGMA_G3 * Math.sqrt(tune / 196), MIN_SIGMA, MAX_SIGMA);   // an open string's decay
    const r = Math.exp(-sigma / m.rate), w = 2 * PI * tune / m.rate, hop = Math.pow(r, HOP);
    const k = bank.n++;
    bank.freq.push(tune);
    bank.hr[k] = hop * Math.cos(w * HOP);
    bank.hi[k] = hop * Math.sin(w * HOP);
    bank.couple[k] = COUPLING / m.rate * Math.sqrt(q.amp / all[0].amp) * HOP * FFT / power;
    bank.lateRe[k] = Math.cos(3 * HOP * w) / FFT;       // the direct sound's projection is 3 hops older
    bank.lateIm[k] = Math.sin(3 * HOP * w) / FFT;
    bank.outL[k] = q.aL / q.amp;
    bank.outR[k] = q.aR / q.amp;
    bank.bin[k] = spectralTaps(tune / m.rate, sigma / m.rate, bank.tap, 2 * TAPS * k);
  }
  for (let l = 0; l < m.nLayers; l++) if (m.program[key][l]) findNear(m.program[key][l], bank);
  return bank;
}

// Version 1 regions name a layer, version 2 regions a velocity; the first region
// to claim one for a key wins.
function buildPrograms(m, key) {
  const claimed = new Map();
  for (const g of m.regions)
    if (key >= g.lokey && key <= g.hikey && !claimed.has(g.layer)
        && (!m.recordedDynamics || claimed.size < m.nLayers))
      claimed.set(g.layer, g);
  [...claimed.keys()].sort((a, b) => a - b).forEach((layer, i) => {
    const g = claimed.get(layer), slot = m.recordedDynamics ? i : layer;
    const ratio = Math.pow(2, (key - g.keycentre) / 12);
    m.program[key][slot] = buildProgram(m, m.samples[g.sample], ratio, g.offset / m.sourceRate);
    m.program[key][slot].velocity = m.recordedDynamics ? layer : m.centre[layer];
    m.damperRate[key] = g.damper > 0 ? 6.9 / g.damper : 0;
  });
}

// `decoded[i]` is the Opus output of sample i (interleaved stereo, 48 kHz)
export function buildModel(buffer, decoded, rate) {
  const m = parsePmod(buffer);
  m.rate = rate;
  m.samples = m.samples.map((raw, i) => readSample(m, raw, decoded[i], rate));
  buildNoise(m);
  m.program = Array.from({ length: KEYS }, () => new Array(m.nLayers).fill(null));
  m.damperRate = new Float32Array(KEYS);
  for (let key = 0; key < KEYS; key++) buildPrograms(m, key);
  for (let key = 0; key < KEYS; key++)
    for (let l = 0; l + 1 < m.nLayers; l++) {
      const lo = m.program[key][l], hi = m.program[key][l + 1];
      if (!lo || !hi) continue;
      partialGains(lo, hi, key, 0.49 * rate, lo.gainUp);
      partialGains(hi, lo, key, 0.49 * rate, hi.gainDown);
    }
  m.maxModes = Math.ceil(Math.max(1, ...m.samples.map((s) => s.nModes)) / LANES) * LANES;
  m.bank = Array.from({ length: KEYS }, (_, key) => buildBank(m, key));
  return m;
}

// ---- playing --------------------------------------------------------------
// how much the pedal lifts the dampers (the half-pedal curve of the SFZ)
function pedalHold(p) {
  if (p >= 0.575) return 1;
  if (p <= 0.25) return 0;
  if (p < 0.33) return (p - 0.25) / 0.08 * 0.1;
  if (p < 0.50) return 0.1 + (p - 0.33) / 0.17 * 0.2;
  return 0.3 + (p - 0.50) / 0.075 * 0.1;
}

function noiseDb(m, s, t, ch, band) {
  let i = 0;
  while (i + 1 < s.nTimes && t >= m.times[i + 1]) i++;
  const at = (i * 2 + ch) * m.nBands + band;
  const a = s.noiseDb[at];
  if (i + 1 >= s.nTimes) return a;
  const x = Math.max((t - m.times[i]) / (m.times[i + 1] - m.times[i]), 0);
  return a + x * (s.noiseDb[at + 2 * m.nBands] - a);
}

// the left pedal: struck this many velocity steps softer, partials above this many
// times the fundamental this much weaker (pm_engine.c)
const SOFT_VELOCITY = 3, SOFT_CUT_DB = 3, SOFT_ABOVE = 2.5;

export class Engine {
  constructor(model, maxVoices = 64) {
    this.m = model;
    this.maxVoices = maxVoices;
    this.param = { ...DEFAULTS };
    this.pedal = 0;
    this.resGain = 1;
    const n = model.maxModes, bands = model.nBands;
    this.voices = Array.from({ length: maxVoices + SPARE_VOICES }, () => ({
      active: false,
      re: new Float64Array(n), im: new Float64Array(n),
      aLre: new Float64Array(n), aLim: new Float64Array(n),
      aRre: new Float64Array(n), aRim: new Float64Array(n),
      fr: new Float64Array(n), fi: new Float64Array(n),     // phasors at the next frame
      pRe: new Float64Array(n), pIm: new Float64Array(n),   // amplitudes in the spectrum
      qRe: new Float64Array(n), qIm: new Float64Array(n),
      noiseGain: new Float64Array(bands),                   // the low-pass's power gain per band
      z1: [new Float64Array(2), new Float64Array(2)],       // low-pass: first hops' modes, attack
      z2: [new Float64Array(2), new Float64Array(2)],
    }));
    this.held = new Uint8Array(KEYS);
    this.softAmount = 0;
    this.sostenutoDown = false;
    this.latched = new Uint8Array(KEYS);         // keys the middle pedal holds
    this.clock = 0;                                         // samples rendered
    this.specRe = new Float64Array(SPEC);
    this.specIm = new Float64Array(SPEC);
    this.ola = Array.from({ length: 4 }, () => new Float64Array(HOP));  // left, right ready; left, right tails
    this.direct = new Float64Array(FFT);                    // the voices' direct sound, mono, a ring
    this.mono = new Float64Array(2 * (FFT / 2 + 2 * TAPS));     // what the strings hear: the voices' frame ...
    this.heard = new Float64Array(2 * (FFT / 2 + 2 * TAPS));    // ... and their direct sound
    this.young = new Uint8Array(KEYS);                      // the key's attack is still in `direct`
    this.noisePower = [new Float64Array(bands), new Float64Array(bands)];
    this.noiseAmp = [new Float64Array(bands), new Float64Array(bands)];
    this.noisePos = [0, NOISE_LEN / 2];
    this.resRe = Array.from({ length: KEYS }, () => new Float64Array(PARTIALS));
    this.resIm = Array.from({ length: KEYS }, () => new Float64Array(PARTIALS));
    this.ownRe = new Float64Array(KEYS * PARTIALS);         // this frame: the key's own voices
    this.ownIm = new Float64Array(KEYS * PARTIALS);
    this.ringing = new Uint8Array(KEYS);
    // scratch buffers, so that rendering does not allocate
    this.l = new Float64Array(BLOCK);
    this.r = new Float64Array(BLOCK);
    this.al = new Float64Array(BLOCK);
    this.ar = new Float64Array(BLOCK);
  }

  setParam(name, value) { this.param[name] = value; }

  allocate() {
    let sounding = 0, quietest = null, fading = null, free = null, best = 0, bestFading = 0;
    for (const v of this.voices) {
      if (!v.active) { free = v; continue; }
      if (v.stolen) {
        if (!fading || v.level < bestFading) { fading = v; bestFading = v.level; }
        continue;
      }
      sounding++;
      const score = v.level * (v.keyDown || this.latched[v.key] ? 1 : 0.25);       // prefer released
      if (!quietest || score < best) { quietest = v; best = score; }
    }
    if (sounding >= this.maxVoices && quietest) {
      quietest.stolen = true;
      quietest.killRate = 6.9 / 0.01;
    }
    return free || fading || quietest;
  }

  noteOn(key, velocity) {
    const m = this.m;
    if (key < 0 || key >= KEYS) return;
    if (velocity <= 0) { this.noteOff(key); return; }
    if (velocity > 127) velocity = 127;
    velocity = Math.max(1, velocity - SOFT_VELOCITY * this.softAmount);

    const have = [], centre = [], layer = [];
    for (let l = 0; l < m.nLayers; l++)
      if (m.program[key][l]) { have.push(m.program[key][l]); centre.push(m.program[key][l].velocity); layer.push(l); }
    const n = have.length;
    if (!n) return;
    this.held[key] = 1;

    let i = 0;
    while (i + 2 < n && velocity > centre[i + 1]) i++;
    const lo = have[i], hi = n > 1 ? have[i + 1] : have[i];
    const t = n > 1 ? clamp((velocity - centre[i]) / (centre[i + 1] - centre[i]), 0, 1) : 0;
    const upper = t >= 0.5;
    const p = upper ? hi : lo;
    const gainDb = upper ? p.gainDown : p.gainUp;
    let w = upper ? 1 - t : t;
    if (n > 1 && layer[i + 1] !== layer[i] + 1) w = 0;       // no gains across a gap

    for (const o of this.voices)                            // re-struck string
      if (o.active && o.key === key && !o.stolen) { o.killRate = 6.9 / 0.5; o.keyDown = false; }
    const v = this.allocate();

    v.active = true; v.key = key; v.keyDown = true; v.stolen = false;
    v.prog = p; v.lo = lo; v.hi = hi; v.t = t;
    v.age = 0;
    v.nModes = p.padded;
    v.gain = Math.pow(velocity / 127, this.param.velCurve);
    if (m.recordedDynamics)          // the takes already follow (velocity/127)^2
      v.gain /= Math.pow(Math.pow(lo.velocity, 1 - t) * Math.pow(hi.velocity, t) / 127, 2);
    v.env = 1; v.killRate = 0; v.level = v.gain;
    let before = 0, after = 0;
    for (let k = 0; k < p.padded; k++) {
      const g = Math.pow(10, w * gainDb[k] / 20);
      v.re[k] = p.z0re[k]; v.im[k] = p.z0im[k];
      v.aLre[k] = g * p.aLre[k]; v.aLim[k] = g * p.aLim[k];
      v.aRre[k] = g * p.aRre[k]; v.aRim[k] = g * p.aRim[k];
      const a2 = p.aLre[k] ** 2 + p.aLim[k] ** 2 + p.aRre[k] ** 2 + p.aRim[k] ** 2;
      const perSample = 1 - (p.cr[k] ** 2 + p.ci[k] ** 2);
      const energy = a2 / Math.max(perSample, 1e-9);
      if (k < p.n) {
        before += energy;
        after += g * g * energy;
      }
    }
    v.attackGain = before > 0 ? Math.sqrt(after / before) : 1;
    if (this.softAmount > 0) {
      const cut = Math.pow(10, -SOFT_CUT_DB * this.softAmount / 20);
      const above = SOFT_ABOVE * 440 * Math.pow(2, (key - 69) / 12) * 2 * PI / m.rate;
      for (let k = 0; k < p.padded; k++)
        if (Math.atan2(p.ci[k], p.cr[k]) > above) {
          v.aLre[k] *= cut; v.aLim[k] *= cut; v.aRre[k] *= cut; v.aRim[k] *= cut;
        }
    }
    // renderModes plays the fade-in, and the voice until the next frame
    v.spectral = Math.ceil((this.clock + Math.floor(RAMP_S * m.rate)) / HOP) * HOP;
    v.frameLevel = 0;

    // the SFZ low-passes its softest layer; open the filter gradually
    v.lowpass = !m.recordedDynamics && velocity < m.centre[0];
    if (v.lowpass) {
      const x = clamp((velocity - 30) / (m.centre[0] - 30), 0, 1);
      const fc = Math.min(1000 * Math.pow(16, x), 0.45 * m.rate);
      const w0 = 2 * PI * fc / m.rate, alpha = Math.sin(w0) / Math.SQRT2, a0 = 1 + alpha;
      v.b0 = (1 - Math.cos(w0)) / 2 / a0;
      v.a1 = -2 * Math.cos(w0) / a0;
      v.a2 = (1 - alpha) / a0;
      for (const z of [...v.z1, ...v.z2]) z.fill(0);
    }
    for (let b = 0; b < m.nBands; b++) {                    // its power gain at the band's centre
      let g = 1;
      if (v.lowpass) {
        const w = PI * (m.bandHz[b] + m.bandHz[b + 1]) / m.rate;
        const zr = Math.cos(w), zi = -Math.sin(w), z2r = zr * zr - zi * zi, z2i = 2 * zr * zi;
        const nr = v.b0 * (1 + 2 * zr + z2r), ni = v.b0 * (2 * zi + z2i);
        const dr = 1 + v.a1 * zr + v.a2 * z2r, di = v.a1 * zi + v.a2 * z2i;
        g = (nr * nr + ni * ni) / (dr * dr + di * di);
      }
      v.noiseGain[b] = g;
    }
    // the modes' amplitudes in the spectrum, P = (aL + i aR) / 2 and Q = (conj aL + i conj aR) / 2,
    // times the low-pass's response to the mode (H at z = cr + i ci for P, conj H for Q)
    for (let k = 0; k < p.padded; k++) {
      let hr = 1, hi = 0;
      const c2 = p.cr[k] ** 2 + p.ci[k] ** 2;
      if (v.lowpass && c2 > 0) {
        const zr = p.cr[k] / c2, zi = -p.ci[k] / c2;        // 1 / z
        const z2r = zr * zr - zi * zi, z2i = 2 * zr * zi;
        const nr = v.b0 * (1 + 2 * zr + z2r), ni = v.b0 * (2 * zi + z2i);
        const dr = 1 + v.a1 * zr + v.a2 * z2r, di = v.a1 * zi + v.a2 * z2i, d = dr * dr + di * di;
        hr = (nr * dr + ni * di) / d;
        hi = (ni * dr - nr * di) / d;
      }
      const pr = 0.5 * (v.aLre[k] - v.aRim[k]), pi = 0.5 * (v.aLim[k] + v.aRre[k]);
      const qr = 0.5 * (v.aLre[k] + v.aRim[k]), qi = 0.5 * (v.aRre[k] - v.aLim[k]);
      v.pRe[k] = hr * pr - hi * pi; v.pIm[k] = hr * pi + hi * pr;
      v.qRe[k] = hr * qr + hi * qi; v.qIm[k] = hr * qi - hi * qr;
    }
  }

  noteOff(key) {
    if (key >= 0 && key < KEYS) this.held[key] = 0;
    for (const v of this.voices) if (v.active && v.key === key) v.keyDown = false;
  }

  sustain(amount) { this.pedal = clamp(amount, 0, 1); }

  soft(amount) { this.softAmount = clamp(amount, 0, 1); }

  sostenuto(down) {                              // holds the dampers of the keys held now
    if (!!down === this.sostenutoDown) return;
    this.sostenutoDown = !!down;
    if (down) this.latched.set(this.held);
    else this.latched.fill(0);
  }

  allNotesOff() {
    this.pedal = 0;
    this.held.fill(0);
    this.softAmount = 0;
    this.sostenuto(false);
    for (const v of this.voices) v.keyDown = false;
  }

  reset() {
    this.pedal = 0;
    this.held.fill(0);
    this.softAmount = 0;
    this.sostenuto(false);
    for (const v of this.voices) v.active = false;
    this.clearResonance();
    for (const a of [...this.ola, ...this.noiseAmp, this.direct]) a.fill(0);
  }

  clearResonance() {
    for (let k = 0; k < KEYS; k++) { this.resRe[k].fill(0); this.resIm[k].fill(0); }
    this.ringing.fill(0);
  }

  activeVoices() { return this.voices.reduce((n, v) => n + (v.active ? 1 : 0), 0); }

  isSilent() { return !this.activeVoices() && !this.ringing.includes(1); }

  // The hot loop. Four modes are advanced together: each depends on its own
  // previous sample only, so the processor can overlap them.
  renderModes(v, frames) {
    const l = this.l, r = this.r, cr = v.prog.cr, ci = v.prog.ci;
    l.fill(0);
    r.fill(0);
    for (let k = 0; k < v.nModes; k += 4) {
      let re0 = v.re[k], im0 = v.im[k];
      const c0 = cr[k], s0 = ci[k];
      const a0 = v.aLre[k], b0 = v.aLim[k], d0 = v.aRre[k], e0 = v.aRim[k];
      let re1 = v.re[k + 1], im1 = v.im[k + 1];
      const c1 = cr[k + 1], s1 = ci[k + 1];
      const a1 = v.aLre[k + 1], b1 = v.aLim[k + 1], d1 = v.aRre[k + 1], e1 = v.aRim[k + 1];
      let re2 = v.re[k + 2], im2 = v.im[k + 2];
      const c2 = cr[k + 2], s2 = ci[k + 2];
      const a2 = v.aLre[k + 2], b2 = v.aLim[k + 2], d2 = v.aRre[k + 2], e2 = v.aRim[k + 2];
      let re3 = v.re[k + 3], im3 = v.im[k + 3];
      const c3 = cr[k + 3], s3 = ci[k + 3];
      const a3 = v.aLre[k + 3], b3 = v.aLim[k + 3], d3 = v.aRre[k + 3], e3 = v.aRim[k + 3];
      for (let n = 0; n < frames; n++) {
        l[n] += (a0 * re0 - b0 * im0) + (a1 * re1 - b1 * im1) + (a2 * re2 - b2 * im2) + (a3 * re3 - b3 * im3);
        r[n] += (d0 * re0 - e0 * im0) + (d1 * re1 - e1 * im1) + (d2 * re2 - e2 * im2) + (d3 * re3 - e3 * im3);
        const x0 = re0 * c0 - im0 * s0;
        im0 = re0 * s0 + im0 * c0;
        re0 = x0;
        const x1 = re1 * c1 - im1 * s1;
        im1 = re1 * s1 + im1 * c1;
        re1 = x1;
        const x2 = re2 * c2 - im2 * s2;
        im2 = re2 * s2 + im2 * c2;
        re2 = x2;
        const x3 = re3 * c3 - im3 * s3;
        im3 = re3 * s3 + im3 * c3;
        re3 = x3;
      }
      v.re[k] = re0;
      v.im[k] = im0;
      v.re[k + 1] = re1;
      v.im[k + 1] = im1;
      v.re[k + 2] = re2;
      v.im[k + 2] = im2;
      v.re[k + 3] = re3;
      v.im[k + 3] = im3;
    }
  }

  // A voice's noise is independent of every other's, so only the sum of their
  // powers per band matters: one noise per band is played for all (renderNoise).
  addNoise(v, srcTime, gain) {
    const m = this.m;
    let fade = 1;
    if (srcTime < NOISE_FADE_S) fade = 0;
    else if (srcTime < ATTACK_S) fade = Math.sin(PI / 2 * (srcTime - NOISE_FADE_S) / (ATTACK_S - NOISE_FADE_S));
    const past = srcTime - v.prog.sample.seconds;
    if (past > 0) fade *= past < 1 ? 1 - past : 0;          // the floor must not drone on
    fade *= this.param.noise * gain;
    if (fade <= 0) return;
    for (let c = 0; c < 2; c++) {
      const power = this.noisePower[c];
      for (let b = 0; b < m.nBands; b++) {
        const db = (1 - v.t) * noiseDb(m, v.lo.sample, srcTime, c, b)
                 + v.t * noiseDb(m, v.hi.sample, srcTime, c, b);
        power[b] += fade * fade * Math.pow(10, db / 10) * m.bandVar[b] * v.noiseGain[b];
      }
    }
  }

  renderNoise(left, right, at, frames) {
    const m = this.m, direct = this.direct, base = this.clock % FFT, gain = this.param.gain;
    for (let c = 0; c < 2; c++) {
      const out = c ? right : left, pos = this.noisePos[c];
      for (let b = 0; b < m.nBands; b++) {
        const target = Math.sqrt(this.noisePower[c][b]), amp = this.noiseAmp[c][b];
        this.noiseAmp[c][b] = target;
        if (amp < 1e-7 && target < 1e-7) continue;
        const step = (target - amp) / frames, tab = m.noise[b];
        for (let n = 0; n < frames; n++) {
          const x = (amp + step * n) * tab[(pos + n) & (NOISE_LEN - 1)];
          out[at + n] += gain * x;
          direct[base + n] += 0.5 * x;
        }
      }
      this.noisePos[c] = (pos + frames) >>> 0;
    }
  }

  lowpass(v, which, left, right, frames) {                  // transposed direct form II
    for (let c = 0; c < 2; c++) {
      const buf = c ? right : left;
      let z1 = v.z1[which][c], z2 = v.z2[which][c];
      for (let n = 0; n < frames; n++) {
        const x = buf[n], y = v.b0 * x + z1;
        z1 = 2 * v.b0 * x - v.a1 * y + z2;
        z2 = v.b0 * x - v.a2 * y;
        buf[n] = y;
      }
      v.z1[which][c] = z1;
      v.z2[which][c] = z2;
    }
  }

  renderVoice(v, left, right, at, frames) {
    const m = this.m, p = v.prog, l = this.l, r = this.r, rate = m.rate;
    const elapsed = v.age / rate;
    const srcTime = p.start + elapsed * p.ratio;

    while (v.nModes > 0 && p.life[v.nModes - LANES] < elapsed) v.nModes -= LANES;   // died
    if (this.clock < v.spectral + HOP) {                    // the first hops, sample by sample
      this.renderModes(v, frames);
      const ramp = Math.floor(RAMP_S * rate);
      for (let n = 0; n < frames && v.age + n < ramp; n++) {
        const g = (v.age + n) / ramp;
        l[n] *= g;
        r[n] *= g;
      }
      if (v.lowpass) this.lowpass(v, 0, l, r, frames);
      for (let n = 0; n < frames; n++) {                    // fading out as the frames fade in
        const t = this.clock + n - v.spectral;
        if (t < 0) continue;
        const w = 0.5 + 0.5 * Math.cos(PI * t / HOP);
        l[n] *= w;
        r[n] *= w;
      }
    } else {
      l.fill(0);
      r.fill(0);
    }

    // stored hammer transient
    const s = p.sample, a = s.attack;
    let pos = p.start * rate + v.age * p.ratio;
    if (Math.floor(pos) + 1 < s.attackFrames) {
      const al = this.al, ar = this.ar, ag = v.attackGain * this.param.attack;
      al.fill(0);
      ar.fill(0);
      for (let n = 0; n < frames; n++, pos += p.ratio) {
        const i = Math.floor(pos);
        if (i + 1 >= s.attackFrames) break;
        const x = pos - i, j = 2 * i;
        al[n] = ag * (a[j] + x * (a[j + 2] - a[j]));
        ar[n] = ag * (a[j + 1] + x * (a[j + 3] - a[j + 1]));
      }
      if (v.lowpass) this.lowpass(v, 1, al, ar, frames);
      for (let n = 0; n < frames; n++) {
        l[n] += al[n];
        r[n] += ar[n];
      }
    }

    // envelope: dampers, retrigger or stealing, and the end of the recording
    let decay = v.killRate;
    if (!v.keyDown && !this.latched[v.key]) decay += m.damperRate[v.key] * this.param.damper * (1 - pedalHold(this.pedal));
    const next = v.env * Math.exp(-decay * frames / rate);
    const past = srcTime - s.seconds;
    const tail = past <= 0 ? 1 : past < TAIL_S ? 1 - past / TAIL_S : 0;
    const g0 = v.env * v.gain * tail, g1 = next * v.gain * tail;
    this.addNoise(v, srcTime, g1);
    const step = (g1 - g0) / frames, direct = this.direct, base = this.clock % FFT;
    let peak = 0;
    for (let n = 0; n < frames; n++) {
      const g = g0 + step * n, out = g * this.param.gain;
      direct[base + n] += g * 0.5 * (l[n] + r[n]);
      left[at + n] += out * l[n];
      right[at + n] += out * r[n];
      const mag = g * (Math.abs(l[n]) + Math.abs(r[n]));
      if (mag > peak) peak = mag;
    }
    v.env = next;
    v.level = peak + v.frameLevel;
    v.age += frames;
    if (next < 1e-4 || tail <= 0 || (elapsed > 0.2 && v.level < 2e-6)) v.active = false;
  }

  // ---- frames: all voices and strings in one spectrum -----------------------

  // Add a template to the frame's spectrum: scaled by (ar, ai) at its frequency
  // and, conjugated, by (br, bi) at minus its frequency.
  addTemplate(tap, t, bin, ar, ai, br, bi) {
    const yr = this.specRe, yi = this.specIm;
    let u = TAPS + bin, d = TAPS + FFT - bin;
    for (let j = 0; j < TAPS; j++, u++, d--, t += 2) {
      const tr = tap[t], ti = tap[t + 1];
      yr[u] += ar * tr - ai * ti;
      yi[u] += ar * ti + ai * tr;
      yr[d] += br * tr + bi * ti;
      yi[d] += bi * tr - br * ti;
    }
  }

  // A voice's modes into the frame's spectrum. With `strings`, each mode's share
  // of its key's strings' drive is noted, to be taken out again. Then the
  // phasors move on by one hop.
  voiceFrame(v, strings) {
    const m = this.m, p = v.prog, fr = v.fr, fi = v.fi;
    if (this.clock === v.spectral) {                        // the handover from renderModes
      fr.set(v.re);
      fi.set(v.im);
    }
    // the envelope at the frame's centre, assuming the dampers stay as they are
    const rate = m.rate;
    let decay = v.killRate;
    if (!v.keyDown && !this.latched[v.key]) decay += m.damperRate[v.key] * this.param.damper * (1 - pedalHold(this.pedal));
    const past = p.start + (v.age + HOP) / rate * p.ratio - p.sample.seconds;
    const tail = past <= 0 ? 1 : past < TAIL_S ? 1 - past / TAIL_S : 0;
    const g = v.gain * tail * v.env * Math.exp(-decay * HOP / rate);
    const live = Math.min(v.nModes, p.n), pRe = v.pRe, pIm = v.pIm, qRe = v.qRe, qIm = v.qIm;

    if (strings) {
      const b = m.bank[v.key], near = p.near, own = v.key * PARTIALS;
      for (let k = 0; k < b.n; k++)
        for (let j = p.nearStart[k], end = p.nearStart[k + 1]; j < end; j++) {
          const i = p.nearMode[j];
          if (i >= live) continue;
          // w = A u / 2, A = ((1 - i) P + (1 + i) conj Q) / 2 the mode's mono amplitude
          const ar = 0.25 * (pRe[i] + pIm[i] + qRe[i] + qIm[i]);
          const ai = 0.25 * (pIm[i] - pRe[i] + qRe[i] - qIm[i]);
          const ur = g * fr[i], ui = g * fi[i];
          const wr = ar * ur - ai * ui, wi = ar * ui + ai * ur;
          const cr = near[4 * j], ci = near[4 * j + 1], mr = near[4 * j + 2], mi = near[4 * j + 3];
          this.ownRe[own + k] += wr * cr - wi * ci + wr * mr + wi * mi;
          this.ownIm[own + k] += wr * ci + wi * cr + wr * mi - wi * mr;
        }
    }

    const tap = p.tap, bin = p.bin, hr = p.hr, hi = p.hi;
    let level = 0;
    for (let k = 0; k < live; k++) {
      const zr = g * fr[k], zi = g * fi[k];
      const pr = pRe[k], pi = pIm[k], qr = qRe[k], qi = qIm[k];
      this.addTemplate(tap, 2 * TAPS * k, bin[k],
        pr * zr - pi * zi, pr * zi + pi * zr,               // P u
        qr * zr + qi * zi, qi * zr - qr * zi);              // Q conj(u)
      level += (Math.abs(pr) + Math.abs(pi) + Math.abs(qr) + Math.abs(qi)) * (Math.abs(zr) + Math.abs(zi));
      const x = fr[k] * hr[k] - fi[k] * hi[k];
      fi[k] = fr[k] * hi[k] + fi[k] * hr[k];
      fr[k] = x;
    }
    v.frameLevel = 2 * level;
  }

  // One frame of one key's strings. `direct` says whether this key may listen to
  // the voices' direct sound.
  resonateKey(k, open, damping, direct, gain) {
    const b = this.m.bank[k];
    if (!b.n || (open <= 0 && !this.ringing[k])) return;
    const shrink = Math.exp(-damping * HOP / this.m.rate), tap = b.tap, mono = this.mono, heard = this.heard;
    const stateRe = this.resRe[k], stateIm = this.resIm[k];
    let level = 0;
    for (let s = 0; s < b.n; s++) {
      const t = 2 * TAPS * s, x = 2 * (b.bin[s] + TAPS);
      let dr = -this.ownRe[k * PARTIALS + s], di = -this.ownIm[k * PARTIALS + s], hr = 0, hi = 0;
      for (let j = 0; j < 2 * TAPS; j += 2) {               // projections on the string's template
        const tr = tap[t + j], ti = tap[t + j + 1];
        const xr = mono[x + j], xi = mono[x + j + 1], yr = heard[x + j], yi = heard[x + j + 1];
        dr += xr * tr + xi * ti;
        di += xi * tr - xr * ti;
        hr += yr * tr + yi * ti;
        hi += yi * tr - yr * ti;
      }
      if (direct) {
        dr += hr * b.lateRe[s] - hi * b.lateIm[s];
        di += hr * b.lateIm[s] + hi * b.lateRe[s];
      }
      // the string as it was at the frame start goes into the spectrum ...
      const zr = stateRe[s], zi = stateIm[s];
      const pr = 0.5 * gain * b.outL[s], pi = 0.5 * gain * b.outR[s];        // P = Q, real outputs
      this.addTemplate(tap, t, b.bin[s], pr * zr - pi * zi, pr * zi + pi * zr,
        pr * zr + pi * zi, pi * zr - pr * zi);
      // ... and takes this frame's drive
      const sr = shrink * b.hr[s], si = shrink * b.hi[s], c = open * b.couple[s];
      const nr = zr * sr - zi * si + c * dr, ni = zr * si + zi * sr + c * di;
      stateRe[s] = nr;
      stateIm[s] = ni;
      level = Math.max(level, Math.abs(nr) + Math.abs(ni));
    }
    this.ringing[k] = level > QUIET ? 1 : 0;
    if (!this.ringing[k]) {                                 // also keeps denormals out
      stateRe.fill(0);
      stateIm.fill(0);
    }
  }

  fold(y) {                                                 // bins written past either end wrap round
    for (let j = 1; j <= TAPS; j++) {
      y[TAPS + FFT - j] += y[TAPS - j];
      y[TAPS + j - 1] += y[TAPS + FFT + j - 1];
      y[TAPS - j] = y[TAPS + FFT + j - 1] = 0;
    }
  }

  // The next frame: what the strings hear, the voices' modes, the strings, and
  // the inverse FFT into the overlap-add.
  engineFrame() {
    const m = this.m, yr = this.specRe, yi = this.specIm, { bitrev, window, shape } = spectral;
    const target = this.param.resonance >= 0.5 ? Math.max(this.param.resonanceLevel, 0) : 0;
    const strings = target > 0 || this.resGain > 0;

    if (strings) {                              // the direct sound's spectrum, the last FFT samples
      const at = this.clock % FFT;
      for (let n = 0; n < FFT; n++) {
        yr[TAPS + n] = window[n] * this.direct[(at + n) & (FFT - 1)];
        yi[TAPS + n] = 0;
      }
      inverseFft(yr, yi);                       // of a real signal: the conjugate of the FFT
      for (let b = -TAPS; b < FFT / 2 + TAPS; b++) {
        const i = TAPS + bitrev[b & (FFT - 1)];
        this.heard[2 * (b + TAPS)] = yr[i];
        this.heard[2 * (b + TAPS) + 1] = -yi[i];
      }
      this.ownRe.fill(0);
      this.ownIm.fill(0);
      this.young.fill(0);
    }

    yr.fill(0);
    yi.fill(0);
    const young = Math.floor(ATTACK_S * m.rate) + FFT;
    for (const v of this.voices) {
      if (!v.active) continue;
      if (v.age < young) this.young[v.key] = 1;
      if (this.clock >= v.spectral) this.voiceFrame(v, strings);
    }
    this.fold(yr);
    this.fold(yi);

    if (strings) {
      for (let b = -TAPS; b < FFT / 2 + TAPS; b++) {        // mono = (left + right) / 2
        const i = TAPS + (b & (FFT - 1)), j = TAPS + (-b & (FFT - 1));
        const ur = yr[i], ui = yi[i], wr = yr[j], wi = -yi[j];      // Y[b], conj Y[-b]
        this.mono[2 * (b + TAPS)] = 0.25 * (ur + ui + wr - wi);
        this.mono[2 * (b + TAPS) + 1] = 0.25 * (ui - ur + wr + wi);
      }
      const from = this.resGain, most = HOP / (SWITCH_S * m.rate);
      const to = clamp(target, from - most, from + most);
      const hold = pedalHold(this.pedal);
      for (let k = 0; k < KEYS; k++) {
        const damper = m.damperRate[k];
        const up = this.held[k] || this.latched[k];
        const open = up || damper <= 0 ? 1 : hold;
        const damping = up ? 0 : damper * this.param.damper * (1 - hold);
        this.resonateKey(k, open, damping, !this.young[k], to);
      }
      this.fold(yr);
      this.fold(yi);
      this.resGain = to;
      if (to === 0) this.clearResonance();                  // faded out: forget the strings
    }

    inverseFft(yr, yi);
    const [left, right, tailL, tailR] = this.ola;
    for (let n = 0; n < HOP; n++) {                         // overlap-add the middle half
      const a = TAPS + bitrev[HOP + n], b = TAPS + bitrev[2 * HOP + n];
      left[n] = tailL[n] + shape[n] * yr[a];
      right[n] = tailR[n] + shape[n] * yi[a];
      tailL[n] = shape[HOP + n] * yr[b];
      tailR[n] = shape[HOP + n] * yi[b];
    }
  }

  // overwrites left and right (any equal length)
  render(left, right) {
    const frames = left.length, gain = this.param.gain;
    for (let done = 0; done < frames; ) {       // blocks never cross a multiple of BLOCK
      const n = Math.min(frames - done, BLOCK - (this.clock % BLOCK));
      const phase = this.clock % HOP, at = this.clock % FFT;
      if (phase === 0) this.engineFrame();
      const [fl, fr] = this.ola;
      for (let k = 0; k < n; k++) {
        left[done + k] = gain * fl[phase + k];
        right[done + k] = gain * fr[phase + k];
      }
      this.direct.fill(0, at, at + n);
      this.noisePower[0].fill(0);
      this.noisePower[1].fill(0);
      for (const v of this.voices) if (v.active) this.renderVoice(v, left, right, done, n);
      this.renderNoise(left, right, done, n);
      this.clock += n;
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
