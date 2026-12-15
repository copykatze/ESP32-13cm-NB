// DSP for the narrowband receiver page: FFT spectrum and a CW demodulator. No DOM here: also used by Node tests.

/** In-place radix-2 complex FFT of size n (power of two). */
export class Fft {
  constructor(n) {
    this.n = n;
    this.cos = new Float64Array(n / 2);
    this.sin = new Float64Array(n / 2);
    for (let k = 0; k < n / 2; k++) { this.cos[k] = Math.cos(-2 * Math.PI * k / n); this.sin[k] = Math.sin(-2 * Math.PI * k / n); }
    this.rev = new Uint32Array(n);
    const bits = Math.log2(n);
    for (let i = 0; i < n; i++) { let r = 0; for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b); this.rev[i] = r; }
  }

  run(re, im) {
    const n = this.n;
    for (let i = 0; i < n; i++) {
      const j = this.rev[i];
      if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1, step = n / size;
      for (let s = 0; s < n; s += size) {
        for (let k = 0; k < half; k++) {
          const wr = this.cos[k * step], wi = this.sin[k * step];
          const a = s + k, b = a + half;
          const tr = re[b] * wr - im[b] * wi, ti = re[b] * wi + im[b] * wr;
          re[b] = re[a] - tr; im[b] = im[a] - ti;
          re[a] += tr; im[a] += ti;
        }
      }
    }
  }
}

export function blackman(n) {
  const w = new Float64Array(n);
  for (let i = 0; i < n; i++) w[i] = 0.42 - 0.5 * Math.cos(2 * Math.PI * i / (n - 1)) + 0.08 * Math.cos(4 * Math.PI * i / (n - 1));
  return w;
}

/**
 * Averaged power spectrum: push interleaved I, Q; every `avg` FFTs of size n calls onSpectrum(dB array, -fs/2 .. +fs/2).
 * dB is relative to a full-scale sine of amplitude `fullScale` in one bin (0 dB).
 */
export class Spectrum {
  constructor(n, avg, fullScale, onSpectrum) {
    this.n = n; this.avg = avg; this.onSpectrum = onSpectrum;
    this.fft = new Fft(n);
    this.win = blackman(n);
    const wsum = this.win.reduce((a, b) => a + b, 0);
    this.ref = (fullScale * wsum) ** 2;
    this.re = new Float64Array(n); this.im = new Float64Array(n);
    this.acc = new Float64Array(n);
    this.fill = 0; this.count = 0;
    this.iq = new Float32Array(2 * n);
  }

  push(iq) {
    for (let k = 0; k < iq.length; k += 2) {
      this.iq[2 * this.fill] = iq[k]; this.iq[2 * this.fill + 1] = iq[k + 1];
      if (++this.fill === this.n) { this.fill = 0; this._one(); }
    }
  }

  _one() {
    const n = this.n;
    for (let i = 0; i < n; i++) { this.re[i] = this.iq[2 * i] * this.win[i]; this.im[i] = this.iq[2 * i + 1] * this.win[i]; }
    this.fft.run(this.re, this.im);
    for (let i = 0; i < n; i++) this.acc[i] += this.re[i] * this.re[i] + this.im[i] * this.im[i];
    if (++this.count < this.avg) return;
    const db = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const j = (i + n / 2) % n;                            // fftshift
      db[i] = 10 * Math.log10(this.acc[j] / this.count / this.ref + 1e-20);
      this.acc[j] = 0;
    }
    this.count = 0;
    this.onSpectrum(db);
  }
}

/** Windowed-sinc low pass, unit gain at DC. */
export function lowpass(taps, cutoff, fs) {
  const h = new Float64Array(taps), m = (taps - 1) / 2, w = blackman(taps);
  let sum = 0;
  for (let i = 0; i < taps; i++) {
    const x = i - m;
    h[i] = (x === 0 ? 2 * cutoff / fs : Math.sin(2 * Math.PI * cutoff / fs * x) / (Math.PI * x)) * w[i];
    sum += h[i];
  }
  for (let i = 0; i < taps; i++) h[i] /= sum;
  return h;
}

/** Complex FIR with decimation; history kept across calls. */
export class Decimator {
  constructor(h, d) {
    this.h = h; this.d = d;
    this.n = h.length;
    this.hr = new Float64Array(2 * this.n); this.hi = new Float64Array(2 * this.n);   // doubled history: no wrap in the dot product
    this.pos = 0; this.phase = 0;
  }

