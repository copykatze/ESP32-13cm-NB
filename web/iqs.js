// IQS stream of the ESP-SDR firmware on the ESP32-S3 (zodoczi/esp-sdr, docs/iq-stream.md), written from the protocol description;
// the ESP32-C5 NB transceiver (c5nb) streams the same frames from its own front end (PROFILES.c5).
// Text commands end in "\n"; replies are text lines; after "IQS ..." binary frames follow until "IQSEND ...".
// Frame: "IQS1", u32 sequence, u64 sample index, u16 samples, u8 bits, u8 flags, u16 decimation, u8 gain, u8 shift,
// interleaved I, Q (int8 / int16 LE / 4-bit nibbles), u32 CRC32 (zlib) of header and payload. No DOM here: also used by Node tests.

export const RING_HZ = 16e6;
export const PLL_STEP = 30e6 / 65536;          // the PLL rounds the LO down to this step (as the C3 does)
/** The receivers: the rate the stream's filter starts from (mode 2: the LO ringHz / 4 below the centre), the PLL's step, the
 *  decimations the firmware takes. The C5 reads its IQ estimator at 500 kS/s and takes kHz, which its PLL rounds down to
 *  1 MHz / 8192 = 122.07 Hz (measured 2026-12-10). */
export const PROFILES = {
  s3: { name: "S3", ringHz: RING_HZ, pllStep: PLL_STEP, decims: [64, 128, 256, 512, 1024], gainMax: 82 },
  c5: { name: "C5", ringHz: 500e3, pllStep: 1e6 / 8192, decims: [8], gainMax: 89 },
};

/** The frequency the PLL settles on for a request of fHz. */
export function pllActual(fHz, prof = PROFILES.s3) {
  return Math.floor(fHz / prof.pllStep + 1e-9) * prof.pllStep;
}

/** Tuning for a centre frequency: mode 2 (fs/4 rotation) with the LO ringHz / 4 below (S3: 4 MHz, C5: 125 kHz), in whole kHz. */
export function tuning(centerHz, prof = PROFILES.s3) {
  const loKhz = Math.round((centerHz - prof.ringHz / 4) / 1e3);
  return { mhz: Math.floor(loKhz / 1000), fofsKhz: loKhz % 1000, centerHz: pllActual(loKhz * 1e3, prof) + prof.ringHz / 4 };
}

/** The transmitter's NCO (carrier - LO, Hz; the C3 and the C5 take CW SET NCO). On the QO-100 NB uplink (2400.000-2400.500 MHz)
 *  the LO goes below the transponder, LO = QO_LO_HZ: the LO leakage (no DC calibration without the S3) and the I/Q image
 *  (LO - NCO) then fall outside it, and the NCO stays 250-750 kHz (the firmware takes up to 900 kHz). Elsewhere 20 kHz as ever. */
export const QO_LO_HZ = 2399.75e6, NCO_DEFAULT = 20000;
/** QO-100 NB: downlink = uplink + QO_SHIFT_HZ (10489.5-10490.0 MHz down for 2400.0-2400.5 up). */
export const QO_SHIFT_HZ = 8089.5e6;
export function ncoFor(fHz, qo) { return qo ? Math.round(fHz - QO_LO_HZ) : NCO_DEFAULT; }
/** Why an emission from f0 to f1 (Hz) may not go to the QO-100 NB uplink, or "" when it may: the beacons' slots are left free
 *  (10489.500-.505 and 10489.995-10490.000 at the edges, the PSK beacon 10489.745-.755 = uplink 2400.245-2400.255). */
export function qoRefuse(f0, f1 = f0) {
  if (f0 < 2400.005e6 || f1 > 2400.495e6) return "outside 2400.005-2400.495 MHz (the transponder less its beacons' edges)";
  if (f1 > 2400.245e6 && f0 < 2400.255e6) return "on the PSK beacon's slot 2400.245-2400.255 MHz (10489.750 down)";
  return "";
}
/** The highest AMP on the QO-100 uplink. Both chips put a spur on 2400.000 MHz (the lower beacon's spot) whatever F and the LO,
 *  growing about twice as fast as the carrier (tinySA, F 2400.300, 2026-12-14): the C3 -48 dBc at AMP 20 (-30 at 100), the C5
 *  -50 dBc at AMP 30 (-44.5 at 100). More power comes from an external PA. */
