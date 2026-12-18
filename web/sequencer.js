// Plays a list of MIDI events into an engine, each on its own sample. It lives on
// the audio thread, so the timing does not depend on the page.

const PEDALS = [64, 66, 67];
const AFTER_S = 4;              // let the last notes ring before stopping

export class Sequencer {
  constructor(rate) {
    this.rate = rate;
    this.events = new Float64Array(0);      // seconds, status, a, b of each in turn
    this.count = 0;
    this.length = 0;
    this.playing = false;
    this.clock = 0;             // position in samples (of the recording, not of the output)
    this.speed = 1;             // recording seconds per output second; the notes themselves are not changed
    this.next = 0;              // first event not yet sent
    this.sent = [];             // events sent since `take`
    this.frame = 0;             // output frame now being rendered
  }

  get seconds() { return this.clock / this.rate; }

  load(engine, events) {
    this.stop(engine);
    this.events = events;
    this.count = events.length / 4;
    this.length = this.count ? events[events.length - 4] + AFTER_S : 0;
  }

  // the dampers as they stand at the current position (notes already held are not replayed)
  restore(engine) {
    if (!engine || !this.playing) return;
    const value = new Map();
    for (let i = 0; i < this.next; i++) {
      const [status, a, b] = this.data(i);
      if (status >> 4 === 11 && PEDALS.includes(a)) value.set(a, b);
    }
    for (const cc of [64, 67])
      if (value.has(cc)) this.send(engine, [0xb0, cc, value.get(cc)]);
  }

  // `at` is the output frame the event sounds on, for the keyboard shown
  send(engine, data, at = this.frame) {
    engine.midi(data);
    this.sent.push([data[0], data[1], data[2], at]);
  }

  // let go of everything the recording is holding
  release(engine) {
    engine?.allNotesOff();
    this.sent.push([0xb0, 123, 0, this.frame]);
  }

  play(engine) {
    if (this.playing || !this.count) return;
    if (this.seconds >= this.length) this.seek(engine, 0);
    this.playing = true;
    this.restore(engine);
  }

  pause(engine) {
    if (!this.playing) return;
    this.playing = false;
    this.release(engine);
  }

  stop(engine) {
    this.pause(engine);
    this.clock = this.next = 0;
  }

  seek(engine, seconds) {
    this.release(engine);
    this.clock = Math.round(Math.max(0, Math.min(seconds, this.length)) * this.rate);
    let lo = 0, hi = this.count;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.due(mid) < this.clock) lo = mid + 1;
      else hi = mid;
    }
    this.next = lo;
    this.restore(engine);
  }

  due(i) { return Math.round(this.events[4 * i] * this.rate); }
  data(i) { return this.events.subarray(4 * i + 1, 4 * i + 4); }

  take() {
    const sent = this.sent;
    this.sent = [];
    return sent;
  }

  render(engine, left, right, frame = 0) {
    for (let done = 0; done < left.length; ) {
      let n = left.length - done;
      this.frame = frame + done;
      if (this.playing) {
        while (this.next < this.count && this.due(this.next) <= this.clock)
          this.send(engine, this.data(this.next++));
        if (this.next < this.count) n = Math.min(n, Math.max(1, Math.ceil((this.due(this.next) - this.clock) / this.speed)));
      }
      engine.render(left.subarray(done, done + n), right.subarray(done, done + n));
      done += n;
      this.frame = frame + done;
      if (this.playing) {
        this.clock += n * this.speed;
        if (this.seconds >= this.length) this.pause(engine);
      }
    }
  }
}
