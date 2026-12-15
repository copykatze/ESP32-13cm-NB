// Node tests of the page's protocol and DSP modules.
//   node web/test/test.mjs [recording.cf32]     (default build/rx/iqs_cw.cf32: the C3 CW beacon recorded by tools/iqs_record.py)
import { readFileSync } from "node:fs";
import { IqsParser, crc32, tuning, pllActual, PROFILES, ncoFor, qoRefuse, qoAmpRefuse, QO_LO_HZ, QO_SHIFT_HZ } from "../iqs.js";
import { Spectrum, CwDemod, Demod, Fft, TxChain, TestTones, Resampler } from "../dsp.js";
import { RtlRadio, RTL_FS, LNB_LO_HZ } from "../rtl.js";
import { locToLatLon, latLonToLoc, distBearing } from "../geo.js";

let fails = 0;
function check(ok, what) { console.log(`${ok ? "PASS" : "FAIL"} ${what}`); if (!ok) fails++; }

check(crc32(new TextEncoder().encode("123456789")) === 0xcbf43926, "crc32 check value");
const t = tuning(2320.05e6);
check(t.mhz === 2316 && t.fofsKhz === 50 && Math.abs(t.centerHz - 2320049804.6875) < 1e-3, `tuning 2320.05 MHz -> FREQ ${t.mhz} FOFS ${t.fofsKhz}, centre ${t.centerHz}`);
check(Math.abs(pllActual(2320029602) - 2320029602) < 458, "pllActual within one step");
// the C5 (c5nb): LO 125 kHz below the centre, kHz steps, 6 cm too
{
  const c = tuning(2320.05e6, PROFILES.c5), d = tuning(5760.05e6, PROFILES.c5);
  // the C5's PLL rounds the LO down to 1 MHz / 8192: 2319.925 MHz is 19004825.6 steps, so 0.6 step = 73.24 Hz below
  check(c.mhz === 2319 && c.fofsKhz === 925 && Math.abs(c.centerHz - (2320.05e6 - 73.2421875)) < 1e-3, `C5 tuning 2320.05 MHz -> FREQ ${c.mhz} FOFS ${c.fofsKhz}, centre ${c.centerHz}`);
  check(d.mhz === 5759 && d.fofsKhz === 925 && Math.abs(d.centerHz - (5760.05e6 - 73.2421875)) < 1e-3, `C5 tuning 5760.05 MHz -> FREQ ${d.mhz} FOFS ${d.fofsKhz}, centre ${d.centerHz}`);
}
// the C5's SSB fill reports (0xB7 fill_lo fill_hi underruns) between its text lines, also split over chunks
{
  const lines = [], fills = [];
  const p = new IqsParser((l) => lines.push(l), () => {}, (f, u) => fills.push([f, u]));
  const enc = (x) => new TextEncoder().encode(x);
  const all = new Uint8Array([...enc("OK SSB LO 1 RATE 50000\r\n"), 0xb7, 0x0a, 0x0f, 3, 0xb7, 0xa0, 0x0f, 4, ...enc("SSB END pairs 9\r\n")]);
  p.push(all.subarray(0, 27)); p.push(all.subarray(27));
  check(lines.join("|") === "OK SSB LO 1 RATE 50000|SSB END pairs 9" && fills.length === 2 && fills[0][0] === 0x0f0a && fills[1][1] === 4,
        `C5 fill reports parsed: ${JSON.stringify(fills)} lines ${JSON.stringify(lines)}`);
}

// FFT: a bin-centred tone lands in its bin
{
  const n = 256, f = new Fft(n), re = new Float64Array(n), im = new Float64Array(n);
  for (let i = 0; i < n; i++) { re[i] = Math.cos(2 * Math.PI * 10 * i / n); im[i] = Math.sin(2 * Math.PI * 10 * i / n); }
  f.run(re, im);
  check(Math.abs(re[10] - n) < 1e-9 && Math.abs(re[11]) < 1e-9, "FFT bin 10");
}