  /** re, im: input arrays; returns [outRe, outIm]. */
  run(re, im) {
    const n = this.n, h = this.h, outR = [], outI = [];
    for (let k = 0; k < re.length; k++) {
      this.pos = this.pos === 0 ? n - 1 : this.pos - 1;
      this.hr[this.pos] = this.hr[this.pos + n] = re[k];
      this.hi[this.pos] = this.hi[this.pos + n] = im[k];
      if (++this.phase < this.d) continue;
      this.phase = 0;
      let sr = 0, si = 0;
      for (let t = 0, p = this.pos; t < n; t++, p++) { sr += h[t] * this.hr[p]; si += h[t] * this.hi[p]; }
      outR.push(sr); outI.push(si);
    }
    return [outR, outI];
  }
}

/**
 * CW / USB receiver. The dial frequency (offset Hz from the centre) is mixed to 0 Hz and decimated to about 7.8 kHz (stage 1,
 * 3.3 kHz low pass, so the USB passband fits); stage 2 is a complex band pass made of a shift by -fc, a low pass of +-half and a
 * shift back, so the other sideband is rejected; the output is the real part, shifted by fc (and by the BFO pitch in CW), with a
 * slow AGC. audioRate = fs / round(fs / 7812.5) (exactly 7812.5 Hz for the IQS rates).
 *   CW:  pass +-bw/2 around the dial frequency, heard at the pitch (the signal at the dial frequency gives the pitch)
 *   USB: pass dial + lo .. dial + hi (default 300 .. 2700 Hz); the dial frequency is the suppressed carrier
 */
export class Demod {
  constructor(fs, { mode = "cw", bw = 500, pitch = 700, lo = 300, hi = 2700 } = {}) {
    this.fs = fs;
    this.d = Math.max(1, Math.round(fs / 7812.5));
    this.audioRate = fs / this.d;
    this.pitch = pitch;
    this.offset = 0;
    this.ph = 0; this.ph2 = 0; this.ph3 = 0;
    const t1 = Math.min(1023, 2 * Math.round(3.3 * fs / 600 / 2) + 1);
    this.st1 = new Decimator(lowpass(t1, 3300, fs), this.d);
    this.setMode(mode, { bw, lo, hi });
    this.gain = 0; this.peak = 0;
    this.warm = Math.round(0.2 * this.audioRate);          // muted while the filters and the AGC settle
  }

  setMode(mode, { bw = this.bw ?? 500, lo = this.lo ?? 300, hi = this.hi ?? 2700 } = {}) {
    this.mode = mode; this.bw = bw; this.lo = lo; this.hi = hi;
    this.fc = mode === "usb" ? (lo + hi) / 2 : 0;
    const half = mode === "usb" ? (hi - lo) / 2 : bw / 2;
    const transition = mode === "usb" ? 150 : Math.max(50, Math.min(half, 600));        // Hz: USB edges steep enough for 300 Hz
    const taps = 2 * Math.round(3.3 * this.audioRate / transition / 2) + 1;
    this.st2 = new Decimator(lowpass(Math.min(511, taps), half, this.audioRate), 1);
  }

  setBandwidth(bw) { this.setMode(this.mode, { bw }); }

  /** Seconds from a sample in to its audio out: the two filters' group delays (about 14 ms in USB at 62.5 kS/s). */
  get delay() { return (this.st1.n - 1) / 2 / this.fs + (this.st2.n - 1) / 2 / this.audioRate; }

  setOffset(hz) { this.offset = hz; }

  /** The passband in Hz relative to the dial frequency: [from, to]. */
  passband() { return this.mode === "usb" ? [this.lo, this.hi] : [-this.bw / 2, this.bw / 2]; }

