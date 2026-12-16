// Reads a .tpm file (tiny/TPM.md) and gives back an ordinary .pmod (engine/PMOD.md), plus the
// Opus packets of every sample. A port of unpack() in tiny/tpm.py and of rangecoder.py's decoder.
// No browser APIs: runs in a page, a worker or node.

const ONE = 2048, MOVE = 5, TOP = 1 << 24, LEN = 24, TOPBITS = 2;
const FRAME_UNIT = 1024, FSTEP = 60000;

class Decoder {
  constructor(bytes) {
    this.d = bytes; this.p = 0; this.range = 0xffffffff; this.code = 0;
    for (let i = 0; i < 4; i++) this.code = ((this.code << 8) | this.byte()) >>> 0;
  }
  byte() { return this.p < this.d.length ? this.d[this.p++] : (this.p++, 0); }
  norm() {
    while (this.range < TOP) {
      this.range = (this.range << 8) >>> 0;
      this.code = ((this.code << 8) | this.byte()) >>> 0;
    }
  }
  bit(probs, i) {
    const p = probs[i], bound = (this.range >>> 11) * p;
    let b;
    if (this.code < bound) { this.range = bound; probs[i] = p + ((ONE - p) >> MOVE); b = 0; }
    else { this.code -= bound; this.range -= bound; probs[i] = p - (p >> MOVE); b = 1; }
    this.norm();
    return b;
  }
  direct(n) {
    let v = 0;
    for (let i = 0; i < n; i++) {
      this.range >>>= 1;
      let b = 0;
      if (this.code >= this.range) { this.code -= this.range; b = 1; }
      v = v * 2 + b;
      this.norm();
    }
    return v;
  }
}

class Uint {
  constructor(contexts = 1) {
    this.len = new Array(LEN * contexts).fill(ONE / 2);
    this.mant = new Array(LEN * 4 * contexts).fill(ONE / 2);
  }
  get(dec, ctx = 0) {
    let nb = 0;
    while (nb < LEN - 1 && dec.bit(this.len, ctx * LEN + nb)) nb++;
    let x = 1, node = 1;
    for (let k = nb - 1; k >= 0; k--) {
      let b;
      if (nb - 1 - k < TOPBITS) {
        b = dec.bit(this.mant, (ctx * LEN + nb) * 4 + node);
        if (node < 2) node = node * 2 + b;
        node = Math.min(node, 3);
      } else b = dec.direct(1);
      x = x * 2 + b;
    }
    return x - 1;
  }
}

const unzig = (u) => (u % 2 === 0 ? u / 2 : -((u + 1) / 2));
const bl = (v) => Math.min(v === 0 ? 0 : 32 - Math.clz32(v), 15);
const scrambled = (i) => (i * 97 + 53) & 255;

function models() {
  return {
    df: new Uint(16), ds: new Uint(8), da: new Uint(8), dd: new Uint(1), pd: new Uint(1), nm: new Uint(1),
    top: new Uint(1), fr: new Uint(1), nz0: new Uint(2), nzt: new Uint(3), nzr: new Uint(2),
    ascale: new Uint(1), a48: new Uint(1), pre: new Uint(1), plen: new Uint(4), level: new Uint(1), nt: new Uint(1),
    reg: Array.from({ length: 8 }, () => new Uint(1)), flag: [ONE / 2],
  };
}

function regions(dec, M) {
  const n = M.reg[0].get(dec), out = [];
  let prev = { lo: 0, sample: -1, damper: 0 };
  for (let i = 0; i < n; i++) {
    const g = { layer: M.reg[1].get(dec) };
    g.lo = prev.lo + unzig(M.reg[2].get(dec));
    g.hi = g.lo + M.reg[3].get(dec);
    g.kc = g.lo + unzig(M.reg[4].get(dec));
    g.sample = prev.sample + 1 + unzig(M.reg[5].get(dec));
    g.offset = M.reg[6].get(dec);
    g.damper = prev.damper;
    if (dec.bit(M.flag, 0)) {
      const u = dec.direct(32), v = new DataView(new ArrayBuffer(4));
      v.setUint32(0, u); g.damper = v.getFloat32(0);
    }
    out.push(g); prev = g;
  }
  return out;
}