// the recording, back into IQS frames (int16, un-conjugated as the S3 sends them)
const file = process.argv[2] || new URL("../../build/rx/iqs_cw.cf32", import.meta.url).pathname;
const x = new Float32Array(readFileSync(file).buffer.slice(0));
const nSamp = x.length / 2, fs = 62500;
function frame(seq, index, n) {
  const u = new Uint8Array(24 + 4 * n + 4), dv = new DataView(u.buffer);
  u.set([0x49, 0x51, 0x53, 0x31]);
  dv.setUint32(4, seq, true); dv.setBigUint64(8, BigInt(index), true); dv.setUint16(16, n, true);
  u[18] = 16; u[19] = 0; dv.setUint16(20, 256, true); u[22] = 0; u[23] = 0;
  for (let k = 0; k < n; k++) {
    dv.setInt16(24 + 4 * k, Math.round(x[2 * (index + k)]), true);
    dv.setInt16(26 + 4 * k, Math.round(-x[2 * (index + k) + 1]), true);
  }
  dv.setUint32(24 + 4 * n, crc32(u, 0, 24 + 4 * n), true);
  return u;
}
const parts = [new TextEncoder().encode("OK\r\nIQS 16000000 256 16 0 2 2316\n")];
let seq = 0;
for (let i = 0; i + 256 <= nSamp; i += 256, seq++) {
  if (seq === 100) continue;                                  // a lost frame: a gap of 256 samples
  const f = frame(seq, i, 256);
  if (seq === 200) f[30] ^= 1;                                // a damaged frame: CRC
  parts.push(f);
}
parts.push(new TextEncoder().encode("IQSEND 0 0 1 2 3 6 0 9 0 0 0 0 0 0\n"));
const all = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
let o = 0; for (const p of parts) { all.set(p, o); o += p.length; }

const lines = [];
const got = new Float32Array(nSamp * 2);
let gotN = 0;
const spectra = [];
const spec = new Spectrum(4096, 4, 32768, (db) => spectra.push(db));
const demod = new CwDemod(fs, 500, 700);
let lastLevel = 0;
const audio = [];
const parser = new IqsParser((l) => lines.push(l), (iq, index) => {
  got.set(iq, 2 * index); gotN += iq.length / 2;
  spec.push(iq);
  for (const a of demod.process(iq)) audio.push(a);
});
let rnd = 12345;
for (let p = 0; p < all.length;) {                            // chunks of random size, as USB delivers them
  rnd = (rnd * 1103515245 + 12345) & 0x7fffffff;
  const n = 1 + (rnd % 5000);
  parser.push(all.subarray(p, p + n));
  p += n;
}
const s = parser.stats;
check(lines.length === 3 && lines[0] === "OK" && lines[1].startsWith("IQS ") && lines.at(-1).startsWith("IQSEND"), `text lines: ${lines.join(" | ")}`);
check(s.crcBad === 1 && s.gaps === 2 && s.gapSamples === 512, `damaged and lost frames counted (crcBad ${s.crcBad}, gaps ${s.gaps}, gapSamples ${s.gapSamples})`);
let maxErr = 0;
for (let i = 0; i < 2 * 256 * 90; i++) maxErr = Math.max(maxErr, Math.abs(got[i] - Math.round(x[i])));
check(maxErr === 0, "samples come out as recorded (conjugated back)");

// spectrum: the beacon at +195.3 Hz from the centre (its 2320.050 MHz against the centre 2320049804.7)
const last = spectra.at(-1), bin = fs / 4096;
let pk = 0; for (let i = 0; i < last.length; i++) if (last[i] > last[pk]) pk = i;
const fpk = (pk - 2048) * bin;
check(Math.abs(fpk - 195.3) < bin, `spectrum peak at ${fpk.toFixed(1)} Hz (bin ${bin.toFixed(1)} Hz), ${last[pk].toFixed(1)} dBFS`);