  /** iq: interleaved I, Q; returns a Float32Array of audio samples (about +-0.3). */
  process(iq) {
    const n = iq.length / 2, re = new Float64Array(n), im = new Float64Array(n);
    const w = -2 * Math.PI * this.offset / this.fs;
    for (let k = 0; k < n; k++) {
      const c = Math.cos(this.ph), s = Math.sin(this.ph);
      re[k] = iq[2 * k] * c - iq[2 * k + 1] * s;
      im[k] = iq[2 * k] * s + iq[2 * k + 1] * c;
      this.ph += w;
    }
    this.ph %= 2 * Math.PI;
    const [r1, i1] = this.st1.run(re, im);
    // the band pass: down by fc, low pass, back up by fc (+ the CW pitch)
    const m = r1.length, sr = new Float64Array(m), si = new Float64Array(m), w2 = -2 * Math.PI * this.fc / this.audioRate;
    for (let k = 0; k < m; k++) {
      const c = Math.cos(this.ph2), s = Math.sin(this.ph2);
      sr[k] = r1[k] * c - i1[k] * s;
      si[k] = r1[k] * s + i1[k] * c;
      this.ph2 += w2;
    }
    this.ph2 %= 2 * Math.PI;
    const [r2, i2] = this.st2.run(sr, si);
    const out = new Float32Array(r2.length);
    const w3 = 2 * Math.PI * (this.fc + (this.mode === "cw" ? this.pitch : 0)) / this.audioRate;
    for (let k = 0; k < r2.length; k++) {
      const a = r2[k] * Math.cos(this.ph3) - i2[k] * Math.sin(this.ph3);
      this.ph3 += w3;
      const mag = Math.hypot(r2[k], i2[k]);
      // AGC: fast attack, slow release (about 1 s)
      this.peak = mag > this.peak ? mag : this.peak * (1 - 1 / this.audioRate);
      const target = this.peak > 0 ? 0.3 / this.peak : this.gain;
      if (!this.gain) this.gain = target;                     // the first level at once
      else this.gain += (target - this.gain) * (target < this.gain ? 0.5 : 1 / this.audioRate);
      if (this.warm > 0) { this.warm--; out[k] = 0; continue; }
      out[k] = Math.max(-1, Math.min(1, a * this.gain));
    }
    this.ph3 %= 2 * Math.PI;
    this.level = this.peak;
    return out;
  }
}

/** The CW receiver of the first version: Demod in CW mode. */
export class CwDemod extends Demod {
  constructor(fs, bw = 500, pitch = 700) { super(fs, { mode: "cw", bw, pitch }); }
}

/** Complex FIR interpolator by an integer factor (polyphase), gain L so that the passband level is kept. */
class Interpolator {
  constructor(h, L) {
    this.L = L;
    this.k = Math.ceil(h.length / L);
    this.ph = [];                                             // phase p: h[p], h[p + L], ...
    for (let p = 0; p < L; p++) {
      const c = new Float64Array(this.k);
      for (let i = 0; i < this.k; i++) c[i] = (h[p + i * L] || 0) * L;
      this.ph.push(c);
    }
    this.hr = new Float64Array(2 * this.k); this.hi = new Float64Array(2 * this.k);
    this.pos = 0;
  }

  run(re, im, outR, outI, off) {
    const k = this.k;
    let o = off;
    for (let n = 0; n < re.length; n++) {
      this.pos = this.pos === 0 ? k - 1 : this.pos - 1;
      this.hr[this.pos] = this.hr[this.pos + k] = re[n];
      this.hi[this.pos] = this.hi[this.pos + k] = im[n];
      for (let p = 0; p < this.L; p++, o++) {
        const c = this.ph[p];
        let sr = 0, si = 0;
        for (let i = 0, q = this.pos; i < k; i++, q++) { sr += c[i] * this.hr[q]; si += c[i] * this.hi[q]; }
        outR[o] = sr; outI[o] = si;
      }
    }
    return o;
  }
}

/** Complex band pass lo .. hi at fs: a shift by -fc, a low pass of +-(hi - lo) / 2, a shift back; history kept across calls. */
class BandPass {
  constructor(fs, lo, hi) {
    this.w = 2 * Math.PI * (lo + hi) / 2 / fs;
    this.lp = new Decimator(lowpass(2 * Math.round(3.3 * fs / 150 / 2) + 1, (hi - lo) / 2, fs), 1);
    this.ph1 = 0; this.ph2 = 0;
  }

  /** re, im: Float64Arrays (overwritten with the result). */
  run(re, im) {
    const m = re.length, w = this.w;
    for (let k = 0; k < m; k++) {
      const c = Math.cos(this.ph1), s = Math.sin(this.ph1), r = re[k];
      re[k] = r * c + im[k] * s; im[k] = im[k] * c - r * s;
      this.ph1 += w;
    }
    this.ph1 %= 2 * Math.PI;
    const [r2, i2] = this.lp.run(re, im);
    for (let k = 0; k < m; k++) {
      const c = Math.cos(this.ph2), s = Math.sin(this.ph2);
      re[k] = r2[k] * c - i2[k] * s; im[k] = r2[k] * s + i2[k] * c;
      this.ph2 += w;
    }
    this.ph2 %= 2 * Math.PI;
  }
}

