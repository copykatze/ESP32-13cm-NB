// RTL-SDR (RTL2832U with an R820T / R828D tuner) over WebUSB: the QO-100 downlink from an LNB (IF ~740 MHz), as the page's
// receiver in place of the S3. The driver is the rtlsdr part of @jtarrio/webrtlsdr (vendor/webrtlsdr, Apache-2.0).
// The page keeps its own frequencies on the QO-100 band: the receiver's RF is the uplink (the downlink less QO_SHIFT_HZ), as it
// is for the S3 / C5 hearing the uplink on the bench; this receiver tunes the IF = RF + QO_SHIFT_HZ - the LNB's LO.
import { RTL2832U } from "./vendor/webrtlsdr/rtlsdr.js";
import { QO_SHIFT_HZ } from "./iqs.js";
import { Decimator, lowpass } from "./dsp.js";

export const RTL_USB = [{ vendorId: 0x0bda, productId: 0x2832 }, { vendorId: 0x0bda, productId: 0x2838 }];
export const RTL_FS = 2.048e6;
export const LNB_LO_HZ = 9750e6;
/** The downlink this receiver takes (the NB transponder 10489.5-10490.0 with room around); the tuner's range (R820T 24-1766 MHz). */
const DL_MIN = 10480e6, DL_MAX = 10500e6, IF_MIN = 25e6, IF_MAX = 1760e6;
/** Samples per USB read (32 ms at 2.048 MS/s); READS of them stay queued, so the dongle's FIFO never waits on the page. */
const BLOCK = 65536, READS = 3;

/** True for an RTL-SDR among the page's USB devices. */
export const isRtl = (d) => RTL_USB.some((f) => f.vendorId === d.vendorId && f.productId === d.productId);

/**
 * The RTL-SDR with the S3Radio interface the page uses: start / stop / close, streaming, prof, parser.stats.
 * The tuner's LO goes RTL_FS / 4 below the centre (its DC and the I/Q image's centre outside the stream), the samples are
 * shifted back by the true LO (the R820T's PLL rounds to ~220 Hz at 740 MHz) and decimated to the page's rate.
 */
export class RtlRadio {
  constructor(onSamples, onLog, onLost) {
    this.onSamples = onSamples;
    this.onLog = onLog || (() => {});
    this.onLost = onLost || (() => {});
    this.prof = { name: "RTL", gainMax: 49 };
    this.rtl = true;
    this.noGps = true;                                     // no PPS / GPS commands
    this.lnbLo = LNB_LO_HZ;
    this.streaming = false;
    this.parser = { stats: { frames: 0, samples: 0, crcBad: 0, gaps: 0, gapSamples: 0, flagged: 0 } };
    this.gen = 0;
    this.q = Promise.resolve();
  }

  _excl(fn) {
    const r = this.q.then(fn, fn);
    this.q = r.catch(() => {});
    return r;
  }

  /** dev: a USBDevice the page may use (navigator.usb.requestDevice / getDevices). */
  async open(dev) {
    this.port = dev;
    await dev.open();
    this.dev = await RTL2832U.open(dev);
    this.fsIn = await this.dev.setSampleRate(RTL_FS);
    this.info = `RTL-SDR ${dev.manufacturerName || ""} ${dev.productName || ""}`.replace(/\s+/g, " ").trim() +
      (dev.serialNumber ? ` SN ${dev.serialNumber}` : "");
  }

  async close() {
    try { if (this.streaming) await this.stop(); } catch (e) { /* closing anyway */ }
    try { await this.dev?.close(); } catch (e) { /* unplugged */ }
    try { if (this.port?.opened) await this.port.close(); } catch (e) { /* unplugged */ }
  }

  /** The IF for a receiver's RF (the uplink: the downlink less QO_SHIFT_HZ). */
  ifFor(rfHz) { return rfHz + QO_SHIFT_HZ - this.lnbLo; }

  /** decim as for the S3 (of 16 MS/s, so the presets' rates fit): the RTL takes decim / 8 of 2.048 MS/s (64 -> 256 kS/s).
   *  bits: unused (8 bit samples, full scale 128). gain: dB, or null for the tuner's AGC. */
  start(centerHz, decim = 256, bits = 8, gain = null) { return this._excl(() => this._start(centerHz, decim, gain)); }