// demodulator, tuned to the beacon: a 700 Hz tone keyed on and off
const demod2 = new CwDemod(fs, 500, 700);
demod2.setOffset(195.3);
const a2 = [];
for (let i = 0; i + 4096 <= nSamp; i += 4096) for (const v of demod2.process(x.subarray(2 * i, 2 * i + 8192))) a2.push(v);
check(Math.abs(demod2.audioRate - 7812.5) < 1e-9, `audio rate ${demod2.audioRate}`);
const ar = demod2.audioRate, na = 4096, fa = new Fft(na);
// the audio tone during the long carrier: the loudest 0.5 s
let best = 0, bestAt = 0;
for (let i = 2 * 7813; i + na < a2.length; i += 512) { let e = 0; for (let k = 0; k < na; k++) e += a2[i + k] ** 2; if (e > best) { best = e; bestAt = i; } }
const re = new Float64Array(na), im = new Float64Array(na);
for (let k = 0; k < na; k++) re[k] = a2[bestAt + k];
fa.run(re, im);
let ap = 1; for (let i = 1; i < na / 2; i++) if (re[i] ** 2 + im[i] ** 2 > re[ap] ** 2 + im[ap] ** 2) ap = i;
check(Math.abs(ap * ar / na - 700) < 3, `audio tone at ${(ap * ar / na).toFixed(1)} Hz`);
const rms = (a, b) => Math.sqrt(a2.slice(a, b).reduce((s2, v) => s2 + v * v, 0) / (b - a));
const env = []; for (let i = 0; i + 400 < a2.length; i += 400) env.push(rms(i, i + 400));
const loud = env.filter((v) => v > 0.1).length / env.length;
check(Math.max(...env) < 0.35 && Math.max(...env) > 0.15 && Math.min(...env) < 0.02 && loud > 0.4 && loud < 0.9, `keyed audio: max ${Math.max(...env).toFixed(2)}, min ${Math.min(...env).toFixed(3)}, on ${(100 * loud).toFixed(0)} %`);
// a station 2 kHz away is out of the 500 Hz filter
const demod3 = new CwDemod(fs, 500, 700); demod3.setOffset(195.3 + 2000);
let e3 = 0, n3 = 0; demod3.gain = 1; demod3.process = demod3.process.bind(demod3);
for (let i = 0; i + 4096 <= nSamp; i += 4096) for (const v of demod3.process(x.subarray(2 * i, 2 * i + 8192))) { e3 = Math.max(e3, demod3.level); n3++; }
check(e3 < 0.05 * demod2.level, `2 kHz off: level ${(e3 / demod2.level).toExponential(1)} of the tuned one`);

// USB: a tone 1 kHz above the dial frequency comes out at 1 kHz; one 1 kHz below (the lower sideband) is rejected
{
  const fs = 62500, dial = 5000, n = fs * 2;
  const tone = (f, a) => { const x = new Float32Array(2 * n); for (let k = 0; k < n; k++) { x[2 * k] = a * Math.cos(2 * Math.PI * f * k / fs); x[2 * k + 1] = a * Math.sin(2 * Math.PI * f * k / fs); } return x; };
  // level: the filter output's peak, reset after the first second so that the filters' start-up transient does not count
  const run = (x) => { const d = new Demod(fs, { mode: "usb" }); d.setOffset(dial); d.warm = 0; const a = []; for (let i = 0; i < n; i += 4096) { if (i >= n / 2 && i < n / 2 + 4096) d.peak = 0; for (const v of d.process(x.subarray(2 * i, Math.min(2 * n, 2 * i + 8192)))) a.push(v); } return { a, d }; };
  const up = run(tone(dial + 1000, 1000)), down = run(tone(dial - 1000, 1000));
  const na = 4096, f = new Fft(na), re = new Float64Array(na), im = new Float64Array(na);
  for (let k = 0; k < na; k++) re[k] = up.a[up.a.length - na + k];
  f.run(re, im);
  let ap = 1; for (let i = 1; i < na / 2; i++) if (re[i] ** 2 + im[i] ** 2 > re[ap] ** 2 + im[ap] ** 2) ap = i;
  const audioHz = ap * up.d.audioRate / na;
  check(Math.abs(audioHz - 1000) < 3, `USB: tone 1 kHz above the dial heard at ${audioHz.toFixed(1)} Hz`);
  const rej = 20 * Math.log10(up.d.level / down.d.level);
  check(rej > 40, `USB: lower sideband rejected by ${rej.toFixed(1)} dB`);
  const edge = run(tone(dial + 150, 1000)), mid = run(tone(dial + 1500, 1000));
  check(20 * Math.log10(mid.d.level / edge.d.level) > 6, `USB: 150 Hz (below the 300 Hz edge) ${(20 * Math.log10(mid.d.level / edge.d.level)).toFixed(1)} dB down`);
}