/**
 * USB transmit chain: real audio at fs (50 kHz, the C3's SSB rate) -> analytic USB signal at fs, interleaved I, Q in -1 .. 1.
 * At 10 kHz (decimation by 5, 3.5 kHz low pass):
 *   band pass lo .. hi      complex: only the positive frequencies remain, which is the USB analytic signal
 *   leveler                 on the peak magnitude: instant attack (a voice is a train of narrow pulses), hold 0.2 s, release 1 s;
 *                           brings the speech to `peak`, raising by at
 *                           most maxGainDb, and below gateDb (dBFS after gainDb) it lowers the gain instead (1:3 expander), so
 *                           that the noise of the pauses stays down
 *   envelope clipper        compDb > 0: the leveled signal compDb hotter, its magnitude cut at `peak` with the phase kept, then
 *                           the band pass again for what the clipping spread outside lo .. hi; twice (the second clip takes most of
 *                           the overshoot the first band pass brings back). More average power and less distortion than clipping
 *                           the audio: on speech COMP 12 gives about +7.5 dB talk power at the same peak (PAPR 13.7 -> 6.1 dB).
 *                           The band passes run without the clipper too: the delay stays the same.
 *   limiter                 look-ahead 3 ms, release 50 ms: the peaks the band pass brings back, never above `peak`
 * then interpolation by 5 back to fs (3 kHz low pass). takeStats(): since its last call, the input peak (dBFS after gainDb),
 * the leveler's gain and the limiter's largest gain reduction, in dB.
 */
export class TxChain {
  constructor(fs = 50000, { lo = 300, hi = 2700, peak = 0.88, gainDb = 0, maxGainDb = 20, gateDb = -50, compDb = 0 } = {}) {
    this.fs = fs; this.M = 5; this.fs2 = fs / this.M;
    const f2 = this.fs2;
    this.peak = peak; this.gain = 10 ** (gainDb / 20); this.maxGain = 10 ** (maxGainDb / 20); this.gate = 10 ** (gateDb / 20);
    this.setCompDb(compDb);
    this.dec = new Decimator(lowpass(2 * Math.round(3.3 * fs / 1500 / 2) + 1, 3500, fs), this.M);
    this.bp = new BandPass(f2, lo, hi);
    this.passes = [0, 1].map(() => new BandPass(f2, lo, hi));      // clip, band pass, clip, band pass (2: half the limiter's work)
    this.up = new Interpolator(lowpass(2 * Math.round(3.3 * fs / 2000 / 2) + 1, 3000, fs), this.M);
    this.env = 0; this.hold = 0;                              // the leveler
    this.rel = Math.exp(-1 / (1.0 * f2)); this.holdN = Math.round(0.2 * f2);
    this.L = Math.round(0.003 * f2);                          // the limiter: look-ahead, its delay line and gain
    this.zr = new Float64Array(this.L); this.zi = new Float64Array(this.L);
    this.r = new Float64Array(this.L).fill(1); this.mins = new Float64Array(this.L).fill(1); this.msum = this.L;
    this.lp = 0; this.lg = 1; this.lrel = 1 - Math.exp(-1 / (0.05 * f2));
    this.acc = { inPk: 0, lev: 1, gr: 1 };
  }

  takeStats() {
    const a = this.acc;
    this.acc = { inPk: 0, lev: a.lev, gr: 1 };
    return { inDb: 20 * Math.log10(a.inPk + 1e-6), levelDb: 20 * Math.log10(a.lev + 1e-6), grDb: 20 * Math.log10(a.gr) };
  }

  setGainDb(db) { this.gain = 10 ** (db / 20); }
  setCompDb(db) { this.comp = db > 0 ? 10 ** (db / 20) : 0; }