export const QO_AMP_MAX = { c3: 20, c5: 30 };
/** Why AMP amp may not go to the QO-100 uplink from the C3 (c5 false) or the C5, or "" when it may. */
export function qoAmpRefuse(amp, c5) {
  const max = QO_AMP_MAX[c5 ? "c5" : "c3"];
  return amp > max ? `AMP ${amp} is above ${max} for the ${c5 ? "C5" : "C3"} (its spur on 2400.000 MHz, the lower beacon, ` +
    `grows faster than the carrier; more power from an external PA)` : "";
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(u8, start = 0, end = u8.length) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ u8[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const MAGIC = [0x49, 0x51, 0x53, 0x31];       // "IQS1"

/**
 * Splits the byte stream into text lines and IQS frames.
 * onLine(text): a text line (without "\r\n"); onSamples(iq, index, frame): iq is a Float32Array of interleaved I, Q, already
 * conjugated (RF up = frequency up), in counts of the frame's bit depth.
 */
export class IqsParser {
  /** onFill(fill, underruns): the C5's SSB fill reports (0xB7 fill_lo fill_hi underruns between lines); null: none expected */
  constructor(onLine, onSamples, onFill = null) {
    this.onLine = onLine;
    this.onSamples = onSamples;
    this.onFill = onFill;
    this.buf = new Uint8Array(1 << 16);
    this.len = 0;
    this.reset();
  }

  reset() {
    this.expect = null;
    this.stats = { frames: 0, samples: 0, crcBad: 0, gaps: 0, gapSamples: 0, flagged: 0 };
  }

  push(chunk) {
    if (this.len + chunk.length > this.buf.length) {
      const nb = new Uint8Array(Math.max(this.buf.length * 2, this.len + chunk.length));
      nb.set(this.buf.subarray(0, this.len));
      this.buf = nb;
    }
    this.buf.set(chunk, this.len);
    this.len += chunk.length;
    let p = 0;
    const b = this.buf;
    for (;;) {
      if (this.onFill && b[p] === 0xb7 && p < this.len) {          // a fill report of the C5's SSB stream
        if (this.len - p < 4) break;
        this.onFill(b[p + 1] | b[p + 2] << 8, b[p + 3]);
        p += 4;
        continue;
      }
      if (this.len - p >= 4 && b[p] === MAGIC[0] && b[p + 1] === MAGIC[1] && b[p + 2] === MAGIC[2] && b[p + 3] === MAGIC[3]) {
        if (this.len - p < 24) break;
        const dv = new DataView(b.buffer, b.byteOffset + p);
        const n = dv.getUint16(16, true), bits = b[p + 18], flags = b[p + 19];
        const plen = (n * 2 * bits) >> 3;
        if (![4, 8, 16].includes(bits) || plen > 1024) { p += 4; continue; }
        if (this.len - p < 24 + plen + 4) break;
        if (crc32(b, p, p + 24 + plen) !== dv.getUint32(24 + plen, true)) { this.stats.crcBad++; p += 4; continue; }
        const index = Number(dv.getBigUint64(8, true));
        if (this.expect !== null && index > this.expect) { this.stats.gaps++; this.stats.gapSamples += index - this.expect; }
        if (this.expect === null || index >= this.expect) {
          this.stats.flagged += flags !== 0;
          this.stats.frames++;
          this.stats.samples += n;
          this.expect = index + n;
          this.onSamples(unpack(b, p + 24, n, bits), index, { gap: (flags & 1) !== 0, dropped: (flags & 2) !== 0 });
        }
        p += 24 + plen + 4;
        continue;
      }
      // text: up to the next "\n", unless a frame starts first
      let nl = -1, mg = -1;
      for (let i = p; i < this.len; i++) {
        if (b[i] === 0x0a) { nl = i; break; }
        if (b[i] === MAGIC[0] && i + 3 < this.len && b[i + 1] === MAGIC[1] && b[i + 2] === MAGIC[2] && b[i + 3] === MAGIC[3]) { mg = i; break; }
      }
      if (mg >= 0) { p = mg; continue; }                       // stray bytes before a frame
      if (nl < 0) break;
      const raw = b.subarray(p, nl);
      p = nl + 1;
      if (raw.every((c) => (c >= 0x20 && c < 0x7f) || c === 0x0d)) {   // only printable text: not the rest of a damaged frame
        const line = new TextDecoder().decode(raw).replace(/\r$/, "");
        if (line.length) this.onLine(line);
      }
    }
    this.buf.copyWithin(0, p, this.len);
    this.len -= p;
  }
}

function unpack(b, off, n, bits) {
  const out = new Float32Array(2 * n);
  if (bits === 16) {
    const dv = new DataView(b.buffer, b.byteOffset + off, 4 * n);
    for (let k = 0; k < n; k++) { out[2 * k] = dv.getInt16(4 * k, true); out[2 * k + 1] = -dv.getInt16(4 * k + 2, true); }
  } else if (bits === 8) {
    for (let k = 0; k < n; k++) { out[2 * k] = (b[off + 2 * k] << 24) >> 24; out[2 * k + 1] = -((b[off + 2 * k + 1] << 24) >> 24); }
  } else {
    for (let k = 0; k < n; k++) { const v = b[off + k]; out[2 * k] = ((v & 15) << 28) >> 28; out[2 * k + 1] = -((v << 24) >> 28); }
  }
  return out;
}

/**
 * The S3 (or the C5: prof PROFILES.c5) over Web Serial (browser only). Commands wait for their reply line; the stream runs until
 * stop(). onText(line): every text line (the C5's transmitter answers on the same port); onFill: see IqsParser.
 */
export class S3Radio {
  constructor(onSamples, onLog, prof = PROFILES.s3, onFill = null) {
    this.onLog = onLog || (() => {});
    this.prof = prof;
    this.onText = null;
    this.waiters = [];
    this.parser = new IqsParser((l) => this._line(l), onSamples, onFill);
    this.streaming = false;
    this.onPps = null;                                     // GPS 1 PPS lines in the stream (ESP-SDR fork, branch nb-gps)
    this.q = Promise.resolve();
  }

  /** Runs fn after the command (or start / stop) before it has its reply: a reply never goes to the wrong waiter. */
  _excl(fn) {
    const r = this.q.then(fn, fn);
    this.q = r.catch(() => {});
    return r;
  }

  async open(port) {
    this.port = port;
    await port.open({ baudRate: 115200, bufferSize: 1 << 16 });
    // DTR and RTS both set (as z2-web-sdr does): another combination of the two resets the S3's native USB port
    try { await port.setSignals({ dataTerminalReady: true, requestToSend: true }); } catch (e) { /* not supported */ }
    this.writer = port.writable.getWriter();
    this.readDone = this._readLoop();
    await new Promise((r) => setTimeout(r, 300));
    // a stream from an earlier session may still run: any byte stops it; then wait until the line is quiet
    await this.send("");
    let bytes = -1;
    for (let i = 0; i < 30 && bytes !== this.bytes; i++) { bytes = this.bytes; await new Promise((r) => setTimeout(r, 150)); }
    this.parser.len = 0;
    this.waiters = [];
  }

  async close() {
    try { if (this.streaming) await this.stop(); } catch (e) { /* closing anyway */ }
    this.closing = true;
    try { await this.reader?.cancel(); } catch (e) { /* already gone */ }
    try { await this.readDone; } catch (e) { /* already gone */ }
    try { this.writer?.releaseLock(); } catch (e) { /* already gone */ }
    try { await this.port.close(); } catch (e) { /* lost or never opened */ }
  }

  async _readLoop() {
    this.reader = this.port.readable.getReader();
    try {
      for (;;) {
        const { value, done } = await this.reader.read();
        if (done) break;
        this.bytes = (this.bytes || 0) + value.length;
        this.parser.push(value);
      }
    } catch (e) {
      if (!this.closing) this.onLog("read: " + e);
    } finally {
      this.reader.releaseLock();
    }
  }

  _line(l) {
    const pps = /^PPS (\d+) (-?\d+) (\d+)$/.exec(l);        // in the stream after each PPS edge: valid edges, ppb, seconds averaged
    if (pps) { this.onPps?.({ valid: Number(pps[1]), ppb: Number(pps[2]), n: Number(pps[3]) }); return; }
    this.onLog(l);
    this.onText?.(l);
    const w = this.waiters.findIndex((x) => x.match(l));
    if (w >= 0) this.waiters.splice(w, 1)[0].resolve(l);
  }

  _wait(match, ms = 3000) {
    return new Promise((resolve, reject) => {
      const w = { match, resolve };
      this.waiters.push(w);
      setTimeout(() => {
        const i = this.waiters.indexOf(w);
        if (i >= 0) { this.waiters.splice(i, 1); reject(new Error("no reply")); }
      }, ms);
    });
  }

  async send(text) {
    await this.writer.write(new TextEncoder().encode(text + "\n"));
  }

  /** A command; resolves with its reply line (OK / value), rejects on ERR. */
  cmd(c, match) { return this._excl(() => this._cmd(c, match)); }

  async _cmd(c, match) {
    // the C5 also sends lines of its own (its transmitter's: CW END when a command stopped its beacon ...): there only its
    // answer to this command, "OK <command> ..." or ERR
    const w = c.split(" ")[0];
    match ||= this.prof === PROFILES.c5 ? (l) => l.startsWith(`OK ${w}`) || l.startsWith("ERR")
      : (l) => !l.startsWith("I (") && !l.startsWith("IQS");
    const p = this._wait(match);
    await this.send(c);
    const r = await p;
    if (r.startsWith("ERR")) throw new Error(`${c}: ${r}`);
    return r;
  }

  start(centerHz, decim = 256, bits = 16, gain = null) { return this._excl(() => this._start(centerHz, decim, bits, gain)); }

  async _start(centerHz, decim, bits, gain) {
    const t = tuning(centerHz, this.prof);
    await this._cmd(`FOFS ${t.fofsKhz}`);
    await this._cmd(`FREQ ${t.mhz}`);
    await this._cmd(gain === null ? "GAIN HARDWARE" : `GAIN MANUAL ${gain}`);
    this.parser.reset();
    const p = this._wait((l) => l.startsWith("IQS ") || l.startsWith("ERR"));
    await this.send(`IQS 0 ${decim} ${bits} 6 0 2`);
    const r = await p;
    if (r.startsWith("ERR")) throw new Error(r);
    this.streaming = true;
    return { fs: this.prof.ringHz / decim, centerHz: t.centerHz, reply: r };
  }

  /** Retune a running stream ("T <MHz> <kHz>": PLL only, ~9 ms gap, the sample numbering goes on, the gap is flagged).
   *  Returns the new centre (PLL rounding included). Bench 2026-11-10 (ESP-SDR 4128c24): a kHz-only retune did not move
   *  the LO although IQSEND counted it; app.js restarts the stream instead (RETUNE_IN_STREAM). */
  async retune(centerHz) {
    if (!this.streaming) throw new Error("no stream to retune");
    const t = tuning(centerHz, this.prof);
    this.retunes = (this.retunes || 0) + 1;
    await this.send(`T ${t.mhz} ${t.fofsKhz}`);
    return t.centerHz;
  }

  stop() { return this._excl(() => this._stop()); }

  async _stop() {
    const p = this._wait((l) => l.startsWith("IQSEND"), 4000);
    await this.send("");                                   // any byte ends the stream
    this.streaming = false;
    return p;
  }
}

/**
 * A serial port behind tools/web_bridge.py (WebSocket, raw bytes both ways) with the part of the Web Serial SerialPort interface
 * that this page uses: open(), readable, writable, setSignals(), close(), getInfo().
 */
export class WsPort {
  constructor(url) { this.url = url; }

  async open() {
    const ws = new WebSocket(this.url);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error(`the bridge does not answer: ${this.url}`));
    });
    this.readable = new ReadableStream({
      start: (c) => {
        ws.onmessage = (e) => c.enqueue(new Uint8Array(e.data));
        ws.onclose = (e) => { try { e.code === 1000 ? c.close() : c.error(new Error(`the bridge closed the connection (${e.code} ${e.reason})`)); } catch (x) { /* closed */ } };
      },
    });
    this.writable = new WritableStream({ write: (chunk) => ws.send(chunk) });
  }

  async setSignals() { /* the bridge keeps the port as pyserial opens it */ }

  async close() { this.ws?.close(1000); }

  getInfo() { return { bridge: this.url }; }
}