// TX chain: a real 1 kHz tone at 50 kHz becomes an analytic USB signal: +1 kHz, nothing at -1 kHz, 150 Hz (below 300) gone
{
  const fs = 50000, n = fs * 2;
  const spectrumOf = (iq) => {
    const na = 1 << 15, start = iq.length / 2 - na, re = new Float64Array(na), im = new Float64Array(na), f = new Fft(na);
    for (let k = 0; k < na; k++) { const w = 0.5 - 0.5 * Math.cos(2 * Math.PI * k / (na - 1)); re[k] = iq[2 * (start + k)] * w; im[k] = iq[2 * (start + k) + 1] * w; }
    f.run(re, im);
    return (hz) => { const b = Math.round(hz / fs * na); const i = (b + na) % na; let m = 0; for (let d = -2; d <= 2; d++) { const j = (i + d + na) % na; m = Math.max(m, Math.hypot(re[j], im[j])); } return 20 * Math.log10(m + 1e-12); };
  };
  const run = (f0, a) => { const x = new Float32Array(n); for (let k = 0; k < n; k++) x[k] = a * Math.sin(2 * Math.PI * f0 * k / fs); const t = new TxChain(fs); const parts = []; for (let i = 0; i < n; i += 4000) parts.push(t.process(x.subarray(i, i + 4000))); const out = new Float32Array(parts.reduce((s2, p) => s2 + p.length, 0)); let o2 = 0; for (const p of parts) { out.set(p, o2); o2 += p.length; } return out; };
  const y = run(1000, 0.3), S = spectrumOf(y);
  check(S(1000) - S(-1000) > 50, `TX: USB tone +1 kHz, -1 kHz ${(S(-1000) - S(1000)).toFixed(1)} dB`);
  let pk = 0; for (let k = 0; k < y.length; k += 2) pk = Math.max(pk, Math.hypot(y[k], y[k + 1]));
  check(pk > 0.85 && pk <= 0.95, `TX: AGC brings a -10 dB tone to a peak of ${pk.toFixed(2)}`);
  const lowTone = spectrumOf(run(150, 0.3)), mid = spectrumOf(run(1500, 0.3));
  check(mid(1500) - lowTone(150) > 30, `TX: 150 Hz ${(lowTone(150) - mid(1500)).toFixed(1)} dB against 1.5 kHz`);
  check(S(1000) - Math.max(S(1000 + 10000), S(1000 - 10000), S(11000)) > 50, `TX: images of the 10 kHz stage ${(Math.max(S(11000), S(-9000)) - S(1000)).toFixed(1)} dB`);
  const tt = new TestTones(fs, [700, 1900]).next(fs);
  let mx = 0; for (let k = 0; k < tt.length; k += 2) mx = Math.max(mx, Math.hypot(tt[k], tt[k + 1]));
  check(Math.abs(mx - 0.9) < 0.01, `two tones: peak envelope ${mx.toFixed(3)}`);
}

