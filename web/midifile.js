// Reads a standard MIDI file: the channel messages of all tracks, tempo applied.
// Returns [[seconds, status, a, b], ...] in playing order.
export function parseMidi(buffer) {
  const d = new Uint8Array(buffer), view = new DataView(buffer);
  const tag = (at) => String.fromCharCode(...d.subarray(at, at + 4));
  if (d.length < 14 || tag(0) !== "MThd") throw new Error("not a MIDI file");
  const division = view.getUint16(12);
  const smpte = division & 0x8000;
  const raw = [];                       // [tick, order, status, a, b]; status 0 = tempo
  for (let at = 8 + view.getUint32(4), order = 0; at + 8 <= d.length; ) {
    const end = Math.min(d.length, at + 8 + view.getUint32(at + 4));
    const isTrack = tag(at) === "MTrk";
    let p = at + 8, tick = 0, status = 0;
    at = end;
    if (!isTrack) continue;
    const number = () => {
      let v = 0, b;
      do { b = d[p++]; v = v * 128 + (b & 127); } while (b & 128 && p < end);
      return v;
    };
    while (p < end) {
      tick += number();
      if (d[p] & 128) status = d[p++];
      if (status === 0xff) {
        const kind = d[p++], length = number();
        if (kind === 0x51) raw.push([tick, order++, 0, (d[p] << 16) | (d[p + 1] << 8) | d[p + 2], 0]);
        p += length;
      } else if (status === 0xf0 || status === 0xf7) {
        p += number();
      } else if (status >= 0x80 && status < 0xf0) {
        const two = status >> 4 !== 12 && status >> 4 !== 13;
        raw.push([tick, order++, status, d[p], two ? d[p + 1] : 0]);
        p += two ? 2 : 1;
      } else {
        throw new Error("broken MIDI file");
      }
    }
  }
  raw.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const events = [];
  let seconds = 0, last = 0, tempo = 500000;
  const perTick = () => (smpte ? 1 / ((256 - (division >> 8)) * (division & 255)) : tempo / 1e6 / division);
  for (const [tick, , status, a, b] of raw) {
    seconds += (tick - last) * perTick();
    last = tick;
    if (status === 0) tempo = a;
    else events.push([seconds, status, a, b]);
  }
  return events;
}

// Where the playing starts again after at least `quiet` seconds with no key held: a
// guess at where movements or pieces of a set begin. The first note is the first entry.
export function startsAfterPauses(events, quiet = 2) {
  const held = new Set(), starts = [];
  let since = -Infinity;                // when the last key was let go
  for (const [t, status, a, b] of events) {
    const type = status >> 4;
    if (type === 9 && b > 0) {
      if (!held.size && t - since >= quiet) starts.push(t);
      held.add(a);
    } else if ((type === 8 || type === 9) && held.delete(a) && !held.size) {
      since = t;
    }
  }
  return starts;
}
