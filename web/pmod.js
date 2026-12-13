// pianomodel in JavaScript: a port of engine/pm_model.c, pm_engine.c and
// pm_resonance.c. No browser APIs, so it runs in an AudioWorklet and in node.
// The C engine is the reference; web/test.mjs checks that the two agree.
// The file format is specified in engine/PMOD.md.

const PI = Math.PI;
const KEYS = 128, BLOCK = 64, NOISE_LEN = 32768, SPARE_VOICES = 8, PARTIALS = 24, LANES = 8;
const FSTEP = 60000, STFT_BINS = 513, GAIN_LIMIT_DB = 24;
const ATTACK_S = 0.1, NOISE_FADE_S = 0.06, TAIL_S = 2.0, RAMP_S = 0.002, SWITCH_S = 0.05;
const COUPLING = 0.6, MIN_SIGMA = 0.25, MAX_SIGMA = 8.0, QUIET = 1e-6;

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

// a layer of a key: transposed and at the output rate, modes longest-lived first
function buildProgram(m, s, ratio, start) {
  const keep = [];
  for (let i = 0; i < s.nModes; i++) if (s.freq[i] * ratio < 0.49 * m.rate) keep.push(i);
  const n = keep.length, padded = Math.max(LANES, Math.ceil(n / LANES) * LANES);
  const p = { sample: s, n, padded, ratio, start };      // arrays padded with silent modes
  for (const name of ["cr", "ci", "aLre", "aLim", "aRre", "aRim", "z0re", "z0im", "life", "gainUp", "gainDown"])
    p[name] = new Float32Array(padded);
  keep.forEach((i, j) => {
    const f = s.freq[i] * ratio, sg = s.sigma[i] * ratio;
    const w = 2 * PI * f / m.rate, r = Math.exp(-sg / m.rate);
    p.cr[j] = r * Math.cos(w);
    p.ci[j] = r * Math.sin(w);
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

// the resonators of one key's open strings
function buildBank(m, key) {
  let p = null;
  for (let l = m.nLayers - 2; l >= 0 && !p; l--) p = m.program[key][l];       // a medium-loud layer
  for (let l = 0; l < m.nLayers && !p; l++) p = m.program[key][l];
  const bank = { n: 0, freq: [] };
  for (const name of ["cr", "ci", "in", "outL", "outR"]) bank[name] = new Float32Array(PARTIALS);
  if (!p) return bank;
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
    const r = Math.exp(-clamp(q.sigma, MIN_SIGMA, MAX_SIGMA) / m.rate), w = 2 * PI * q.f / m.rate;
    const k = bank.n++;
    bank.freq.push(q.f);
    bank.cr[k] = r * Math.cos(w);
    bank.ci[k] = r * Math.sin(w);
    bank.in[k] = COUPLING / m.rate * Math.sqrt(q.amp / all[0].amp);
    bank.outL[k] = q.aL / q.amp;
    bank.outR[k] = q.aR / q.amp;
  }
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

export class Engine {
  constructor(model, maxVoices = 64) {
    this.m = model;
    this.maxVoices = maxVoices;
    this.param = { ...DEFAULTS };
    this.pedal = 0;
    this.rng = 0x9e3779b9;
    this.resGain = 1;
    const n = model.maxModes;
    this.voices = Array.from({ length: maxVoices + SPARE_VOICES }, () => ({
      active: false,
      re: new Float64Array(n), im: new Float64Array(n),
      aLre: new Float64Array(n), aLim: new Float64Array(n),
      aRre: new Float64Array(n), aRim: new Float64Array(n),
      noisePos: [0, 0],
      noiseAmp: [new Float64Array(model.nBands), new Float64Array(model.nBands)],
    }));
    this.held = new Uint8Array(KEYS);
    this.hasOwn = new Uint8Array(KEYS);
    this.own = Array.from({ length: KEYS }, () => new Float64Array(BLOCK));
    this.bus = new Float64Array(BLOCK);
    this.resRe = Array.from({ length: KEYS }, () => new Float64Array(PARTIALS));
    this.resIm = Array.from({ length: KEYS }, () => new Float64Array(PARTIALS));
    this.ringing = new Uint8Array(KEYS);
    // scratch buffers, so that rendering does not allocate
    this.l = new Float64Array(BLOCK);
    this.r = new Float64Array(BLOCK);
    this.resL = new Float64Array(BLOCK);
    this.resR = new Float64Array(BLOCK);
    this.drive = new Float64Array(BLOCK);
  }

  setParam(name, value) { this.param[name] = value; }

  random() {
    let x = this.rng;
    x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
    return (this.rng = x >>> 0);
  }

  allocate() {
    let sounding = 0, quietest = null, fading = null, free = null, best = 0, bestFading = 0;
    for (const v of this.voices) {
      if (!v.active) { free = v; continue; }
      if (v.stolen) {
        if (!fading || v.level < bestFading) { fading = v; bestFading = v.level; }
        continue;
      }
      sounding++;
      const score = v.level * (v.keyDown ? 1 : 0.25);       // prefer released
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
    v.noisePos[0] = this.random();
    v.noisePos[1] = this.random();
    v.noiseAmp[0].fill(0);
    v.noiseAmp[1].fill(0);

    // the SFZ low-passes its softest layer; open the filter gradually
    v.lowpass = !m.recordedDynamics && velocity < m.centre[0];
    if (v.lowpass) {
      const x = clamp((velocity - 30) / (m.centre[0] - 30), 0, 1);
      const fc = Math.min(1000 * Math.pow(16, x), 0.45 * m.rate);
      const w0 = 2 * PI * fc / m.rate, alpha = Math.sin(w0) / Math.SQRT2, a0 = 1 + alpha;
      v.b0 = (1 - Math.cos(w0)) / 2 / a0;
      v.a1 = -2 * Math.cos(w0) / a0;
      v.a2 = (1 - alpha) / a0;
      v.z1 = [0, 0];
      v.z2 = [0, 0];
    }
  }

  noteOff(key) {
    if (key >= 0 && key < KEYS) this.held[key] = 0;
    for (const v of this.voices) if (v.active && v.key === key) v.keyDown = false;
  }

  sustain(amount) { this.pedal = clamp(amount, 0, 1); }

  allNotesOff() {
    this.pedal = 0;
    this.held.fill(0);
    for (const v of this.voices) v.keyDown = false;
  }

  reset() {
    this.pedal = 0;
    this.held.fill(0);
    for (const v of this.voices) v.active = false;
    this.clearResonance();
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

  addNoise(v, srcTime, frames) {
    const m = this.m;
    let fade = 1;
    if (srcTime < NOISE_FADE_S) fade = 0;
    else if (srcTime < ATTACK_S) fade = Math.sin(PI / 2 * (srcTime - NOISE_FADE_S) / (ATTACK_S - NOISE_FADE_S));
    const past = srcTime - v.prog.sample.seconds;
    if (past > 0) fade *= past < 1 ? 1 - past : 0;          // the floor must not drone on
    fade *= this.param.noise;

    for (let c = 0; c < 2; c++) {
      const out = c ? this.r : this.l, pos = v.noisePos[c];
      for (let b = 0; b < m.nBands; b++) {
        const db = (1 - v.t) * noiseDb(m, v.lo.sample, srcTime, c, b)
                 + v.t * noiseDb(m, v.hi.sample, srcTime, c, b);
        const target = fade * Math.sqrt(Math.pow(10, db / 10) * m.bandVar[b]);
        const amp = v.noiseAmp[c][b];
        v.noiseAmp[c][b] = target;
        if (amp < 1e-7 && target < 1e-7) continue;
        const step = (target - amp) / frames, tab = m.noise[b];
        for (let n = 0; n < frames; n++) out[n] += (amp + step * n) * tab[(pos + n) & (NOISE_LEN - 1)];
      }
      v.noisePos[c] = (pos + frames) >>> 0;
    }
  }

  renderVoice(v, left, right, at, frames) {
    const m = this.m, p = v.prog, l = this.l, r = this.r, rate = m.rate;
    const elapsed = v.age / rate;
    const srcTime = p.start + elapsed * p.ratio;

    while (v.nModes > 0 && p.life[v.nModes - LANES] < elapsed) v.nModes -= LANES;   // died
    this.renderModes(v, frames);

    const ramp = Math.floor(RAMP_S * rate);
    for (let n = 0; n < frames && v.age + n < ramp; n++) {
      const g = (v.age + n) / ramp;
      l[n] *= g;
      r[n] *= g;
    }

    // stored hammer transient
    const s = p.sample, a = s.attack, ag = v.attackGain * this.param.attack;
    let pos = p.start * rate + v.age * p.ratio;
    for (let n = 0; n < frames; n++, pos += p.ratio) {
      const i = Math.floor(pos);
      if (i + 1 >= s.attackFrames) break;
      const x = pos - i, j = 2 * i;
      l[n] += ag * (a[j] + x * (a[j + 2] - a[j]));
      r[n] += ag * (a[j + 1] + x * (a[j + 3] - a[j + 1]));
    }

    this.addNoise(v, srcTime, frames);

    if (v.lowpass)                                          // transposed direct form II
      for (let c = 0; c < 2; c++) {
        const buf = c ? r : l;
        let z1 = v.z1[c], z2 = v.z2[c];
        for (let n = 0; n < frames; n++) {
          const x = buf[n], y = v.b0 * x + z1;
          z1 = 2 * v.b0 * x - v.a1 * y + z2;
          z2 = v.b0 * x - v.a2 * y;
          buf[n] = y;
        }
        v.z1[c] = z1;
        v.z2[c] = z2;
      }

    // envelope: dampers, retrigger or stealing, and the end of the recording
    let decay = v.killRate;
    if (!v.keyDown) decay += m.damperRate[v.key] * this.param.damper * (1 - pedalHold(this.pedal));
    const next = v.env * Math.exp(-decay * frames / rate);
    const past = srcTime - s.seconds;
    const tail = past <= 0 ? 1 : past < TAIL_S ? 1 - past / TAIL_S : 0;
    const g0 = v.env * v.gain * tail, g1 = next * v.gain * tail;
    const step = (g1 - g0) / frames, own = this.own[v.key];
    let peak = 0;
    if (!this.hasOwn[v.key]) {
      own.fill(0);
      this.hasOwn[v.key] = 1;
    }
    for (let n = 0; n < frames; n++) {
      const g = g0 + step * n, out = g * this.param.gain;
      const mono = g * 0.5 * (l[n] + r[n]);
      own[n] += mono;
      this.bus[n] += mono;
      left[at + n] += out * l[n];
      right[at + n] += out * r[n];
      const mag = g * (Math.abs(l[n]) + Math.abs(r[n]));
      if (mag > peak) peak = mag;
    }
    v.env = next;
    v.level = peak;
    v.age += frames;
    if (next < 1e-4 || tail <= 0 || (elapsed > 0.2 && peak < 2e-6)) v.active = false;
  }

  resonateKey(key, drive, open, damping, frames) {
    const b = this.m.bank[key];
    if (!b.n || (open <= 0 && !this.ringing[key])) return;
    const shrink = Math.exp(-damping / this.m.rate), accL = this.resL, accR = this.resR;
    const used = Math.ceil(b.n / LANES) * LANES;
    let level = 0;
    const stateRe = this.resRe[key], stateIm = this.resIm[key];
    for (let k = 0; k < used; k += 4) {                     // four at a time, as above
      let re0 = stateRe[k], im0 = stateIm[k];
      const c0 = shrink * b.cr[k], s0 = shrink * b.ci[k], u0 = b.in[k] * open;
      const p0 = b.outL[k], q0 = b.outR[k];
      let re1 = stateRe[k + 1], im1 = stateIm[k + 1];
      const c1 = shrink * b.cr[k + 1], s1 = shrink * b.ci[k + 1], u1 = b.in[k + 1] * open;
      const p1 = b.outL[k + 1], q1 = b.outR[k + 1];
      let re2 = stateRe[k + 2], im2 = stateIm[k + 2];
      const c2 = shrink * b.cr[k + 2], s2 = shrink * b.ci[k + 2], u2 = b.in[k + 2] * open;
      const p2 = b.outL[k + 2], q2 = b.outR[k + 2];
      let re3 = stateRe[k + 3], im3 = stateIm[k + 3];
      const c3 = shrink * b.cr[k + 3], s3 = shrink * b.ci[k + 3], u3 = b.in[k + 3] * open;
      const p3 = b.outL[k + 3], q3 = b.outR[k + 3];
      for (let n = 0; n < frames; n++) {
        const d = drive[n];
        const x0 = re0 * c0 - im0 * s0 + u0 * d;
        im0 = re0 * s0 + im0 * c0;
        re0 = x0;
        const x1 = re1 * c1 - im1 * s1 + u1 * d;
        im1 = re1 * s1 + im1 * c1;
        re1 = x1;
        const x2 = re2 * c2 - im2 * s2 + u2 * d;
        im2 = re2 * s2 + im2 * c2;
        re2 = x2;
        const x3 = re3 * c3 - im3 * s3 + u3 * d;
        im3 = re3 * s3 + im3 * c3;
        re3 = x3;
        accL[n] += p0 * x0 + p1 * x1 + p2 * x2 + p3 * x3;
        accR[n] += q0 * x0 + q1 * x1 + q2 * x2 + q3 * x3;
      }
      stateRe[k] = re0;
      stateIm[k] = im0;
      level = Math.max(level, Math.abs(re0) + Math.abs(im0));
      stateRe[k + 1] = re1;
      stateIm[k + 1] = im1;
      level = Math.max(level, Math.abs(re1) + Math.abs(im1));
      stateRe[k + 2] = re2;
      stateIm[k + 2] = im2;
      level = Math.max(level, Math.abs(re2) + Math.abs(im2));
      stateRe[k + 3] = re3;
      stateIm[k + 3] = im3;
      level = Math.max(level, Math.abs(re3) + Math.abs(im3));
    }
    this.ringing[key] = level > QUIET ? 1 : 0;
    if (!this.ringing[key]) {
      this.resRe[key].fill(0);
      this.resIm[key].fill(0);
    }
  }

  renderResonance(left, right, at, frames) {
    const m = this.m;
    const target = this.param.resonance >= 0.5 ? Math.max(this.param.resonanceLevel, 0) : 0;
    const from = this.resGain;
    if (from === 0 && target === 0) return;                 // off: costs nothing
    const most = frames / (SWITCH_S * m.rate);
    const to = clamp(target, from - most, from + most);
    this.resGain = to;

    this.resL.fill(0);
    this.resR.fill(0);
    const hold = pedalHold(this.pedal);
    for (let k = 0; k < KEYS; k++) {
      const damper = m.damperRate[k];
      const open = this.held[k] || damper <= 0 ? 1 : hold;
      const damping = this.held[k] ? 0 : damper * this.param.damper * (1 - hold);
      let x = this.bus;
      if (this.hasOwn[k]) {                                 // a string does not drive itself
        for (let n = 0; n < frames; n++) this.drive[n] = this.bus[n] - this.own[k][n];
        x = this.drive;
      }
      this.resonateKey(k, x, open, damping, frames);
    }
    const step = (to - from) / frames, gain = this.param.gain;
    for (let n = 0; n < frames; n++) {
      const g = (from + step * n) * gain;
      left[at + n] += g * this.resL[n];
      right[at + n] += g * this.resR[n];
    }
    if (to === 0) this.clearResonance();
  }

  // overwrites left and right (any equal length)
  render(left, right) {
    const frames = left.length;
    left.fill(0);
    right.fill(0);
    for (let done = 0; done < frames; ) {
      const n = Math.min(frames - done, BLOCK);
      this.bus.fill(0);
      this.hasOwn.fill(0);
      for (const v of this.voices) if (v.active) this.renderVoice(v, left, right, done, n);
      this.renderResonance(left, right, done, n);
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
      else if (a === 123) this.allNotesOff();
      else if (a === 120) this.reset();
    }
  }
}