// TX compressor on a speech-like signal: harmonics of 120 Hz (a pulse train, as a voice), syllables at 4 Hz with pauses,
// room noise at -60 dBFS; COMP 0 / 6 / 12 / 15 dB, the input from quiet to 10 dB too hot
{
  const fs = 50000, n = fs * 4, M = 1 << 14;
  let seed = 1; const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff - 0.5);
  const speech = (a, voiced = true) => {
    const x = new Float32Array(n);
    for (let k = 0; k < n; k++) {
      const t = k / fs, syl = Math.max(0, Math.sin(2 * Math.PI * 4 * t)) ** 2 * (t % 1 < 0.75 ? 1 : 0);
      let v = 0;
      if (voiced) for (let h = 1; h * 120 < 3000; h++) v += Math.cos(2 * Math.PI * 120 * h * t) / h ** 0.5;
      x[k] = a * syl * v / 6 + 0.001 * rnd() * 3.46;           // the noise: uniform, RMS 0.001 = -60 dBFS
    }
    return x;
  };
  const run = (x, compDb) => {
    const t = new TxChain(fs, { compDb }), parts = [];
    for (let i = 0; i < x.length; i += 500) parts.push(t.process(x.subarray(i, i + 500)));
    const out = new Float32Array(parts.reduce((s2, p) => s2 + p.length, 0)); let o2 = 0; for (const p of parts) { out.set(p, o2); o2 += p.length; }
    return out;
  };
  const stats = (y) => {                                    // after the first second: peak, mean power of the syllables (dB)
    let pk = 0, pw = 0, c = 0;
    for (let k = 2 * fs; k < y.length; k += 2) { const p = y[k] ** 2 + y[k + 1] ** 2; pk = Math.max(pk, p); if (p > 1e-4) { pw += p; c++; } }
    return { pk: Math.sqrt(pk), papr: 10 * Math.log10(pk / (pw / c)), avg: 10 * Math.log10(pw / c) };
  };
  const oob = (y) => {                                      // the worst bin outside 200 .. 2800 Hz against the strongest (averaged spectra)
    const f = new Fft(M), acc = new Float64Array(M);
    for (let s0 = fs; s0 + M <= y.length / 2; s0 += M / 2) {
      const re = new Float64Array(M), im = new Float64Array(M);
      for (let k = 0; k < M; k++) { const w = 0.5 - 0.5 * Math.cos(2 * Math.PI * k / (M - 1)); re[k] = y[2 * (s0 + k)] * w; im[k] = y[2 * (s0 + k) + 1] * w; }
      f.run(re, im);
      for (let k = 0; k < M; k++) acc[k] += re[k] ** 2 + im[k] ** 2;
    }
    let inb = 0, out = 0;
    for (let k = 0; k < M; k++) {
      const hz = (k < M / 2 ? k : k - M) * fs / M;
      if (hz > 300 && hz < 2700) inb = Math.max(inb, acc[k]);
      else if ((hz < 200 || hz > 2800) && Math.abs(hz) < 10000) out = Math.max(out, acc[k]);
    }
    return 10 * Math.log10(out / inb);
  };
  let worst = 0;
  for (const a of [0.05, 0.3, 1, 3]) for (const c of [0, 15]) worst = Math.max(worst, stats(run(speech(a), c)).pk);
  check(worst <= 0.9, `compressor: output peak ${worst.toFixed(3)} (at most 0.9) from quiet to 10 dB too hot, COMP 0 and 15`);
  const s0 = stats(run(speech(0.3), 0)), s12 = stats(run(speech(0.3), 12));
  check(s12.avg - s0.avg > 1.5, `compressor: synthetic voice (a pulse train, harder than speech) +${(s12.avg - s0.avg).toFixed(1)} dB at COMP 12`);
  // a real voice (tmp/speech.wav: 16-bit PCM WAV, not in the repository): talk power over 20 ms frames within 20 dB of the loudest
  const wavPath = new URL("../../tmp/speech.wav", import.meta.url).pathname;
  let wav = null; try { wav = readFileSync(wavPath); } catch { console.log("SKIP compressor on a real voice: no tmp/speech.wav"); }
  if (wav) {
    const dv = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    let p = 12, rate = 0, ch = 1, data = null;
    while (p + 8 <= wav.length) {
      const id = String.fromCharCode(...wav.subarray(p, p + 4)), len = dv.getUint32(p + 4, true);
      if (id === "fmt ") { ch = dv.getUint16(p + 10, true); rate = dv.getUint32(p + 12, true); }
      if (id === "data") { data = [p + 8, Math.min(len, wav.length - p - 8)]; break; }
      p += 8 + len + (len & 1);
    }
    const nIn = data[1] / 2 / ch, nOut = Math.floor(nIn * fs / rate), v = new Float32Array(nOut);
    for (let k = 0; k < nOut; k++) {                        // linear resampling to 50 kHz, the first channel
      const q = k * rate / fs, i = Math.floor(q), f = q - i, a0 = dv.getInt16(data[0] + 2 * ch * i, true), a1 = i + 1 < nIn ? dv.getInt16(data[0] + 2 * ch * (i + 1), true) : a0;
      v[k] = (a0 + (a1 - a0) * f) / 32768;
    }
    const talk = (y) => {
      const fr = 1000, pw = []; let pk = 0;
      for (let k = 0; k + fr <= y.length / 2; k += fr) { let s2 = 0; for (let j = k; j < k + fr; j++) { const q = y[2 * j] ** 2 + y[2 * j + 1] ** 2; s2 += q; pk = Math.max(pk, q); } pw.push(s2 / fr); }
      const mx = Math.max(...pw), act = pw.filter((q) => q > mx / 100);
      return { pk: Math.sqrt(pk), avg: 10 * Math.log10(act.reduce((a, b) => a + b, 0) / act.length) };
    };
    const r0 = talk(run(v, 0)), r6 = talk(run(v, 6)), r12 = talk(run(v, 12));
    check(r12.avg - r0.avg > 5 && Math.max(r0.pk, r6.pk, r12.pk) <= 0.9, `compressor on a real voice (${(nIn / rate).toFixed(0)} s): talk power +${(r6.avg - r0.avg).toFixed(1)} / +${(r12.avg - r0.avg).toFixed(1)} dB at COMP 6 / 12, peak ${Math.max(r0.pk, r6.pk, r12.pk).toFixed(3)}`);
  }
  const o = oob(run(speech(0.3), 12));
  check(o < -40, `compressor: outside 200 .. 2800 Hz at COMP 12 ${o.toFixed(1)} dB`);
  const noise = stats(run(speech(0, false), 12));
  check(noise.pk < 0.01, `compressor: room noise alone (-60 dBFS) comes out at a peak of ${(20 * Math.log10(noise.pk)).toFixed(1)} dBFS (gate)`);
}