  /** audio: Float32Array at fs; returns a Float32Array of interleaved I, Q at fs (length 2 * floor-ish(audio.length)). */
  process(audio) {
    const n = audio.length, zero = new Float64Array(n), a = new Float64Array(n);
    for (let k = 0; k < n; k++) a[k] = audio[k];
    const [r1, i1] = this.dec.run(a, zero);
    const m = r1.length, re = Float64Array.from(r1), im = Float64Array.from(i1);
    this.bp.run(re, im);
    const P = this.peak, T = P, L = this.L;
    let inPk = 0, lev = 1, grMin = 1;
    for (let k = 0; k < m; k++) {                             // x2: the analytic signal of a real input; the leveler; the clipper
      re[k] *= 2 * this.gain; im[k] *= 2 * this.gain;
      const mag = Math.hypot(re[k], im[k]);
      inPk = Math.max(inPk, mag);
      if (mag > this.env) { this.env = mag; this.hold = this.holdN; }
      else if (this.hold > 0) this.hold--;
      else this.env *= this.rel;
      let g = Math.min(this.maxGain, T / Math.max(this.env, 1e-9));
      if (this.env < this.gate) g *= (this.env / this.gate) ** 2;
      lev = g;
      re[k] *= g; im[k] *= g;
      if (this.comp) { re[k] *= this.comp; im[k] *= this.comp; }
    }
    for (const bp of this.passes) {      // also without the clipper: the same delay either way
      if (this.comp) for (let k = 0; k < m; k++) { const v = Math.hypot(re[k], im[k]); if (v > T) { re[k] *= T / v; im[k] *= T / v; } }
      bp.run(re, im);
    }
    // limiter: r the gain each sample needs, its minimum over L samples, averaged over L: never above r of the sample leaving
    // the delay line (L - 1 samples late)
    for (let k = 0; k < m; k++) {
      const v = Math.hypot(re[k], im[k]), j = this.lp;
      this.r[j] = v > P ? P / v : 1;
      let mn = 1; for (let i = 0; i < L; i++) if (this.r[i] < mn) mn = this.r[i];
      this.msum += mn - this.mins[j]; this.mins[j] = mn;
      const s = this.msum / L;
      this.lg = s < this.lg ? s : this.lg + (s - this.lg) * this.lrel;
      const jo = (j + 1) % L;                                 // the oldest sample: L - 1 behind this one
      const or = this.zr[jo], oi = this.zi[jo];
      this.zr[j] = re[k]; this.zi[j] = im[k];
      re[k] = or * this.lg; im[k] = oi * this.lg;
      this.lp = jo;
      grMin = Math.min(grMin, this.lg);
    }
    const outR = new Float64Array(m * this.M), outI = new Float64Array(m * this.M);
    const len = this.up.run(re, im, outR, outI, 0);
    const out = new Float32Array(2 * len);
    for (let k = 0; k < len; k++) { out[2 * k] = Math.max(-1, Math.min(1, outR[k])); out[2 * k + 1] = Math.max(-1, Math.min(1, outI[k])); }
    this.acc = { inPk: Math.max(this.acc.inPk, inPk), lev, gr: Math.min(this.acc.gr, grMin) };
    return out;
  }
}

/** Analytic test signals at fs: one tone (level 0.9) or two (0.45 each), continuous across calls. */
export class TestTones {
  constructor(fs, freqs) {
    this.fs = fs; this.freqs = freqs; this.ph = freqs.map(() => 0);
    this.level = freqs.length > 1 ? 0.45 : 0.9;
  }

  next(n) {
    const out = new Float32Array(2 * n);
    for (let j = 0; j < this.freqs.length; j++) {
      const w = 2 * Math.PI * this.freqs[j] / this.fs;
      let ph = this.ph[j];
      for (let k = 0; k < n; k++) { out[2 * k] += this.level * Math.cos(ph); out[2 * k + 1] += this.level * Math.sin(ph); ph += w; }
      this.ph[j] = ph % (2 * Math.PI);
    }
    return out;
  }
}


/** A streaming resampler for audio (mono Float32), e.g. the demodulator's 7812.5 Hz to the 12 kHz FT8web decodes at (FT8 sits
 *  below 3 kHz, well inside both rates): 4-point cubic (Catmull-Rom) interpolation; the last 3 inputs carry over between calls. */
export class Resampler {
  constructor(inRate, outRate) { this.step = inRate / outRate; this.t = 1; this.h = new Float32Array(3); }

  process(x) {
    const z = new Float32Array(3 + x.length);                // the carried-over samples, then the new ones
    z.set(this.h); z.set(x, 3);
    const out = new Float32Array(Math.ceil(x.length / this.step) + 2);
    let k = 0, t = this.t;
    while (t + 2 < z.length) {                               // needs z[i - 1] .. z[i + 2]
      const i = Math.floor(t), f = t - i, p0 = z[i - 1], p1 = z[i], p2 = z[i + 1], p3 = z[i + 2];
      out[k++] = p1 + 0.5 * f * (p2 - p0 + f * (2 * p0 - 5 * p1 + 4 * p2 - p3 + f * (3 * (p1 - p2) + p3 - p0)));
      t += this.step;
    }
    this.t = t - x.length;
    this.h = z.slice(z.length - 3);
    return out.subarray(0, k);
  }
}