  async _start(centerHz, decim, gain) {
    if (this.streaming) await this._stop();
    const dl = centerHz + QO_SHIFT_HZ, ifHz = this.ifFor(centerHz);
    if (!(dl > DL_MIN && dl < DL_MAX)) throw new Error("the RTL-SDR receives the QO-100 downlink only (band QO-100)");
    if (!(ifHz > IF_MIN && ifHz < IF_MAX)) throw new Error(`IF ${(ifHz / 1e6).toFixed(3)} MHz is out of the RTL-SDR's range (LNB LO ${(this.lnbLo / 1e6).toFixed(3)} MHz?)`);
    const d = Math.max(2, Math.round(decim / 8)), fs = this.fsIn / d;
    const lo = await this.dev.setCenterFrequency(Math.round(ifHz - this.fsIn / 4));
    if (!lo) throw new Error(`the tuner cannot reach ${(ifHz / 1e6).toFixed(3)} MHz`);
    await this.dev.setGain(gain === null ? null : Math.max(0, Math.min(this.prof.gainMax, gain)));
    // a sample at f from the LO is at IF lo + f; it goes to (lo + f) - ifHz from the centre
    this.w = 2 * Math.PI * (lo - ifHz) / this.fsIn;
    this.pr = 1; this.pi = 0;
    this.dec = new Decimator(lowpass(12 * d + 1, 0.4 * fs, this.fsIn), d);
    this.parser.stats = { frames: 0, samples: 0, crcBad: 0, gaps: 0, gapSamples: 0, flagged: 0 };
    await this.dev.resetBuffer();
    this.streaming = true;
    const gen = ++this.gen;
    this.loop = this._loop(gen);
    return { fs, centerHz, reply: `RTL LO ${(lo / 1e6).toFixed(6)} MHz, IF ${(ifHz / 1e6).toFixed(6)} MHz` };
  }

  async _loop(gen) {
    const q = [];
    try {
      for (let i = 0; i < READS; i++) q.push(this.dev.readSamples(BLOCK));
      while (gen === this.gen) {
        const b = await q.shift();
        if (gen !== this.gen) break;
        q.push(this.dev.readSamples(BLOCK));
        this._block(new Uint8Array(b.data));
      }
    } catch (e) {
      if (gen === this.gen) {
        this.streaming = false;
        this.onLog("RTL-SDR read: " + e.message);
        this.onLost(e);
      }
    } finally {
      await Promise.allSettled(q);
    }
  }

  /** u8 I, Q pairs: centred, shifted to the centre, decimated; to onSamples as interleaved I, Q (full scale 128). */
  _block(u8) {
    const n = u8.length >> 1, re = new Float64Array(n), im = new Float64Array(n);
    const cw = Math.cos(this.w), sw = Math.sin(this.w);
    let pr = this.pr, pi = this.pi;
    for (let k = 0; k < n; k++) {
      const i = u8[2 * k] - 127.5, q = u8[2 * k + 1] - 127.5;
      re[k] = i * pr - q * pi;
      im[k] = i * pi + q * pr;
      const t = pr * cw - pi * sw;
      pi = pr * sw + pi * cw; pr = t;
    }
    const m = Math.hypot(pr, pi);                          // the phasor's rounding, once a block
    this.pr = pr / m; this.pi = pi / m;
    const [r, i] = this.dec.run(re, im);
    const iq = new Float32Array(2 * r.length);
    for (let k = 0; k < r.length; k++) { iq[2 * k] = r[k]; iq[2 * k + 1] = i[k]; }
    const s = this.parser.stats;
    s.frames++; s.samples += r.length;
    if (iq.length) this.onSamples(iq);
  }

  stop() { return this._excl(() => this._stop()); }

  async _stop() {
    this.gen++;
    this.streaming = false;
    await this.loop?.catch(() => {});
    return `RTL stopped, ${this.parser.stats.samples} samples`;
  }
}