const clip = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);

function sample(dec, M, o, nb, version) {
  const n = M.nm.get(dec), s = { nt: M.nt.get(dec) };
  s.frames = M.fr.get(dec) * FRAME_UNIT;
  s.level = version === 2 ? 10 ** (unzig(M.level.get(dec)) / 4 / 20) : 1;
  const top = n ? M.top.get(dec) : 0;
  const q = { fq: new Int32Array(n), sq: new Int32Array(n), dl: new Int32Array(n), dr: new Int32Array(n),
              pl: new Int32Array(n), pr: new Int32Array(n) };
  let pf = 0, ps = 0, pa = 0, dfl = 0;
  const weakAt = [];
  for (let i = 0; i < n; i++) {
    const d = M.df.get(dec, Math.min(dfl, 15)); pf += d; q.fq[i] = pf;
    const c = Math.min(bl(d), 7);
    ps += unzig(M.ds.get(dec, c)); q.sq[i] = ps;
    pa += unzig(M.da.get(dec, c)); q.dl[i] = pa;
    q.dr[i] = pa + unzig(M.dd.get(dec));
    dfl = bl(d);
    const weak = Math.max(q.dl[i], q.dr[i]) * o.aq < top * o.aq - 2 * o.weakDb;
    weakAt.push(weak);
    const bits = weak ? o.pweak : o.pbits;
    if (bits) {
      const m = 1 << bits;
      q.pl[i] = dec.direct(bits);
      q.pr[i] = (((q.pl[i] + unzig(M.pd.get(dec))) % m) + m) % m;
    }
  }
  // noise, predicted from the coarse values
  const coarse = new Int32Array(s.nt * 2 * nb), at = (t, c, b) => t * 2 * nb + c * nb + b;
  for (let t = 0; t < s.nt; t++) for (let b = 0; b < nb; b++) {
    const pred = t ? coarse[at(t - 1, 0, b)] : (b ? coarse[at(0, 0, b - 1)] : 0);
    coarse[at(t, 0, b)] = pred + unzig((t ? M.nzt : M.nz0).get(dec, t ? Math.min(b, 2) : (b > 0 ? 1 : 0)));
    coarse[at(t, 1, b)] = coarse[at(t, 0, b)] + unzig(M.nzr.get(dec, t > 0 ? 1 : 0));
  }
  s.noise = Int8Array.from(coarse, (v) => clip(v * o.nq, -128, 127));
  const scaleQ = M.ascale.get(dec);
  s.scale = 10 ** (scaleQ * o.scaleDb / 20);
  s.a48 = M.a48.get(dec);
  s.preskip = unzig(M.pre.get(dec)) + 312;
  const npk = Math.ceil((s.a48 + s.preskip) / 960);
  s.lens = Array.from({ length: npk }, (_, k) => M.plen.get(dec, Math.min(k, 3)));
  // the numbers the .pmod holds
  const f = new Array(n), dlc = new Array(n), drc = new Array(n), scc = new Array(n), plc = new Array(n), prc = new Array(n);
  for (let i = 0; i < n; i++) {
    f[i] = q.fq[i] * o.fq;
    scc[i] = clip(q.sq[i] * o.sq + 128, 0, 255);
    dlc[i] = clip(q.dl[i] * o.aq, 0, 255); drc[i] = clip(q.dr[i] * o.aq, 0, 255);
    const bits = weakAt[i] ? o.pweak : o.pbits;
    plc[i] = bits ? Math.round(q.pl[i] * 256 / (1 << bits)) % 256 : scrambled(i);
    prc[i] = bits ? Math.round(q.pr[i] * 256 / (1 << bits)) % 256 : scrambled(i + 131);
  }
  // longest audible first, as the engine likes it
  const life = (i) => ((Math.max(dlc[i], drc[i]) * 0.5 - 115) + 100) / Math.exp((scc[i] - 128) * 0.05);
  s.order = Array.from({ length: n }, (_, i) => i).sort((a, b) => life(b) - life(a));
  s.modes = { f, sc: scc, dl: dlc, pl: plc, dr: drc, pr: prc };
  return s;
}