{ // locators, distance and bearing (beacon presets)
  const [la, lo] = locToLatLon("JO70UP");
  check(Math.abs(la - 50.6458) < 1e-3 && Math.abs(lo - 15.7083) < 1e-3, `JO70UP centre ${la.toFixed(4)} ${lo.toFixed(4)}`);
  check(latLonToLoc(la, lo) === "JO70UP" && latLonToLoc(...locToLatLon("JN78DU")) === "JN78DU", "locator round trip");
  check(locToLatLon("JZ70") === null && locToLatLon("JO70") !== null, "locator validation");
  const lp = distBearing(locToLatLon("IO91WM"), locToLatLon("JN18EU"));
  check(Math.abs(lp.km - 340) < 15 && Math.abs(lp.deg - 150) < 10, `London-Paris ${lp.km.toFixed(0)} km ${lp.deg.toFixed(0)} deg`);
  const bj = JSON.parse(readFileSync(new URL("../beacons.json", import.meta.url)));
  const inSegment = (f) => (f >= 2320.8 && f <= 2321) || (f >= 5760 && f <= 5761);   // 13 cm, 6 cm (OK beacons near 5760.0)
  check(bj.beacons.every((b) => locToLatLon(b.loc) && inSegment(b.mhz)), `beacons.json: ${bj.beacons.length} beacons (13 cm ${bj.beacons.filter((b) => b.mhz < 3000).length}, 6 cm ${bj.beacons.filter((b) => b.mhz > 3000).length}), valid locators and frequencies`);
}

// QO-100 uplink: the LO below the transponder, NCO within the firmware's 900 kHz; the beacons' slots refused
{
  const n0 = ncoFor(2400.005e6, true), n1 = ncoFor(2400.495e6, true);
  check(n0 === 255000 && n1 === 745000 && QO_LO_HZ < 2400e6 && QO_LO_HZ - n0 < 2400e6 && ncoFor(2320.05e6, false) === 20000,
        `QO-100 NCO ${n0}..${n1} Hz, LO ${QO_LO_HZ / 1e6} MHz, image down to ${(QO_LO_HZ - n1) / 1e6} MHz; 13 cm NCO 20000`);
  check(!qoRefuse(2400.050e6, 2400.053e6) && !qoRefuse(2400.3e6) && qoRefuse(2400.002e6) && qoRefuse(2400.494e6, 2400.497e6) &&
        qoRefuse(2400.243e6, 2400.246e6) && qoRefuse(2400.250e6) && !qoRefuse(2400.2555e6, 2400.2585e6),
        "QO-100 bandplan guard: 2400.050 and 2400.300 ok; edges, the PSK beacon's slot refused");
  check(!qoAmpRefuse(20, false) && qoAmpRefuse(21, false) && !qoAmpRefuse(30, true) && qoAmpRefuse(31, true),
        "QO-100 AMP limit (the spur on 2400.000 MHz): C3 20, C5 30");
}

// the resampler for FT8web (7812.5 -> 12000 Hz): a 1500 Hz tone in pieces of odd lengths stays a clean tone at the new rate
{
  const fin = 7812.5, fout = 12000, f = 1500, N = 7813 * 2, x = new Float32Array(N);
  for (let k = 0; k < N; k++) x[k] = Math.sin(2 * Math.PI * f * k / fin);
  const r = new Resampler(fin, fout), parts = [];
  for (let p = 0; p < N; ) { const m = 97 + (p % 300); parts.push(r.process(x.subarray(p, Math.min(N, p + m)))); p += m; }
  const y = new Float32Array(parts.reduce((s, a) => s + a.length, 0)); let o = 0; for (const a of parts) { y.set(a, o); o += a.length; }
  const d = 2 * fout / fin;                                       // the cubic runs two input samples behind (its 3-sample history)
  let err = 0; for (let k = 10; k < y.length; k++) err = Math.max(err, Math.abs(y[k] - Math.sin(2 * Math.PI * f * (k - d) / fout)));
  check(Math.abs(y.length - N * fout / fin) < 3 && err < 0.06, `Resampler 7812.5 -> 12000: ${y.length} samples of ${(N * fout / fin).toFixed(0)}, max error ${err.toFixed(3)} (cubic)`);
}

// the RTL-SDR on QO-100: a fake dongle whose PLL rounds the LO; a tone 1 kHz above the PSK beacon (IF 739.751 MHz) comes out
// 1 kHz above the centre 10489.750, one 400 kHz away (outside the 64 kS/s stream) is filtered out; the rates keep up
{
  const fsIn = RTL_FS, toneIf = 10489.751e6 - LNB_LO_HZ, farIf = toneIf + 400e3;
  const fake = (lo) => ({
    lo, n: 0,
    async setCenterFrequency(f) { this.lo = f - 137; return this.lo; },
    async setGain() {}, async resetBuffer() {},
    async readSamples(len) {
      const u8 = new Uint8Array(2 * len);
      for (let k = 0; k < len; k++, this.n++) {
        const t = this.n / fsIn, a = 2 * Math.PI * (toneIf - this.lo) * t, b = 2 * Math.PI * (farIf - this.lo) * t;
        u8[2 * k] = Math.round(127.5 + 40 * Math.cos(a) + 40 * Math.cos(b));
        u8[2 * k + 1] = Math.round(127.5 + 40 * Math.sin(a) + 40 * Math.sin(b));
      }
      await new Promise((r) => setImmediate(r));
      return { data: u8.buffer };
    },
  });
  const out = [];
  const r = new RtlRadio((iq) => out.push(iq));
  r.dev = fake(); r.fsIn = fsIn;
  const s = await r.start(10489.75e6 - QO_SHIFT_HZ, 256);
  while (out.reduce((a, x) => a + x.length / 2, 0) < 40000) await new Promise((res) => setTimeout(res, 1));
  await r.stop();
  const iq = new Float32Array(out.reduce((a, x) => a + x.length, 0)); let o = 0; for (const x of out) { iq.set(x, o); o += x.length; }
  const n = 16384, f = new Fft(n), re = new Float64Array(n), im = new Float64Array(n), skip = 4000;
  for (let k = 0; k < n; k++) { re[k] = iq[2 * (skip + k)]; im[k] = iq[2 * (skip + k) + 1]; }
  f.run(re, im);
  const p = (k) => re[(k + n) % n] ** 2 + im[(k + n) % n] ** 2;
  let best = 0; for (let k = 1; k < n; k++) if (p(k) > p(best)) best = k;
  const hz = (best > n / 2 ? best - n : best) * s.fs / n, amp = Math.sqrt(p(best)) / n;
  let rest = 0; for (let k = 0; k < n; k++) if (Math.abs(k - best) > 3) rest = Math.max(rest, p(k));
  const spur = 10 * Math.log10(rest / p(best));
  check(s.fs === 64000 && Math.abs(hz - 1000) < s.fs / n && Math.abs(amp - 40) < 2 && spur < -50,
        `RTL-SDR: ${s.fs} S/s, tone at ${hz.toFixed(1)} Hz (1000), amplitude ${amp.toFixed(1)} (40), worst other bin ${spur.toFixed(1)} dBc; ${s.reply}`);
  for (const decim of [32, 1024]) {
    const q = new RtlRadio(() => {}); q.dev = fake(); q.fsIn = fsIn;
    await q.start(10489.75e6 - QO_SHIFT_HZ, decim); await q.stop();
    const blk = new Uint8Array((await fake(739e6).readSamples(fsIn)).data), t0 = performance.now();
    q._block(blk);
    const ms = performance.now() - t0;
    check(ms < 500, `RTL-SDR decim ${decim} (${fsIn / (decim / 8) / 1e3} kS/s): 1 s of samples in ${ms.toFixed(0)} ms`);
  }
  let err = ""; try { await new RtlRadio(() => {}).start(2320.05e6); } catch (e) { err = e.message; }
  check(/QO-100 downlink only/.test(err), `RTL-SDR refuses 13 cm: ${err}`);
}

console.log(fails ? `${fails} FAILED` : "all passed");
process.exit(fails ? 1 : 0);