// A .tpm in, { pmod: ArrayBuffer, samples: [{ packets }] } out.
export function unpack(buffer) {
  const bytes = new Uint8Array(buffer), v = new DataView(buffer);
  if (String.fromCharCode(...bytes.subarray(0, 4)) !== "TPM1") throw new Error("not a tpm file");
  const version = v.getUint8(4), rate = v.getUint16(6, true);
  const nl = v.getUint8(8), nt = v.getUint8(9), nb = v.getUint8(10);
  const o = { fq: v.getUint8(11), aq: v.getUint8(12), sq: v.getUint8(13), pbits: v.getUint8(14), pweak: v.getUint8(15) };
  const ns = v.getUint16(16, true);
  o.nq = v.getUint8(18); o.weakDb = v.getUint8(19); o.scaleDb = v.getUint8(20) / 10;
  const streamLen = v.getUint32(25, true);
  let pos = 29;
  const floats = (n) => { const a = Array.from({ length: n }, (_, i) => v.getFloat32(pos + 4 * i, true)); pos += 4 * n; return a; };
  const centre = version === 1 ? floats(nl) : [], times = floats(nt), bands = floats(nb + 1);
  const dec = new Decoder(bytes.subarray(pos, pos + streamLen));
  let blob = pos + streamLen;
  const M = models();
  const regs = regions(dec, M);
  const samples = [];
  for (let i = 0; i < ns; i++) samples.push(sample(dec, M, o, nb, version));
  for (const s of samples) {
    s.packets = s.lens.map((ln) => { const p = bytes.subarray(blob, blob + ln); blob += ln; return p; });
  }
  if (blob !== bytes.length) throw new Error("damaged tpm file");

  // ---- write the .pmod
  let size = 32 + 4 * centre.length + 4 * nt + 4 * (nb + 1) + 12 * regs.length;
  for (const s of samples) {
    size += 12 + (version === 2 ? 4 : 0) + 8 * s.order.length + s.noise.length + 12;
    for (const p of s.packets) size += 2 + p.length;
  }
  const out = new ArrayBuffer(size), w = new DataView(out), ob = new Uint8Array(out);
  let q = 0;
  const u8 = (x) => w.setUint8(q++, x), u16 = (x) => { w.setUint16(q, x, true); q += 2; };
  const u32 = (x) => { w.setUint32(q, x, true); q += 4; }, f32 = (x) => { w.setFloat32(q, x, true); q += 4; };
  ob.set([0x50, 0x4d, 0x4f, 0x44], 0); q = 4;
  u32(version); f32(rate); u32(nl); u32(nt); u32(nb); u32(ns); u32(regs.length);
  centre.forEach(f32); times.forEach(f32); bands.forEach(f32);
  for (const g of regs) { u8(g.layer); u8(g.lo); u8(g.hi); u8(g.kc); u16(g.sample); u16(g.offset); f32(g.damper); }
  for (const s of samples) {
    u32(s.order.length); u32(s.frames); u8(s.nt); u8(0); u8(0); u8(0);
    if (version === 2) f32(s.level);
    const m = s.modes;
    for (const i of s.order) {
      const fc = m.f[i];
      u8(fc & 255); u8((fc >> 8) & 255); u8((fc >> 16) & 255);
      u8(m.sc[i]); u8(m.dl[i]); u8(m.pl[i]); u8(m.dr[i]); u8(m.pr[i]);
    }
    ob.set(new Uint8Array(s.noise.buffer), q); q += s.noise.length;
    f32(s.scale); u32(s.a48); u16(s.preskip); u16(s.packets.length);
    for (const p of s.packets) { u16(p.length); ob.set(p, q); q += p.length; }
  }
  return { pmod: out, samples: samples.map((s) => ({ packets: s.packets })) };
}
