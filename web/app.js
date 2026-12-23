// The page: S3 receiver (spectrum, waterfall, CW audio) and C3 beacon control, through tools/web_bridge.py or Web Serial;
// or the ESP32-C5 NB transceiver (c5nb) on one port, 13 cm and 6 cm, which takes both rows (half duplex).
import { S3Radio, WsPort, pllActual, PROFILES, ncoFor, qoRefuse, qoAmpRefuse, QO_AMP_MAX, QO_SHIFT_HZ } from "./iqs.js";
import { Spectrum, Demod, TxChain, TestTones, Resampler } from "./dsp.js";
import { RtlRadio, isRtl, RTL_USB, LNB_LO_HZ } from "./rtl.js";
import { locToLatLon, latLonToLoc, distBearing } from "./geo.js";

const $ = (id) => document.getElementById(id);
const ESPRESSIF = { usbVendorId: 0x303a };
const FFT_N = 4096;

// Served by tools/web_bridge.py: the boards come through its WebSocket (any browser, no port chooser);
// served by a plain web server: Web Serial with the browser's port chooser.
let bridge = null;
// ?webserial: Web Serial even when the bridge serves the page
const bridgeReady = (new URLSearchParams(location.search).has("webserial") ? Promise.resolve(null)
  : fetch("bridge.json", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null))
  .then((b) => {
    bridge = b;
    if (b) log(`bridge: S3 ${b.ports.s3 ?? "missing"}, C3 ${b.ports.c3 ?? "missing"}` + (b.ports.c5 ? `, C5 ${b.ports.c5}` : ""), "ok");
    return b;
  });

async function pickPort(which) {
  await bridgeReady;
  if (bridge) return new WsPort(`ws://${location.host}${bridge[which]}`);
  return navigator.serial.requestPort({ filters: [ESPRESSIF] });
}

const store = {
  get: (k) => { try { return localStorage.getItem(k) ?? ""; } catch (e) { return ""; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch (e) { /* private window: not kept */ } },
};

const st = {
  s3: null, c3: null,
  fs: 0, centerHz: 0,                       // of the running stream (true, with the GPS correction)
  centerNom: 0,                             // the same on the TCXO's scale (0: no correction follows: DC calibration, demo)
  pps: null, ppsGood: null, gps: null,      // the last GPS 1 PPS measurement, the last one over GPS_MIN_N s, the fix
  listenHz: 2320.05e6,
  spec: null, demod: null,
  audio: null, node: null,
  lastSpec: null, peakDb: -60, floorDb: -120,
  t0: 0, samples: 0,
};

function log(msg, cls = "") {
  const d = document.createElement("div");
  d.textContent = `${new Date().toLocaleTimeString()}  ${msg}`;
  if (cls) d.className = cls;
  $("log").prepend(d);
  while ($("log").childElementCount > 200) $("log").lastChild.remove();
}

/* ------------------------------------------------------------ bands
 * 13 cm on every receiver; 6 cm only on the C5 (the S3 and the C3 do not reach 5.7 GHz). The band sets the defaults of the
 * centre, the listen frequency and the transmitter's F, the presets and the beacons in the list. */
const BANDS = {
  13: { name: "13 cm", fMin: 2300, fMax: 2450, def: 2320.05,
        presets: [["2320.050,2320.050,256", "test beacon 2320.050"], ["2320.890,2320.804,64", "beacon segment 2320.79–2320.99 (250 kS/s)"]] },
  6: { name: "6 cm", fMin: 5650, fMax: 5850, def: 5760.05,
       presets: [["5760.050,5760.050,256", "test beacon 5760.050"], ["5760.900,5760.900,256", "beacon segment, centre 5760.900"]] },
  // QO-100 NB, a split station: every frequency on the page is the downlink (shown = RF + rxShow / txShow); the transmitter
  // goes to the uplink with its LO below the transponder (ncoFor), the beacons' slots refused (qoRefuse). Until the RTL-SDR
  // receiver is in the page, the S3 / C5 hears the uplink on the bench. Presets and op modes follow the bandplan (downlink).
  qo: { name: "QO-100", fMin: 2400, fMax: 2400.5, def: 10489.54, qo: true,
        presets: [["10489.525,10489.525,256", "CW 10489.505–.540"], ["10489.540,10489.540,256", "FT8 10489.540 (digital .540–.580)"],
                  ["10489.700,10489.700,256", "SSB 10489.650–.745"], ["10489.850,10489.850,256", "SSB 10489.755–.990"],
                  ["10489.500,10489.500,256", "beacon CW 10489.500 (RX only)"], ["10489.750,10489.750,256", "beacon PSK 10489.750 (RX only)"],
                  ["10490.000,10490.000,256", "beacon CW 10490.000 (RX only)"]] },
};
// QO-100 op modes: the receiver's mode and filter, where they start (downlink MHz), the rows shown
const QO_MODES = { cw: { mode: "cw", bw: "500", f: 10489.525 }, ssb: { mode: "usb", bw: "300-2700", f: 10489.7 },
                   ft8: { mode: "usb", bw: "200-3000", f: 10489.54 } };
/** What the page shows for an RF frequency: the receiver's (bench: the uplink) and the transmitter's, both as the downlink. */
const rxShow = () => (band().qo ? QO_SHIFT_HZ : 0);
const txShow = () => (band().qo ? QO_SHIFT_HZ : 0);
/** The receiver's centre (RF, Hz) from the centre field. */
const centerRf = () => Number($("center").value) * 1e6 - rxShow();
const band = () => BANDS[$("band").value] || BANDS[13];
function bandUi() {
  const b = band();
  $("dccal").style.display = st.c3?.c5 || b.qo ? "none" : "";
  for (const id of ["qomodel", "qonote", "txfollowl", "c3up"]) $(id).style.display = b.qo ? "" : "none";
  for (const id of ["cwon", "cwoff", "c3textl"]) $(id).style.display = b.qo ? "none" : "";   // no beacon on the satellite
  rtlUi();
  $("c3f").disabled = b.qo && $("txfollow").checked;
  qoRows();
  c3Up();
  showAmpDbm();
  calHint();
  document.title = `NB ${b.name} transceiver`;
  $("title").textContent = `NB ${b.name} TRX`;
  fillPresets();
}
function setBand(key, quiet) {
  $("band").value = key;
  store.set("nb.band", key);
  const b = band(), f = b.def.toFixed(3);
  $("center").value = f; $("c3f").value = f;
  if (b.qo && qoAmpRefuse(Number($("c3amp").value), !!st.c3?.c5)) {   // its spur on 2400.000 MHz
    $("c3amp").value = QO_AMP_MAX[st.c3?.c5 ? "c5" : "c3"];
    if (!quiet) log(`QO-100: AMP ${$("c3amp").value} at most (the spur on 2400.000 MHz); more power from an external PA`, "hint");
  }
  bandUi();
  if (b.qo) qoMode(true);
  else setListen(b.def * 1e6);
  applyHint();
  if (!quiet) { log(`band ${b.name}`); applyCenter(); }
}
/** The rows of the QO-100 op mode (CW, SSB, the FT8 panel); every row elsewhere. */
function qoRows() {
  const qo = band().qo, m = $("qomode").value;
  $("rowcw").style.display = !qo || m === "cw" ? "" : "none";
  $("rowssb").style.display = !qo || m === "ssb" ? "" : "none";
  // the FT8 row also while FT8web is in the panel or connected (its dial may move the band: 13 / 6 cm)
  $("rowft8").style.display = (qo && m === "ft8") || $("ft8box").style.display !== "none" || st.ft8?.origin ? "" : "none";
}
/** A QO-100 op mode: the receiver's mode and filter, its segment (centre and listen), the rows. */
function qoMode(quiet) {
  const q = QO_MODES[$("qomode").value];
  store.set("nb.qomode", $("qomode").value);
  $("mode").value = q.mode; fillFilters(); $("bw").value = q.bw;
  if (st.demod) { const o = demodOptions(); st.demod.setMode(o.mode, o); }
  $("center").value = q.f.toFixed(3);
  setListen(q.f * 1e6 - rxShow());
  qoRows();
  if (!quiet) applyCenter();
}
$("qomode").value = QO_MODES[store.get("nb.qomode")] ? store.get("nb.qomode") : "cw";
$("qomode").onchange = () => { qoMode(); ft8PanelAuto(); };
/** QO-100: the uplink the transmitter goes to, beside F. */
function c3Up() {
  if (band().qo) $("c3up").textContent = `↑ ${((Number($("c3f").value) * 1e6 - txShow()) / 1e6).toFixed(6)}`;
}
$("txfollow").onchange = () => { $("c3f").disabled = band().qo && $("txfollow").checked; if ($("txfollow").checked) setListen(st.listenHz); };
$("band").onchange = () => {
  if ($("band").value === "6" && st.s3 && !st.c3?.c5 && !st.s3.rtl) log("6 cm needs the C5: the S3 and the C3 stop at 2.5 GHz", "err");
  if ($("band").value !== "qo" && st.s3?.rtl) log("the RTL-SDR receives QO-100 only: connect the S3 / C5 for 13 / 6 cm", "err");
  setBand($("band").value);
  ft8PanelAuto();
};

/* ------------------------------------------------------------ S3 */

function disconnectedS3() {
  st.s3 = null; st.pps = null; st.ppsGood = null; st.gps = null; st.centerNom = 0;
  $("gpsl").style.display = "none"; $("gpsinfo").textContent = "";
  $("s3conn").textContent = "Connect S3"; $("s3info").textContent = "not connected"; $("s3info").className = "stat";
  rtlUi();
  $("start").disabled = true; streamUi(false);
  if (st.c3?.c5) disconnectedC3();
  boardUi();
}

/** The rows' names, the rate list and the gain range follow the receiver (S3 or C5). One Connect button finds the boards
 *  (the C5, or the S3 and the C3); a connected board shows its Disconnect button. */
const RATES_S3 = $("rate").innerHTML;
// the RTL-SDR's rates (2.048 MS/s / 4 .. 128), valued as the S3's decimations of 16 MS/s, so the presets' rates fit
const RATES_RTL = '<option value="32,8">512 kS/s · whole transponder</option><option value="64,8">256 kS/s</option>' +
  '<option value="128,8">128 kS/s</option><option value="256,8" selected>64 kS/s</option><option value="512,8">32 kS/s</option>' +
  '<option value="1024,8">16 kS/s</option>';
function boardUi() {
  const c5 = !!st.c3?.c5;
  $("s3conn").style.display = st.s3 ? "" : "none";
  $("c3conn").style.display = st.c3 && !c5 ? "" : "none";
  $("autoconn").style.display = st.s3 && st.c3 ? "none" : "";
  const rates = c5 ? "c5" : st.s3?.rtl ? "rtl" : "s3";
  if (rates !== (st.rates || "s3")) {
    st.rates = rates;
    $("rate").innerHTML = rates === "c5" ? '<option value="8,16" selected>62.5 kS/s · 16 bit</option><option value="8,8">62.5 kS/s · 8 bit</option>'
      : rates === "rtl" ? RATES_RTL : RATES_S3;
  }
  $("gain").max = (st.s3?.rtl ? st.s3.prof : c5 ? PROFILES.c5 : PROFILES.s3).gainMax;
  // the C5 has no AGC in its firmware (GAIN HARDWARE would only fix the gain at 50): manual gain only, until its overload
  // threshold is measured
  const auto = $("gainmode").querySelector('option[value="auto"]');
  auto.disabled = c5;
  auto.textContent = c5 ? "AGC (not on the C5)" : "AGC";
  if (c5 && $("gainmode").value === "auto") $("gainmode").value = "man";
  $("gain").disabled = $("gainmode").value !== "man";
  $("dccal").style.display = c5 || band().qo ? "none" : "";   // QO-100: the LO is below the transponder, its leakage does not matter
  showAmpDbm();
}

/** Opens the S3 on port and checks INFO; throws (with the port closed again) when it is something else. */
async function connectS3(port) {
  if (st.c3 && port === st.c3.port) throw new Error("this port is the C3's: pick the other one");
  if (st.c3?.c5) throw new Error("the C5 is connected: it receives itself");
  const r = new S3Radio(onSamples, (l) => { if (!/^(I \(|PPS |GPS )/.test(l)) log("S3: " + l); });
  r.onPps = (p) => ppsUpdate(p);
  try {
    await r.open(port);
    let info = "";
    for (let i = 0; i < 3 && !info; i++) info = await r.cmd("INFO", (l) => /^(S3SDR|ESP32DATV|C5NB|ERR)/.test(l)).catch(() => "");
    if (info.startsWith("C5NB")) { await r.close(); return connectC5(port); }
    if (!info.startsWith("S3SDR")) throw new Error(info ? `not an S3 with ESP-SDR (${info}): pick the other port` : "the S3 does not answer INFO");
    st.s3 = r;
    $("s3info").textContent = info; $("s3info").className = "stat ok";
    $("s3conn").textContent = "Disconnect S3";
    $("start").disabled = false;
    boardUi();
  } catch (e) {
    await r.close();
    throw e;
  }
}

$("s3conn").onclick = async () => {
  if (st.s3) { await st.s3.close().catch(() => {}); disconnectedS3(); return; }
  await bridgeReady;
  if (bridge?.ports?.c5 && !bridge.ports.s3) { await connectC5(await pickPort("c5")).catch((e) => log("C5: " + e.message, "err")); return; }
  try { await connectS3(await pickPort("s3")); } catch (e) { log("S3: " + e.message, "err"); }
};

/* ------------------------------------------------------------ RTL-SDR (QO-100 downlink)
 * On the QO-100 band an RTL-SDR with an LNB takes the receiver's row (st.s3: RtlRadio, see rtl.js) over WebUSB; the C3 / C5
 * transmits on the uplink beside it (full duplex). The LNB's LO (with the LNB's and the dongle's errors) is set by hand. */
function rtlUi() {
  const qo = band().qo, rtl = !!st.s3?.rtl;
  $("rtlconn").style.display = qo && navigator.usb && !st.s3 ? "" : "none";
  $("lnbl").style.display = qo && (rtl || (!st.s3 && navigator.usb)) ? "" : "none";   // to set before connecting too
  $("qonote").textContent = rtl ? "↓ downlink · RX RTL-SDR" : "↓ downlink shown · RX on the bench (uplink)";
}
function lnbLo() {
  const v = Number($("lnblo").value) * 1e6;
  return v > 9e9 && v < 11e9 ? v : LNB_LO_HZ;
}
$("lnblo").value = (Number(store.get("nb.lnblo")) || LNB_LO_HZ / 1e6).toFixed(6);
$("lnblo").onchange = () => {
  $("lnblo").value = (lnbLo() / 1e6).toFixed(6);
  store.set("nb.lnblo", $("lnblo").value);
  if (st.s3?.rtl) { st.s3.lnbLo = lnbLo(); if (st.s3.streaming) startStream(); }
};
async function connectRtl(dev) {
  if (st.s3) throw new Error(`the ${st.s3.prof.name} is connected: disconnect it first (one receiver at a time)`);
  const r = new RtlRadio(onSamples, (l) => log(l, "err"), () => { streamUi(false); });
  try {
    await r.open(dev);
  } catch (e) {
    await r.close();
    throw new Error(e.message + (/claim|access/i.test(e.message) ? " (Linux: is dvb_usb_rtl28xxu blacklisted and the udev rule there?)" : ""));
  }
  r.lnbLo = lnbLo();
  st.s3 = r;
  $("s3info").textContent = r.info; $("s3info").className = "stat ok";
  $("s3conn").textContent = "Disconnect RTL-SDR";
  $("start").disabled = false;
  if ($("gainmode").value === "man" && Number($("gain").value) > r.prof.gainMax) $("gain").value = 40;
  boardUi(); rtlUi();
  log(`RTL-SDR connected (QO-100 downlink, LNB LO ${$("lnblo").value} MHz)`, "ok");
}
$("rtlconn").onclick = async () => {
  try { await connectRtl(await navigator.usb.requestDevice({ filters: RTL_USB })); }
  catch (e) { if (e.name !== "NotFoundError") log("RTL-SDR: " + e.message, "err"); }    // NotFoundError: the chooser cancelled
};
navigator.usb?.addEventListener("disconnect", (e) => {
  if (st.s3?.rtl && e.device === st.s3.port) { log("RTL-SDR gone (USB)", "err"); st.s3.close().catch(() => {}); disconnectedS3(); }
});

/* ------------------------------------------------------------ C5 (c5nb): receiver and transmitter on one port
 * The C5 takes the S3 row (st.s3: S3Radio with PROFILES.c5) and the C3 row (st.c3: the same port, the C3's commands). It has one
 * radio: any byte ends its stream, so a command for the transmitter stops the stream first (c5Quiet) and the stream comes back
 * after a setting (C5_RESUME_MS later) or after the end of a transmission (SSB END, CW SENT ...). CW ON is the beacon: it keeps
 * the air until Start (or any other command). No DC calibration (it needs a second receiver). */
const C5_TX = /^(SSB ON|CW SEND |CW ON$|BDC TEST on)/;
const C5_RESUME_MS = 600;
async function connectC5(port) {
  if (st.s3 || st.c3) throw new Error("disconnect the S3 and the C3 first: the C5 takes both rows");
  let c3 = null;
  const r = new S3Radio(onSamples, (l) => { if (!/^(I \(|IQS)/.test(l)) log("C5: " + l); }, PROFILES.c5,
                        (fill, under) => { if (c3) { c3.fill = fill; c3.under = under; c3.fillAt = performance.now(); } });
  try {
    await r.open(port);
    let info = "";
    for (let i = 0; i < 3 && !info; i++) info = await r.cmd("INFO", (l) => /^(C5NB|S3SDR|ESP32DATV|ERR)/.test(l)).catch(() => "");
    if (!info.startsWith("C5NB")) throw new Error(info ? `not the C5 NB transceiver (${info})` : "the C5 does not answer INFO");
    r.noGps = true;
    c3 = { c5: r, name: "C5", port, lines: [], writer: { write: (u8) => r.writer.write(u8) } };
    r.onText = (l) => c3Line(c3, l);
    st.s3 = r; st.c3 = c3;
    $("s3info").textContent = info; $("s3info").className = "stat ok";
    $("s3conn").textContent = "Disconnect C5"; $("c3conn").textContent = "Disconnect C5";
    $("start").disabled = false;
    for (const id of ["cwon", "cwoff", "c3set", "c3save", "ptt", "txbtn", "cwsend"]) $(id).disabled = false;
    boardUi();
    await c3send("CW");                                      // its settings (c3.cfg)
    log("C5 connected: receiver and transmitter on one board, half duplex" + ($("band").value === "6" ? ", 6 cm" : ""), "ok");
  } catch (e) {
    await r.close();
    st.s3 = null; st.c3 = null;
    throw e;
  }
}
/** Before a command to the C5: its stream stops (any byte would end it anyway); it comes back after settings, or after a transmission. */
async function c5Quiet(line) {
  clearTimeout(st.c5timer);
  const r = st.s3;
  if (r?.streaming) {
    st.c5resume = true;
    await r.stop().catch(() => {});
    streamUi(false);
  }
  if (/^(CW ON|BDC TEST on)/.test(line)) { st.c5resume = false; return; }   // the beacon keeps the air until Start
  if (!C5_TX.test(line)) c5ResumeSoon(C5_RESUME_MS);
}
function c5ResumeSoon(ms) {
  clearTimeout(st.c5timer);
  if (!st.c5resume) return;
  st.c5timer = setTimeout(() => {
    const c3 = st.c3;
    if (!st.c5resume || !c3?.c5 || st.s3?.streaming) return;
    c5SsbStale(c3);
    const busy = st.tx ? "TX on" : c3.ssbBusy ? "SSB run" : c3.sending ? "CW SEND" : "";
    if (busy) { log(`RX back after the ${busy}`); return; }      // its end (SSB END, CW SENT ...) tries again
    st.c5resume = false;
    log("RX back");
    startStream();
  }, ms);
}
/** An SSB run that left no trace (no fill report for 2 s, no TX on the page): its SSB END was lost; not busy any more. */
function c5SsbStale(c3) {
  if (c3.ssbBusy && !st.tx && performance.now() - (c3.fillAt || c3.ssbAt || 0) > 2000) { c3.ssbBusy = false; log("C5: no SSB END came, taken as ended", "hint"); }
}

// a board that resets or is unplugged: drop it, so that "Connect" starts afresh
navigator.serial?.addEventListener("disconnect", (e) => {
  if (st.s3 && e.target === st.s3.port) { log(`${st.s3.prof.name} gone (reset or USB)`, "err"); disconnectedS3(); }
  if (st.c3 && !st.c3.c5 && e.target === st.c3.port) { log("C3 gone (reset or USB)", "err"); disconnectedC3(); }
});

// The gain can only be set between runs: a running stream is stopped and started again with it (a short dropout).
async function applyGain() {
  $("gain").disabled = $("gainmode").value !== "man";
  if (!st.s3?.streaming || st.calRunning) return;
  await startStream();
  log(`gain ${$("gainmode").value === "man" ? "manual " + $("gain").value : "AGC"} (stream restarted)`);
}
$("gainmode").onchange = applyGain;
$("gain").onchange = applyGain;

// A new centre on a running stream. The in-stream retune of the firmware ("T <MHz> <kHz>", ~9 ms gap) is not used: on the
// bench (ESP-SDR 4128c24, 2026-11-10) it reported a retune (IQSEND) but a line stayed at the same IF after a kHz-only change,
// so the LO had not moved and the page's frequencies were wrong. The stream is restarted instead (well under a second).
const RETUNE_IN_STREAM = false;
async function applyCenter() {
  if (st.demo) { st.centerHz = centerRf(); setListen(st.listenHz); return; }   // ?demo: the synthetic stream follows the centre
  if (!st.s3?.streaming || st.calRunning) return;
  if (!RETUNE_IN_STREAM || $("rate").value !== st.rateKey) { await startStream(); return; }
  try {
    st.centerHz = await st.s3.retune(centerRf());
    setListen(st.listenHz);
    log(`centre ${(st.centerHz / 1e6).toFixed(6)} MHz (retuned in the stream)`);
  } catch (e) { log("retune: " + e.message, "err"); }
}
$("center").onchange = applyCenter;
$("rate").onchange = () => { if (st.s3?.streaming && !st.calRunning) startStream(); };

/* GPS 1 PPS on the S3 (ESP-SDR fork, branch nb-gps), optional: the S3 counts its clock, the shared TCXO, between PPS edges;
 * ppb > 0: the TCXO runs fast, every frequency is ppb higher than set. With the GPS switch on and a measurement over at least
 * GPS_MIN_N seconds, the page shows true frequencies (centre, scale, listen, the C3's F) and gives the S3 and the C3 nominal
 * ones (true / k). When the PPS stops, the last good measurement holds (the TCXO hardly drifts); switched off, without a
 * module or with older firmware, k = 1 and nothing changes. The DC calibration works on nominal frequencies only. While the
 * stream runs the S3 sends a PPS line after each edge; while it is stopped the page asks (PPS?, GPS?). */
const GPS_MIN_N = 4;                                         // seconds averaged before the correction is used
function gpsK() { return $("gpscorr").checked && st.ppsGood ? 1 + st.ppsGood.ppb * 1e-9 : 1; }
/** The running stream's centre follows the correction (a new measurement, the switch). */
function gpsFollow() {
  if (st.centerNom && !st.calRunning) {
    const c = st.centerNom * gpsK();
    if (Math.abs(c - st.centerHz) > 0.2) { st.centerHz = c; setListen(st.listenHz); }
  }
  gpsUi(); applyHint();
}
function ppsUpdate(p) {
  st.pps = { ...p, at: performance.now() };
  if (p.n >= GPS_MIN_N) st.ppsGood = st.pps;
  gpsFollow();
}
function gpsUi() {
  const p = st.pps, g = st.gps, good = st.ppsGood, k = gpsK(), parts = [];
  const live = p && performance.now() - p.at < 5000;
  if (!live && !good && !g?.nmea) { $("gpsinfo").textContent = "no GPS module"; $("gpsinfo").className = "stat"; return; }
  if (g?.nmea) parts.push(g.fix ? `fix, ${g.sats} sats` : "no fix");
  if (!live) parts.push(good ? `no PPS: holding the last (${Math.round((performance.now() - good.at) / 1000)} s ago)` : "no PPS");
  else if (p.n < GPS_MIN_N) parts.push(`PPS ${p.n} s`);
  if (good) parts.push(`TCXO ${good.ppb >= 0 ? "+" : ""}${(good.ppb / 1000).toFixed(3)} ppm (${good.ppb >= 0 ? "+" : ""}${(good.ppb * 2.32).toFixed(0)} Hz at 2320 MHz)`);
  parts.push(k !== 1 ? "corrected" : $("gpscorr").checked ? "not corrected yet" : "correction off");
  $("gpsinfo").textContent = parts.join(", ");
  $("gpsinfo").className = "stat" + (k !== 1 ? (live ? " ok" : " hint") : "");
}
setInterval(() => { if (st.s3 && $("gpsl").style.display !== "none") gpsUi(); }, 1000);   // ages and holdover
$("gpscorr").checked = store.get("nb.gpscorr") !== "0";
$("gpscorr").onchange = () => { store.set("nb.gpscorr", $("gpscorr").checked ? "1" : "0"); gpsFollow(); };
/** "PPS edges valid age_ms last ppb1 ppb4 ppb16 ppb avg" and "GPS A|V hhmmss sats q lat N|S lon E|W" while no stream runs. */
async function gpsPoll() {
  const s3 = st.s3;
  if (!s3 || s3.streaming || s3.noGps || st.calRunning) return;
  try {
    const p = (await s3.cmd("PPS?", (l) => /^(PPS |ERR)/.test(l))).split(" ").map(Number);
    if (st.s3 !== s3 || s3.streaming) return;
    $("gpsl").style.display = "";
    if (p[3] >= 0 && p[3] < 3000) ppsUpdate({ valid: p[2], ppb: p[8], n: Math.min(p[2], p[9]) });
    const g = (await s3.cmd("GPS?", (l) => /^(GPS |ERR)/.test(l))).split(" ");
    const dm = (v, d) => (v === "-" ? null : Number(v.slice(0, d)) + Number(v.slice(d)) / 60);
    st.gps = { nmea: g[1] !== "-", fix: g[1] === "A", sats: Number(g[3]) || 0, lat: dm(g[5] || "-", 2), lon: dm(g[7] || "-", 3) };
    if (st.gps.lat !== null && g[6] === "S") st.gps.lat = -st.gps.lat;
    if (st.gps.lon !== null && g[8] === "W") st.gps.lon = -st.gps.lon;
    if (st.gps.fix && st.gps.lat !== null && st.gps.lon !== null && !$("loc").value.trim()) {   // an empty locator from the fix
      $("loc").value = latLonToLoc(st.gps.lat, st.gps.lon);
      $("loc").dispatchEvent(new Event("change"));
      log(`locator ${$("loc").value} from the GPS on the S3`, "ok");
    }
    gpsUi();
  } catch (e) {
    s3.noGps = true;                                         // firmware without GPS (ERR, or no answer): ask no more
  }
}
setInterval(gpsPoll, 3000);

// One button: Start while stopped, Stop while the stream runs. Restarts from elsewhere (gain, rate, centre, preset,
// calibration) call startStream() and leave the button to follow the stream.
function streamUi(on) {
  $("start").textContent = on ? "Stop" : "Start";
  $("start").classList.toggle("on", on);
  calHint();
}

// The C3's DC correction is lost at every reset of the C3 (its PHY calibrates anew at start): with both boards up and the
// stream running, ask for Calibrate DC until it has run on this connection of the C3.
function calHint() {
  const need = !!(st.s3?.streaming && st.c3 && !st.c3.c5 && !st.c3.calDone && !st.calRunning && !band().qo);   // QO-100: LO outside
  $("dccal").classList.toggle("hint", need);
  if (need && !st.c3.calHinted) {
    st.c3.calHinted = true;
    log("C3 and S3 ready: run Calibrate DC (S3) now (about 25 s; again after every reset of the C3)", "hint");
  }
}
$("start").onclick = () => (st.s3?.streaming ? stopStream() : startStream());

async function startStream() {
  const c3 = st.c3;
  if (c3?.c5) c5SsbStale(c3);
  if (c3?.c5 && (st.tx || c3.ssbBusy || c3.sending)) { log("the C5 is transmitting: the stream starts after it", "hint"); st.c5resume = true; return; }
  clearTimeout(st.c5timer); st.c5resume = false;
  const [decim, bits] = $("rate").value.split(",").map(Number);
  const gain = $("gainmode").value === "man" ? Number($("gain").value) : null;
  try {
    if (st.s3.streaming) await st.s3.stop();
    const k = gpsK();
    const r = await st.s3.start(centerRf() / k, decim, bits, gain);
    st.fs = r.fs; st.centerNom = r.centerHz; st.centerHz = r.centerHz * k; st.rateKey = $("rate").value; st.s3.retunes = 0;
    st.spec = new Spectrum(FFT_N, Math.max(1, Math.round(st.fs / FFT_N / 15)), bits === 16 ? 32768 : 128, drawSpectrum);
    st.demod = newDemod();
    setListen(st.listenHz);
    st.t0 = performance.now(); st.samples = 0; st.rxClk = null;
    log(`stream ${(st.fs / 1e3).toFixed(3)} kS/s, ${bits} bit, centre ${(st.centerHz / 1e6).toFixed(6)} MHz (PLL${k !== 1 ? ", GPS corrected" : ""})`, "ok");
  } catch (e) { log("start: " + e.message, "err"); }
  streamUi(!!st.s3?.streaming);
}

async function stopStream() {
  if (st.rec) recEnd("the stream stopped");
  try { const r = await st.s3.stop(); log(r); } catch (e) { log("stop: " + e.message, "err"); }
  streamUi(!!st.s3?.streaming);
}

/** When the receiver got the last sample of a block that just came, epoch ms. A block's arrival minus the time its samples
 *  span gives when the stream began; the earliest of these over the last 10 s (the block that waited least on the way: USB,
 *  the bridge, the page) is taken, so that blocks queued somewhere do not age the samples. Lost samples move it for 10 s. */
function rxClock(n) {
  const c = st.rxClk ||= { n: 0, win: [] }, now = Date.now();
  c.n += n;
  c.win.push([now, now - c.n / st.fs * 1000]);
  while (c.win[0][0] < now - 10000) c.win.shift();
  let a = Infinity;
  for (const w of c.win) a = Math.min(a, w[1]);
  return a + c.n / st.fs * 1000;
}
function onSamples(iq) {
  const tEnd = rxClock(iq.length / 2);
  st.samples += iq.length / 2;
  if (st.cal) calSamples(iq);
  if (st.rec) recSamples(iq);
  st.spec?.push(iq);
  if (st.demod && (st.node || st.ft8?.origin)) {
    const a = st.demod.process(iq);
    st.audioSamples += a.length;
    if (st.ft8?.origin && a.length) ft8Rx(a, tEnd - st.demod.delay * 1000);
    if (st.node && a.length) st.node.port.postMessage(a, [a.buffer]);
  }
}

/* ------------------------------------------------------------ recording
 * Record: the stream's samples (I, Q as the page has them: RF up = frequency up, counts) for N seconds into BASE.cf32 and a
 * BASE.json sidecar as tools/iqs_record.py writes them, downloaded by the browser (a phone: Downloads). BASE = name_n_board_gG,
 * n counting up in this browser: on a PC, tools/ab_compare.py OUT --report reads OUT_* (a name with "load" for a 50 ohm load:
 * ok0ea_load), tools/cw_analyze.py one of them. A new centre or a stopped stream ends it early (what came is kept). */
function recStart() {
  if (st.rec) { recEnd("stopped"); return; }
  if (!st.s3?.streaming) { log("Record: start the stream first", "err"); return; }
  const secs = Math.max(1, Math.min(600, Number($("recsec").value) || 60));
  const n = Number(store.get("nb.recn") || 0) + 1;
  store.set("nb.recn", String(n));
  const board = st.s3.prof.name.toLowerCase(), gain = $("gainmode").value === "man" ? Number($("gain").value) : "auto";
  const name = ($("recname").value.trim() || "rec").replace(/[^A-Za-z0-9_-]/g, "_");
  st.rec = { base: `${name}_${n}_${board}_g${gain}`, need: Math.round(secs * st.fs), got: 0, buf: new Float32Array(2 * Math.round(secs * st.fs)),
             centerHz: st.centerHz, fs: st.fs, board, gain, secs, t0: new Date() };
  $("rec").textContent = "Stop rec"; $("rec").classList.add("on");
  log(`Record: ${st.rec.base}, ${secs} s at ${(st.centerHz / 1e6).toFixed(6)} MHz`);
}
function recSamples(iq) {
  const r = st.rec;
  if (r.centerHz !== st.centerHz || r.fs !== st.fs) { recEnd("the centre changed"); return; }
  const k = Math.min(iq.length, 2 * (r.need - r.got));
  r.buf.set(iq.subarray(0, k), 2 * r.got);
  r.got += k / 2;
  $("recinfo").textContent = `${(r.got / r.fs).toFixed(0)} / ${r.secs} s`;
  if (r.got >= r.need) recEnd();
}
function recEnd(why) {
  const r = st.rec;
  st.rec = null;
  $("rec").textContent = "Record"; $("rec").classList.remove("on");
  if (!r?.got) { $("recinfo").textContent = ""; return; }
  const meta = { board: r.board, fs: r.fs, lo_hz: r.centerHz, decimation: st.s3?.prof === PROFILES.c5 ? 8 : 0, bits: 16, gain: r.gain,
                 signal_hz: st.listenHz, start_utc: r.t0.toISOString().slice(0, 19) + "+00:00", seconds: r.got / r.fs, samples: r.got,
                 format: "cf32", firmware: r.board === "c5" ? "c5nb IQS" : "esp-sdr IQS", note: `web page Record${why ? ", ended: " + why : ""}`,
                 frames: 0, crc_bad: 0, gaps: 0, gap_samples: 0, flagged: 0, locator: station().loc };
  const save = (data, ext, type) => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([data], { type }));
    a.download = `${r.base}.${ext}`;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  };
  save(r.buf.subarray(0, 2 * r.got), "cf32", "application/octet-stream");
  setTimeout(() => save(JSON.stringify(meta, null, 1), "json", "application/json"), 500);
  $("recinfo").textContent = `${r.base}: ${(r.got / r.fs).toFixed(1)} s saved` + (why ? ` (${why})` : "");
  log(`Record: ${r.base}.cf32 + .json, ${(r.got / r.fs).toFixed(1)} s` + (why ? ` (${why})` : ""), "ok");
}
$("rec").onclick = recStart;

/* ------------------------------------------------------------ tuning */

function setListen(hz) {
  st.listenHz = hz;
  const shown = ((hz + rxShow()) / 1e6).toFixed(6);
  $("listen").value = shown;
  $("lfreq").textContent = shown;
  if (st.demod) st.demod.setOffset(hz - st.centerHz);
  if (band().qo && $("txfollow").checked) {                // QO-100: the transmitter follows (the downlink it will land on)
    $("c3f").value = ((hz + rxShow()) / 1e6).toFixed(6);
    c3Up(); applyHint();
  }
}
$("listen").onchange = () => setListen(Number($("listen").value) * 1e6 - rxShow());
// Receive mode and filter. CW: +-width/2 around the listen frequency, heard at the pitch. USB: the listen frequency is the
// suppressed carrier, the filter passes lo .. hi above it.
const FILTERS = {
  cw: [["250", "250 Hz"], ["500", "500 Hz"], ["1000", "1 kHz"]],
  usb: [["300-2400", "2.1 kHz (300–2400)"], ["300-2700", "2.4 kHz (300–2700)"], ["200-3000", "2.8 kHz (200–3000)"]],
};
const FILTER_DEFAULT = { cw: "500", usb: "300-2700" };
function demodOptions() {
  const mode = $("mode").value, f = $("bw").value;
  if (mode === "usb") { const [lo, hi] = f.split("-").map(Number); return { mode, lo, hi, pitch: Number($("pitch").value) }; }
  return { mode, bw: Number(f), pitch: Number($("pitch").value) };
}
function newDemod() { return new Demod(st.fs, demodOptions()); }
function fillFilters() {
  const mode = $("mode").value;
  $("bw").innerHTML = FILTERS[mode].map(([v, t]) => `<option value="${v}">${t}</option>`).join("");
  $("bw").value = FILTER_DEFAULT[mode];
  $("pitchl").style.display = mode === "cw" ? "" : "none";
}
fillFilters();
$("mode").onchange = () => { fillFilters(); if (st.demod) { const o = demodOptions(); st.demod.setMode(o.mode, o); } };
$("bw").onchange = () => { if (st.demod) { const o = demodOptions(); st.demod.setMode(o.mode, o); } };
$("pitch").onchange = () => { if (st.demod) st.demod.pitch = Number($("pitch").value); };

// the visible span: fs / zoom around the listen frequency (kept inside the band)
function view() {
  const z = Number($("zoom").value), span = st.fs / z;
  let c = st.listenHz - st.centerHz;
  c = Math.max(-st.fs / 2 + span / 2, Math.min(st.fs / 2 - span / 2, c));
  return { lo: c - span / 2, span };
}

// A tap tunes to that place. A drag tunes like a WebSDR: the spectrum moves with the finger (or mouse) and the listen
// frequency stays in the middle of the view (except near the band's edges).
function tuneAt(e) {
  const r = e.target.getBoundingClientRect(), v = view();
  let off = v.lo + (e.clientX - r.left) / r.width * v.span;
  // CW: snap to the strongest bin within +-5 px, +-20 px for a finger (USB: the click is the carrier, no snapping)
  if (st.lastSpec && $("mode").value === "cw") {
    const bin = st.fs / FFT_N, px = v.span / r.width * (e.pointerType === "touch" ? 20 : 5);
    let best = -1e9, bf = off;
    for (let f = off - px; f <= off + px; f += bin) {
      const i = Math.round(f / bin) + FFT_N / 2;
      if (i >= 0 && i < FFT_N && st.lastSpec[i] > best) { best = st.lastSpec[i]; bf = (i - FFT_N / 2) * bin; }
    }
    off = bf;
  }
  setListen(st.centerHz + off);
}
const DRAG_PX = 8;                                        // CSS px of movement before a touch becomes a drag
for (const id of ["spec", "wf"]) {
  let drag = null;
  $(id).addEventListener("pointerdown", (e) => {
    if (!st.fs || e.button) return;
    drag = { id: e.pointerId, x: e.clientX, hz: st.listenHz, hzPerPx: view().span / e.target.getBoundingClientRect().width, moved: false };
    e.target.setPointerCapture(e.pointerId);
  });
  $(id).addEventListener("pointermove", (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x;
    if (!drag.moved && Math.abs(dx) < DRAG_PX) return;
    drag.moved = true;
    setListen(Math.round(drag.hz - dx * drag.hzPerPx));
  });
  $(id).addEventListener("pointerup", (e) => {
    if (drag && e.pointerId === drag.id && !drag.moved) tuneAt(e);
    drag = null;
  });
  $(id).addEventListener("pointercancel", () => { drag = null; });   // e.g. the page scrolled vertically
}
// mouse wheel: fine tuning, 10 Hz per notch (Shift: 100 Hz)
$("wf").addEventListener("wheel", (e) => { e.preventDefault(); setListen(st.listenHz - Math.sign(e.deltaY) * (e.shiftKey ? 100 : 10)); }, { passive: false });

/* ------------------------------------------------------------ audio */

$("audio").onclick = async () => {
  if (st.audio) {
    await st.audio.close().catch(() => {}); st.audio = null; st.node = null;
    $("audio").textContent = "Audio on"; $("audio").classList.remove("on");
    log("audio off");
    return;
  }
  try {
    const rate = st.demod ? st.demod.audioRate : 7812.5;
    const ctx = new AudioContext({ sampleRate: rate });
    await ctx.audioWorklet.addModule("audio-worklet.js");
    const node = new AudioWorkletNode(ctx, "cw-player");
    node.connect(ctx.destination);
    node.port.postMessage({ volume: Number($("vol").value) });
    await ctx.resume();
    st.audio = ctx; st.node = node; st.audioSamples = 0;
    $("audio").textContent = "Audio off"; $("audio").classList.add("on");
    log(`audio: ${ctx.sampleRate} Hz, ${ctx.state}` + (st.demod ? "" : " (no stream yet: press Start)"), "ok");
  } catch (e) { log("audio: " + e.message, "err"); }
};
$("vol").oninput = () => st.node?.port.postMessage({ volume: Number($("vol").value) });
// The receiver keeps playing while transmitting (full duplex, headphones), and its AGC follows the C3, which the S3 hears some
// 70 dB above the noise; its 1 s release would leave it silent for about 10 s afterwards. So the AGC's state from before the
// PTT is put back 0.5 s after the C3's SSB END (the S3's stream and the audio ring run behind).
function rxAgcSave() {
  clearTimeout(st.rxTimer);
  if (!st.agcSaved && st.demod) st.agcSaved = { demod: st.demod, peak: st.demod.peak, gain: st.demod.gain };
}
function rxAgcRestore() {
  clearTimeout(st.rxTimer);
  const t0 = performance.now();
  const poll = () => {
    if (st.tx) return;
    if (st.c3?.ssbBusy && performance.now() - t0 < 5000) { st.rxTimer = setTimeout(poll, 100); return; }
    st.rxTimer = setTimeout(() => {
      const a = st.agcSaved;
      if (st.tx || !a) return;
      if (a.demod === st.demod) { st.demod.peak = a.peak; st.demod.gain = a.gain; }
      st.agcSaved = null;
    }, 500);
  };
  poll();
}

/* ------------------------------------------------------------ drawing */

function fit(canvas) {
  const w = Math.round(canvas.clientWidth * devicePixelRatio), h = Math.round(canvas.clientHeight * devicePixelRatio);
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; return true; }
  return false;
}

const PALETTE = (() => {               // black - blue - cyan - yellow - red - white
  const stops = [[0, 0, 0, 0], [0.25, 0, 0, 160], [0.5, 0, 180, 220], [0.7, 240, 230, 0], [0.88, 255, 60, 0], [1, 255, 255, 255]];
  const p = new Uint8ClampedArray(256 * 3);
  for (let i = 0; i < 256; i++) {
    const x = i / 255;
    let k = 0; while (k < stops.length - 2 && x > stops[k + 1][0]) k++;
    const [x0, ...a] = stops[k], [x1, ...b] = stops[k + 1], t = (x - x0) / (x1 - x0);
    for (let c = 0; c < 3; c++) p[3 * i + c] = a[c] + (b[c] - a[c]) * t;
  }
  return p;
})();

function drawSpectrum(db) {
  st.lastSpec = db;
  const v = view(), bin = st.fs / FFT_N;
  const spec = $("spec"), wf = $("wf");
  fit(spec); const resized = fit(wf);
  const W = spec.width, H = spec.height, ctx = spec.getContext("2d");
  // per pixel: the strongest bin it covers
  const col = new Float32Array(W);
  for (let x = 0; x < W; x++) {
    const f0 = v.lo + x / W * v.span, f1 = v.lo + (x + 1) / W * v.span;
    const i0 = Math.floor(f0 / bin) + FFT_N / 2, i1 = Math.max(i0, Math.ceil(f1 / bin) + FFT_N / 2 - 1);
    let m = -200;
    for (let i = Math.max(0, i0); i <= Math.min(FFT_N - 1, i1); i++) if (db[i] > m) m = db[i];
    col[x] = m;
  }
  // display range: the noise floor (median) up to "range" dB above it, smoothed
  const sorted = Float32Array.from(col).sort();
  const med = sorted[W >> 1];
  st.floorDb += (med - 5 - st.floorDb) * 0.1;
  const range = Number($("range").value), top = st.floorDb + range;
  const y = (d) => H - (d - st.floorDb) / range * H;
  ctx.fillStyle = "#000"; ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = "#33373c"; ctx.lineWidth = 1; ctx.fillStyle = "#8a9097"; ctx.font = `${11 * devicePixelRatio}px monospace`;
  for (let d = Math.ceil(st.floorDb / 10) * 10; d < top; d += 10) {
    ctx.beginPath(); ctx.moveTo(0, y(d)); ctx.lineTo(W, y(d)); ctx.stroke();
    ctx.fillText(`${d} dBFS`, 4, y(d) - 2);
  }
  // frequency grid: a round step for at most 10 lines, one per 70 CSS px (a phone); the labels go on the axis strip
  const lines = Math.max(3, Math.min(10, Math.floor(W / devicePixelRatio / 70)));
  const step = [10, 20, 50, 100, 200, 500, 1e3, 2e3, 5e3, 1e4, 2e4, 5e4, 1e5].find((s) => v.span / s <= lines);
  const ticks = [], sh = rxShow(), c0 = st.centerHz + sh;     // shown frequencies (QO-100: the downlink)
  for (let f = Math.ceil((c0 + v.lo) / step) * step; f < c0 + v.lo + v.span; f += step) {
    const x = (f - c0 - v.lo) / v.span * W;
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke();
    ticks.push([x, f]);
  }
  drawAxis(ticks, step, W, v);
  // listen frequency and filter
  const lx = (st.listenHz - st.centerHz - v.lo) / v.span * W;
  const [pb0, pb1] = st.demod ? st.demod.passband() : [-250, 250];
  ctx.fillStyle = "rgba(255,159,10,0.18)"; ctx.fillRect(lx + pb0 / v.span * W, 0, (pb1 - pb0) / v.span * W, H);
  ctx.strokeStyle = "#ff9f0a"; ctx.beginPath(); ctx.moveTo(lx, 0); ctx.lineTo(lx, H); ctx.stroke();
  if (band().qo && !$("txfollow").checked) {               // QO-100, F by hand: where the own signal comes back (the echo)
    const tx = (Number($("c3f").value) * 1e6 - rxShow() - st.centerHz - v.lo) / v.span * W;
    ctx.strokeStyle = "#ff453a"; ctx.setLineDash([4 * devicePixelRatio, 4 * devicePixelRatio]);
    ctx.beginPath(); ctx.moveTo(tx, 0); ctx.lineTo(tx, H); ctx.stroke(); ctx.setLineDash([]);
  }
  // trace
  ctx.strokeStyle = "#5ac8fa"; ctx.lineWidth = 1.5 * devicePixelRatio; ctx.beginPath();
  for (let x = 0; x < W; x++) { const yy = y(col[x]); x ? ctx.lineTo(x, yy) : ctx.moveTo(x, yy); }
  ctx.stroke();
  // waterfall: shift down one row, new row on top
  const wctx = wf.getContext("2d");
  // a retune that moved the view (same span) moves the history with it, so the old rows stay on their frequencies
  const pv = st.wfView, dx = !resized && pv && pv.span === v.span ? Math.round((pv.lo - v.lo) / v.span * wf.width) : 0;
  st.wfView = v;
  if (!resized) {
    wctx.drawImage(wf, 0, 0, wf.width, wf.height - 1, dx, 1, wf.width, wf.height - 1);
    wctx.fillStyle = "#000";
    if (dx > 0) wctx.fillRect(0, 1, dx, wf.height - 1);
    else if (dx < 0) wctx.fillRect(wf.width + dx, 1, -dx, wf.height - 1);
  }
  const row = wctx.createImageData(wf.width, 1);
  for (let x = 0; x < wf.width; x++) {
    const d = col[Math.floor(x * W / wf.width)];
    const i = Math.max(0, Math.min(255, Math.round((d - st.floorDb) / range * 255)));
    row.data.set([PALETTE[3 * i], PALETTE[3 * i + 1], PALETTE[3 * i + 2], 255], 4 * x);
  }
  wctx.putImageData(row, 0, 0);
  // level of the listened signal, and statistics
  // the strongest bin of the passband (CW: within 2 bins of the listen frequency)
  const [q0, q1] = $("mode").value === "usb" && st.demod ? st.demod.passband() : [-2 * bin, 2 * bin];
  const i0 = Math.round((st.listenHz - st.centerHz + q0) / bin) + FFT_N / 2, i1 = Math.round((st.listenHz - st.centerHz + q1) / bin) + FFT_N / 2;
  let lv = -200;
  for (let i = i0; i <= i1; i++) if (i >= 0 && i < FFT_N && db[i] > lv) lv = db[i];
  const snr = lv - med;
  $("level").textContent = `${lv.toFixed(1)} dBFS, ${snr.toFixed(0)} dB above noise (bin ${bin.toFixed(1)} Hz)`;
  $("meter").style.width = `${Math.max(0, Math.min(100, snr * 2))}%`;
  const s = st.s3?.parser.stats, sec = (performance.now() - st.t0) / 1e3;
  if (s) $("stats").textContent = `${(st.samples / sec / 1e3).toFixed(1)} kS/s · frames ${s.frames} · CRC ${s.crcBad} · gaps ${s.gaps} (${s.gapSamples})` +
    (st.s3.retunes ? ` · retunes ${st.s3.retunes}` : "") +
    (st.audio ? ` · audio ${st.audio.state}, ${st.audioSamples} samples` : "");
}

// The axis strip: ticks with the frequency in MHz (enough decimals for the step), minor ticks, the listen marker.
function drawAxis(ticks, step, W, v) {
  const ax = $("axis");
  fit(ax);
  const c = ax.getContext("2d"), H = ax.height, dpr = devicePixelRatio;
  c.fillStyle = "#101214"; c.fillRect(0, 0, ax.width, H);
  const sx = ax.width / W;
  c.strokeStyle = "#5a6068"; c.lineWidth = 1;
  const c0 = st.centerHz + rxShow();
  for (let f = Math.ceil((c0 + v.lo) / (step / 5)) * (step / 5); f < c0 + v.lo + v.span; f += step / 5) {
    const x = (f - c0 - v.lo) / v.span * ax.width;
    c.beginPath(); c.moveTo(x, 0); c.lineTo(x, 4 * dpr); c.stroke();
  }
  const dec = step >= 1e5 ? 1 : step >= 1e4 ? 2 : step >= 1e3 ? 3 : step >= 100 ? 4 : step >= 10 ? 5 : 6;
  c.fillStyle = "#c8ccd0"; c.font = `${12 * dpr}px ui-monospace, monospace`; c.textAlign = "center"; c.textBaseline = "bottom";
  for (const [x, f] of ticks) {
    const xx = x * sx;
    c.strokeStyle = "#8a9097"; c.beginPath(); c.moveTo(xx, 0); c.lineTo(xx, 8 * dpr); c.stroke();
    c.fillText((f / 1e6).toFixed(dec), xx, H - 2 * dpr);
  }
  const lx = (st.listenHz - st.centerHz - v.lo) / v.span * ax.width;
  c.fillStyle = "#ff9f0a";
  c.beginPath(); c.moveTo(lx - 5 * dpr, 0); c.lineTo(lx + 5 * dpr, 0); c.lineTo(lx, 7 * dpr); c.fill();
  c.textAlign = "right"; c.fillStyle = "#8a9097"; c.font = `${10 * dpr}px ui-monospace, monospace`;
  c.fillText("MHz", ax.width - 3 * dpr, 12 * dpr);
}

/* ------------------------------------------------------------ presets */

// The band's presets, and its beacons of beacons.json (IARU Region 1), nearest first from the locator of row ST (by frequency
// without one). Beacons marked QRT are left out; a beacon last reported years ago shows the year.
fetch("beacons.json").then((r) => r.json()).then((d) => { st.beacons = d.beacons; fillBeacons(); })
  .catch((e) => log("beacons.json: " + e.message, "err"));
function fillPresets() {
  $("bandpresets").replaceChildren(...band().presets.map(([v, t]) => Object.assign(document.createElement("option"), { value: v, textContent: t })));
  fillBeacons();
}
function fillBeacons() {
  if (!st.beacons) return;
  const here = locToLatLon(station().loc), year = new Date().getFullYear(), b0 = band();
  const list = st.beacons.filter((b) => b.status !== "qrt" && b.mhz >= b0.fMin && b.mhz <= b0.fMax).map((b) => ({ ...b, d: here && distBearing(here, locToLatLon(b.loc)) }));
  list.sort((a, b) => (here ? a.d.km - b.d.km : a.mhz - b.mhz));
  const g = $("beaconopts");
  g.label = !list.length ? `no ${b0.name} beacons in the list` : here ? `beacons, nearest to ${station().loc} first` : "beacons (set your locator: nearest first)";
  g.replaceChildren(...list.map((b) => {
    const o = document.createElement("option"), f = b.mhz.toFixed(3);
    const old = b.last && Number(b.last.slice(0, 4)) < year - 2 ? ` (last report ${b.last.slice(0, 4)})` : "";
    o.value = `${f},${f},256`;
    o.textContent = `${b.call} ${f} ${b.loc}` + (b.d ? ` · ${Math.round(b.d.km)} km ${Math.round(b.d.deg)}°` : "") + old;
    return o;
  }));
}

$("preset").onchange = async () => {
  if (!$("preset").value) return;
  const [center, listen, decim] = $("preset").value.split(",");
  $("center").value = center;
  const opt = [...$("rate").options].find((o) => o.value.startsWith(decim + ","));
  if (opt) $("rate").value = opt.value;
  if (Number(decim) <= 64) $("zoom").value = "1";
  setListen(Number(listen) * 1e6 - rxShow());
  await applyCenter();                                    // restart the stream on the new centre
};

/* ------------------------------------------------------------ station */

// Callsign and locator, kept in this browser. No transmitting (beacon, DC calibration, TX) without a callsign.
const CALL_RE = /^(?=.*\d)[A-Z0-9]{1,4}(\/?[A-Z0-9]{1,8})*$/;
const LOC_RE = /^[A-R]{2}\d{2}([A-X]{2}(\d{2})?)?$/;
const MORSE_RE = /^[A-Z0-9/?.,=+\- ]*$/;
function station() {
  const call = $("call").value.trim().toUpperCase(), loc = $("loc").value.trim().toUpperCase();
  return { call: CALL_RE.test(call) ? call : "", loc: LOC_RE.test(loc) ? loc : "", callText: call, locText: loc };
}
function stationUi() {
  const s = station();
  $("call").classList.toggle("bad", !!s.callText && !s.call);
  $("loc").classList.toggle("bad", !!s.locText && !s.loc);
  $("stinfo").textContent = s.call ? `${s.call}${s.loc ? " " + s.loc : ""}` : "set your callsign: needed before the page transmits";
  $("stinfo").className = s.call ? "stat ok" : "stat err";
  $("c3text").value = s.call ? `VVV DE ${s.call}${s.loc ? " " + s.loc : ""}` : "";
  fillBeacons();
  applyHint();
}
$("myloc").onclick = () => {
  if (!navigator.geolocation) { log("no geolocation in this browser", "err"); return; }
  navigator.geolocation.getCurrentPosition((p) => {
    $("loc").value = latLonToLoc(p.coords.latitude, p.coords.longitude);
    $("loc").dispatchEvent(new Event("change"));
    log(`locator ${$("loc").value} from this device's position (±${Math.round(p.coords.accuracy)} m)`, "ok");
  }, (e) => log("position: " + e.message, "err"), { timeout: 20000 });
};
for (const id of ["call", "loc"]) {
  $(id).value = store.get("nb." + id);
  $(id).addEventListener("change", () => { store.set("nb." + id, $(id).value.trim().toUpperCase()); stationUi(); });
}
stationUi();
/** True when a callsign is set; otherwise says so and points at the field. */
function haveCall() {
  if (station().call) return true;
  log("Set your callsign (row ST) before transmitting", "err");
  $("call").focus();
  return false;
}

/* ------------------------------------------------------------ C3 */

function disconnectedC3() {
  const c5 = st.c3?.c5;
  st.c3 = null;
  clearTimeout(st.c5timer); st.c5resume = false;
  if (c5 && st.s3 === c5) disconnectedS3();
  $("c3conn").textContent = "Connect C3"; $("c3info").textContent = "not connected";
  for (const id of ["cwon", "cwoff", "c3set", "c3save", "dccal", "ptt", "txbtn", "cwsend"]) $(id).disabled = true;
  $("cwsend").classList.remove("on"); $("cwinfo").textContent = "";
  if (st.tx) stopTx();
  boardUi();
  calHint();
}

async function closeC3(c3) {
  if (c3.c5) { await c3.c5.close().catch(() => {}); return; }
  c3.closing = true;
  await c3.reader.cancel().catch(() => {});
  await c3.readDone;
  try { c3.writer.releaseLock(); } catch (e) { /* gone */ }
  await c3.port.close().catch(() => {});
}

/** A text line from the transmitter (the C3's own port, or the C5's: logged there). */
function c3Line(c3, l) {
  c3.lines.push(l);
  if (c3.lines.length > 200) c3.lines.splice(0, 100);
  if (l.startsWith("CW ON")) { $("c3info").textContent = l; c3.cfg = parseCwLine(l); applyHint(); }
  if (l.startsWith("SSB END") || l.startsWith("ERR SSB")) {
    c3.ssbBusy = false;
    if (st.tx?.on && st.c3 === c3) { log(`TX: the ${c3.name || "C3"} ended its SSB run (no data for 0.5 s)`, "err"); stopTx(); }
  }
  if (/^(CW SENT|CW SEND STOPPED|ERR CW|ERR beacon)/.test(l)) cwSendDone(l);   // ERR CW [INFO] | ...: firmware without SEND
  if (c3.c5 && /^(OK CW|CW SEND|CW SENT|CW END|TONE)/.test(l)) c3.ssbBusy = false;    // the C5 runs one thing at a time: no SSB now
  if (c3.c5 && /^(SSB END|ERR|CW SENT|CW SEND STOPPED|CW END|BDC TEST timeout|TONE off)/.test(l)) c5ResumeSoon(300);
}

/** Opens the C3 on port; checked with "CW", which only reports (INFO would switch a running beacon off). */
async function connectC3(port) {
  if (st.s3 && port === st.s3.port) throw new Error("this port is the S3's: pick the other one");
  if (st.c3?.c5 || st.s3?.prof === PROFILES.c5) throw new Error("the C5 is connected: it transmits itself");
  await port.open({ baudRate: 115200 });
  try { await port.setSignals({ dataTerminalReady: true, requestToSend: true }); } catch (e) { /* not supported */ }
  const c3 = { name: "C3", port, writer: port.writable.getWriter(), reader: port.readable.getReader(), lines: [] };
  c3.readDone = (async () => {
    let buf = new Uint8Array(0);
    try {
      for (;;) {
        const { value, done } = await c3.reader.read();
        if (done) break;
        const nb = new Uint8Array(buf.length + value.length); nb.set(buf); nb.set(value, buf.length); buf = nb;
        let p = 0;
        for (;;) {
          if (buf[p] === 0xB7) {                                // a fill report of the SSB stream
            if (buf.length - p < 4) break;
            c3.fill = buf[p + 1] | buf[p + 2] << 8; c3.under = buf[p + 3]; c3.fillAt = performance.now();
            p += 4;
            continue;
          }
          const n = buf.indexOf(0x0a, p);
          if (n < 0) break;
          const raw = buf.subarray(p, n);
          p = n + 1;
          if (!raw.every((b) => (b >= 0x20 && b < 0x7f) || b === 0x0d)) continue;
          const l = new TextDecoder().decode(raw).replace(/\r$/, "");
          if (l) { log("C3: " + l); c3Line(c3, l); }
        }
        buf = buf.slice(p);
      }
    } catch (e) { if (!c3.closing) log("C3 read: " + e, "err"); }
    try { c3.reader.releaseLock(); } catch (e) { /* gone */ }
  })();
  await c3.writer.write(new TextEncoder().encode("CW\n"));
  for (let i = 0; i < 15 && !c3.lines.some((l) => l.startsWith("CW ON")); i++) await new Promise((r) => setTimeout(r, 100));
  if (!c3.lines.some((l) => l.startsWith("CW ON"))) {
    await closeC3(c3);
    throw new Error("not a C3 with the cw-beacon firmware: pick the other port");
  }
  if (!st.s3) {                                              // the C5 answers CW as the C3 does: CAPS tells them apart
    await c3.writer.write(new TextEncoder().encode("CAPS\n"));
    for (let i = 0; i < 6 && !c3.lines.some((l) => /^(CAPS|ERR)/.test(l)); i++) await new Promise((r) => setTimeout(r, 100));
    if (c3.lines.some((l) => l.startsWith("CAPS C5NB"))) { await closeC3(c3); return connectC5(port); }
  }
  st.c3 = c3;
  // the board's own beacon timing into the row; without PAUSE in the firmware the field does nothing
  if (c3.cfg?.carrier != null) $("c3carrier").value = c3.cfg.carrier;
  if (c3.cfg?.pause != null) $("c3pause").value = c3.cfg.pause;
  if (c3.cfg?.auto != null) $("c3auto").checked = c3.cfg.auto === 1;
  if (c3.cfg?.pause == null) log("this C3 firmware has no PAUSE: flash the one from this page (row FW)", "err");
  $("c3conn").textContent = "Disconnect C3";
  for (const id of ["cwon", "cwoff", "c3set", "c3save", "dccal", "ptt", "txbtn", "cwsend"]) $(id).disabled = false;
  boardUi();
  calHint();
}

$("c3conn").onclick = async () => {
  if (st.c3) { await closeC3(st.c3); disconnectedC3(); return; }
  await bridgeReady;
  if (bridge?.ports?.c5 && !bridge.ports.c3) { await connectC5(await pickPort("c5")).catch((e) => log("C5: " + e.message, "err")); return; }
  try { await connectC3(await pickPort("c3")); } catch (e) { log("C3: " + e.message, "err"); }
};

/* ------------------------------------------------------------ auto connect
 * Web Serial gives the page no device path and no serial number, and both boards are 303A:1001; but Chrome keeps the ports
 * this page was once allowed (getPorts, no chooser). Each one is asked "CAPS": the S3 (ESP-SDR) answers "CAPS ...", the C3
 * "ERR ? (commands: ...)" without switching its beacon off (the byte pauses a running beacon for 5 s). The chooser comes
 * only when a board is still missing. Through the bridge the ports are known (by MAC). */

async function probe(port) {
  await port.open({ baudRate: 115200 });
  try { await port.setSignals({ dataTerminalReady: true, requestToSend: true }); } catch (e) { /* not supported */ }
  const w = port.writable.getWriter(), r = port.readable.getReader();
  let text = "";
  const reading = (async () => {
    try { for (;;) { const { value, done } = await r.read(); if (done) break; text += new TextDecoder("latin1").decode(value); } } catch (e) { /* closed */ }
  })();
  try {
    // an empty line first: it stops a stream left running on an S3, which drops the rest of what arrives meanwhile
    await w.write(new TextEncoder().encode("\n"));
    await new Promise((res) => setTimeout(res, 400));
    for (let attempt = 0; attempt < 2 && !/CAPS |commands: INFO/.test(text); attempt++) {   // the C5: "CAPS C5NB ..."
      await w.write(new TextEncoder().encode("CAPS\n"));
      for (let i = 0; i < 12 && !/CAPS |commands: INFO/.test(text); i++) await new Promise((res) => setTimeout(res, 100));
    }
  } finally {
    await r.cancel().catch(() => {});
    await reading;
    r.releaseLock(); w.releaseLock();
    await port.close().catch(() => {});
  }
  return /CAPS C5NB/.test(text) ? "c5" : /CAPS /.test(text) ? "s3" : /commands: INFO/.test(text) ? "c3" : null;
}

$("autoconn").onclick = async () => {
  $("autoconn").disabled = true;
  try {
    if (band().qo && !st.s3 && navigator.usb) {              // QO-100: an RTL-SDR this page may use is the receiver
      const d = (await navigator.usb.getDevices()).find(isRtl);
      if (d) await connectRtl(d).catch((e) => log("RTL-SDR: " + e.message, "err"));
    }
    await bridgeReady;
    if (bridge) {
      if (bridge.ports?.c5 && !st.s3 && !st.c3) { await connectC5(await pickPort("c5")).catch((e) => log("C5: " + e.message, "err")); return; }
      if (!st.s3) await connectS3(await pickPort("s3")).catch((e) => log("S3: " + e.message, "err"));
      if (!st.c3) await connectC3(await pickPort("c3")).catch((e) => log("C3: " + e.message, "err"));
      return;
    }
    const used = () => [st.s3?.port, st.c3?.port];
    const tryPorts = async (ports) => {
      for (const p of ports) {
        if (st.s3 && st.c3) return;
        if (used().includes(p)) continue;
        let kind = null;
        try { kind = await probe(p); } catch (e) { log(`port: ${e.message}`, "err"); continue; }
        try {
          if (kind === "c5" && !st.s3 && !st.c3) await connectC5(p);
          else if (kind === "s3" && !st.s3) await connectS3(p);
          else if (kind === "c3" && !st.c3) await connectC3(p);
          else if (!kind) log("a port answered neither as S3, C3 nor C5");
        } catch (e) { log(`${kind}: ${e.message}`, "err"); }
      }
    };
    await tryPorts((await navigator.serial.getPorts()).filter((p) => p.getInfo().usbVendorId === ESPRESSIF.usbVendorId));
    if (!st.s3 || !st.c3) {
      log(`still missing (or the C5): ${[!st.s3 && "S3", !st.c3 && "C3"].filter(Boolean).join(", ")} – allow its port in the dialog (once; Chrome remembers it)`);
      try { await tryPorts([await navigator.serial.requestPort({ filters: [ESPRESSIF] })]); } catch (e) { /* chooser cancelled */ }
    }
    log(st.c3?.c5 ? "auto connect: C5 connected" : `auto connect: ${st.s3?.prof.name ?? "S3"} ${st.s3 ? "connected" : "not found"}, C3 ${st.c3 ? "connected" : "not found"}`, st.s3 && st.c3 ? "ok" : "");
  } finally {
    $("autoconn").disabled = false;
  }
};

// The C3's carrier at its connector against AMP (tinySA, 2026-11-10, tools/c3_power.py; ±2 dB), interpolated in log AMP
const AMP_DBM = [[1, -35.5], [2, -31.0], [3, -27.0], [5, -23.0], [10, -17.0], [20, -11.0], [30, -7.5], [50, -3.5],
                 [100, 2.5], [150, 5.5], [200, 7.5], [300, 10.5], [400, 12.5], [480, 12.5]];
// The C5's (tinySA, 2400.300 MHz, 2026-12-14; AMP 30 and 100 the same at 2320.050 on 2026-12-10; ±1 dB, above 300 not measured)
const AMP_DBM_C5 = [[1, -35.6], [10, -15.6], [30, -5.1], [100, 7.4], [300, 15.9]];
function ampDbm(amp, table = AMP_DBM) {
  const a = Math.max(1, Math.min(480, amp));
  for (let k = 1; k < table.length; k++) {
    const [a0, p0] = table[k - 1], [a1, p1] = table[k];
    if (a <= a1) return p0 + (p1 - p0) * Math.log(a / a0) / Math.log(a1 / a0);
  }
  return table.at(-1)[1];
}
function showAmpDbm() {
  const c5 = !!st.c3?.c5, a = Number($("c3amp").value), p = ampDbm(a, c5 ? AMP_DBM_C5 : AMP_DBM), mw = 10 ** (p / 10);
  $("c3dbmnote").textContent = `dBm at the ${c5 ? "C5" : "C3"}'s connector, measured`;
  $("c3dbm").textContent = `≈ ${p >= 0 ? "+" : "−"}${Math.abs(p).toFixed(1)} dBm (${mw >= 1 ? mw.toFixed(1) + " mW" : (mw * 1000).toFixed(mw < 0.01 ? 1 : 0) + " µW"})` +
    (c5 && a > 300 ? ", not measured" : !c5 && a > 150 ? ", compressed" : "") +
    (band().qo && qoAmpRefuse(a, c5) ? `, QO-100: at most ${QO_AMP_MAX[c5 ? "c5" : "c3"]}` : "");
}
$("c3amp").addEventListener("input", showAmpDbm);
showAmpDbm();

async function c3send(line) {
  const c3 = st.c3;
  if (c3.c5) await c5Quiet(line);
  await c3.writer.write(new TextEncoder().encode(line + "\n"));
}
// F, AMP and the beacon text of the C3 row go to the C3 with Apply, and before CW ON. The C3 answers every CW command with its
// settings ("CW ON 0 ... F <kHz> ... AMP n ... TEXT ..."): Apply lights up while the row differs from them.
function parseCwLine(l) {
  const m = /\bF ([\d.]+) .*\bAMP (\d+) WPM (\d+)\b.*\bTEXT (.*)$/.exec(l), n = /\bNCO (-?\d+)/.exec(l);
  const num = (key) => { const v = new RegExp(`\\b${key} (\\d+)\\b.*\\bTEXT `).exec(l); return v ? Number(v[1]) : null; };   // null: not in this firmware
  return m ? { fkhz: Number(m[1]), amp: Number(m[2]), wpm: Number(m[3]), text: m[4].trim(), nco: n ? Number(n[1]) : null, carrier: num("CARRIER"), pause: num("PAUSE"), auto: num("AUTO") } : null;
}
/** The C3 row's F (true MHz) on the TCXO's scale, for CW SET F. */
const c3Fnom = () => ((Number($("c3f").value) * 1e6 - txShow()) / 1e6 / gpsK()).toFixed(6);
/** The NCO for the row's F: the LO below the transponder on QO-100, else 20 kHz (also back after QO-100). */
const c3Nco = () => ncoFor(Number(c3Fnom()) * 1e6, band().qo);
/** Why the row's F, with an emission bw Hz wide above it, may not go to the QO-100 uplink ("" when it may). */
function qoWhy(bw = 0) {
  if (!band().qo) return "";
  const f = Number($("c3f").value) * 1e6 - txShow(), why = qoRefuse(f, f + bw);
  if (why) return `QO-100: uplink ${(f / 1e6).toFixed(6)} MHz${bw ? ` + ${bw} Hz` : ""} is ${why}`;
  const amp = qoAmpRefuse(Math.round(Number($("c3amp").value)), !!st.c3?.c5);
  return amp && `QO-100: ${amp}`;
}
/** False (and says why) when the row's F may not go to the QO-100 uplink. */
function qoOk(bw = 0) {
  const why = qoWhy(bw);
  if (why) log(why, "err");
  return !why;
}
function c3pending() {
  const cfg = st.c3?.cfg, text = $("c3text").value.trim().toUpperCase();
  const amp = Math.round(Number($("c3amp").value)), fkhz = Number(c3Fnom()) * 1e3;
  const cmds = [];
  if (text && text !== cfg?.text) cmds.push(`CW SET TEXT ${text}`);
  if (amp !== cfg?.amp) cmds.push(`CW SET AMP ${amp}`);
  const wpm = Math.round(Number($("c3wpm").value));
  if (wpm !== cfg?.wpm) cmds.push(`CW SET WPM ${wpm}`);
  for (const [id, key, max] of [["c3carrier", "carrier", 600], ["c3pause", "pause", 3600]]) {
    const v = Math.max(0, Math.min(max, Math.round(Number($(id).value) || 0)));
    if (cfg && cfg[key] !== null && v !== cfg[key]) cmds.push(`CW SET ${key.toUpperCase()} ${v}`);
  }
  const auto = $("c3auto").checked ? 1 : 0;
  if (cfg && cfg.auto !== null && auto !== cfg.auto) cmds.push(`CW SET AUTO ${auto}`);
  if (!cfg || Math.abs(fkhz - cfg.fkhz) > (gpsK() !== 1 ? 0.002 : 0.0005)) cmds.push(`CW SET F ${c3Fnom()}`);   // GPS: the ppb wander a little
  if (cfg?.nco !== c3Nco()) cmds.push(`CW SET NCO ${c3Nco()}`);
  return cmds;
}
function applyHint() { $("c3set").classList.toggle("hint", !!st.c3 && c3pending().length > 0); }
for (const id of ["c3f", "c3amp", "c3text", "c3wpm", "c3pause", "c3carrier", "c3auto"]) $(id).addEventListener("input", applyHint);
$("c3f").addEventListener("input", c3Up);

// ▼ ▲ around a number input, by its step (phones have no spinners); held = repeats, one change event on release.
// Frequencies keep their decimals (2320.050, not 2320.05), also when typed.
function stepper(id, dec) {
  const inp = $(id), wrap = document.createElement("span");
  wrap.className = "stepper";
  inp.replaceWith(wrap);
  const fmt = () => { if (dec !== undefined && inp.value !== "") inp.value = Number(inp.value).toFixed(dec); };
  const mk = (txt, dir) => {
    const b = document.createElement("button");
    b.type = "button"; b.textContent = txt; b.tabIndex = -1;
    b.setAttribute("aria-label", dir > 0 ? "up" : "down");
    let timer = null;
    const step = () => { dir > 0 ? inp.stepUp() : inp.stepDown(); fmt(); inp.dispatchEvent(new Event("input")); };
    const end = () => {
      if (timer === null) return;
      clearTimeout(timer); timer = null;
      inp.dispatchEvent(new Event("change"));
    };
    b.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      if (inp.disabled || timer !== null) return;
      b.setPointerCapture(e.pointerId);
      step();
      const rep = (ms) => { timer = setTimeout(() => { step(); rep(70); }, ms); };
      rep(450);
    });
    for (const ev of ["pointerup", "pointercancel", "lostpointercapture"]) b.addEventListener(ev, end);
    b.addEventListener("contextmenu", (e) => e.preventDefault());
    return b;
  };
  wrap.append(mk("▼", -1), inp, mk("▲", 1));
  inp.addEventListener("change", fmt);
  fmt();
}
stepper("center", 3);
stepper("c3f", 3);
stepper("c3amp");
/** AMP, F and NCO to the transmitter ahead of a transmission (FT8web's dial), so that its start is only SSB ON; after
 *  300 ms without a change, not while it transmits, not to the C5 (a command stops its receiver). */
function c3Prepare() {
  clearTimeout(st.prepTimer);
  st.prepTimer = setTimeout(async () => {
    if (!st.c3 || st.c3.c5 || st.tx || st.c3.ssbBusy || st.c3.sending) return;
    for (const cmd of c3pending().filter((c) => /^CW SET (AMP|F|NCO) /.test(c))) {
      await c3send(cmd); await new Promise((r) => setTimeout(r, 250));
      if (st.tx) return;
    }
  }, 300);
}
/** Sends what differs from the C3's settings; false when the beacon text is not valid Morse. */
async function applyC3() {
  const text = $("c3text").value.trim().toUpperCase();
  if (text && !MORSE_RE.test(text)) { log("beacon text: only A-Z 0-9 / ? . , = - + and spaces", "err"); return false; }
  for (const cmd of c3pending()) {
    await c3send(cmd);
    await new Promise((r) => setTimeout(r, 300));         // the C3 answers each with its settings
  }
  return true;
}
$("cwon").onclick = async () => {
  if (!haveCall() || !qoOk()) return;
  if (band().qo) log("QO-100: the beacon (CW ON) only into a dummy load, not to the satellite", "err");
  if (await applyC3()) await c3send("CW ON");
};
$("cwoff").onclick = () => c3send("CW OFF");
$("c3save").onclick = async () => {
  if (!haveCall() || !(await applyC3())) return;
  await c3send("CW SAVE");
  log($("c3auto").checked ? "saved on the board: the beacon starts at every power-up" : "saved on the board: no transmission at power-up", "ok");
};

// CW SEND: the C3 keys the text once (firmware cw-beacon) and answers CW SENT, or CW SEND STOPPED when a command cut it
// short (CW OFF stops it). One text at a time.
async function cwSend() {
  const text = $("cwtext").value.trim().toUpperCase();
  if (!st.c3 || st.c3.sending || !text) return;
  if (!MORSE_RE.test(text)) { log("CW text: only A-Z 0-9 / ? . , = - + and spaces", "err"); return; }
  if (!haveCall() || !qoOk() || !(await applyC3())) return;
  st.c3.sending = true;
  $("cwsend").disabled = true; $("cwsend").classList.add("on"); $("cwinfo").textContent = "sending…";
  await c3send(`CW SEND ${text}`);
}
function cwSendDone(l) {
  if (!st.c3?.sending) return;
  st.c3.sending = false;
  $("cwsend").disabled = false; $("cwsend").classList.remove("on");
  $("cwinfo").textContent = l.startsWith("CW SENT") ? "sent" : l;
}
$("cwsend").onclick = cwSend;
$("cwtext").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); cwSend(); } });
$("c3set").onclick = () => { if (!$("c3text").value.trim() || haveCall()) applyC3(); };   // F and AMP alone do not transmit

/* ------------------------------------------------------------ DC calibration of the C3 through the S3
 * The C3 sends its LO leakage alone (BDC TEST at its LO); the S3, tuned there, measures that line with a single-bin DFT
 * (0.4 s, after 0.3 s for the new value to settle) while the correction steps through a coordinate search (6 .. 0.4 codes).
 * Bench 2026-11-10: the S3 next to the C3 (ceramic antenna) sees the leakage at the C3's connector through crosstalk, 25 dB
 * above the board's own radiation, and the null it finds is the tinySA's (docs/nb-cw-krok1.md). The PHY calibrates anew at
 * every reset of the C3, so the result holds until the next one; with another antenna or placement check it again. */

function calSamples(iq) {
  const c = st.cal;
  for (let k = 0; k < iq.length; k += 2) {
    if (c.skip > 0) { c.skip--; continue; }
    const co = Math.cos(c.ph), si = Math.sin(c.ph);
    c.re += iq[k] * co + iq[k + 1] * si;
    c.im += iq[k + 1] * co - iq[k] * si;
    c.ph += c.w;
    if (++c.n >= c.need) {
      st.cal = null;
      c.done(20 * Math.log10(Math.hypot(c.re, c.im) / c.n + 1e-12));
      return;
    }
  }
  c.ph %= 2 * Math.PI;
}

function lineLevel(offsetHz) {
  return new Promise((done) => {
    st.cal = { skip: Math.round(0.3 * st.fs), need: Math.round(0.4 * st.fs), n: 0, re: 0, im: 0, ph: 0,
               w: 2 * Math.PI * offsetHz / st.fs, done };          // x e^(-j ph), ph = 2 pi f0 t
  });
}

$("dccal").onclick = async () => {
  if (!st.s3 || !st.c3 || st.c3.c5) { log("DC calibration needs both the S3 and the C3 connected", "err"); return; }
  if (st.calRunning || !haveCall()) return;      // BDC TEST transmits the LO leakage
  st.calRunning = true; calHint();
  $("dccal").disabled = true;
  const prev = { center: $("center").value, rate: $("rate").value, gainmode: $("gainmode").value, gain: $("gain").value, streaming: st.s3.streaming };
  try {
    // the C3's LO from its settings: F and NCO of the CW beacon
    st.c3.lines.length = 0;
    await c3send("CW");
    await new Promise((r) => setTimeout(r, 600));
    const m = st.c3.lines.map((l) => /CW ON (\d).* F ([\d.]+) NCO (-?\d+)/.exec(l)).find(Boolean);
    if (!m) throw new Error("no CW settings from the C3");
    const loKhz = Math.round(Number(m[2]) - Number(m[3]) / 1000);
    const loHz = pllActual(loKhz * 1e3);
    log(`DC calibration: C3 LO ${(loHz / 1e6).toFixed(6)} MHz, BDC TEST on, S3 there (manual gain 50)`);
    // the S3 at the LO, manual gain (the AGC would move between the points)
    if (st.s3.streaming) await st.s3.stop();
    const r = await st.s3.start(loKhz * 1e3, 256, 16, 50);
    st.fs = r.fs; st.centerHz = r.centerHz; st.centerNom = 0;     // the C3's and the S3's nominal frequencies: no GPS correction
    st.spec = new Spectrum(FFT_N, Math.max(1, Math.round(st.fs / FFT_N / 15)), 32768, drawSpectrum);
    st.demod = newDemod();
    setListen(loHz);
    await c3send(`BDC TEST on ${(loKhz / 1e3).toFixed(3)}`);
    await new Promise((r) => setTimeout(r, 2500));
    const off = loHz - st.centerHz;
    const level = async (i, q) => { await c3send(`BDC ${i.toFixed(2)} ${q.toFixed(2)}`); return lineLevel(off); };
    let i0 = 0, q0 = 0, best = await level(i0, q0), n = 1;
    const start = best;
    for (const d of [6, 3, 1.5, 0.75, 0.4]) {
      for (let moved = true; moved;) {
        moved = false;
        for (const [di, dq] of [[d, 0], [-d, 0], [0, d], [0, -d]]) {
          const L = await level(i0 + di, q0 + dq); n++;
          if (L < best - 0.3) { i0 += di; q0 += dq; best = L; moved = true; break; }
        }
      }
      log(`DC calibration: step ${d}: I ${i0.toFixed(2)} Q ${q0.toFixed(2)}, ${best.toFixed(1)} dB`);
    }
    await c3send(`BDC ${i0.toFixed(2)} ${q0.toFixed(2)}`);
    log(`DC calibration done: BDC ${i0.toFixed(2)} ${q0.toFixed(2)} (until the C3 resets), leakage ${(best - start).toFixed(1)} dB `
        + `against 0 0, ${n} points`, "ok");
    st.c3.calDone = true;
  } catch (e) {
    log("DC calibration: " + e.message, "err");
  } finally {
    st.cal = null;
    await c3send("BDC TEST off").catch(() => {});
    // the receiver back as it was
    $("center").value = prev.center; $("rate").value = prev.rate; $("gainmode").value = prev.gainmode; $("gain").value = prev.gain;
    $("gain").disabled = prev.gainmode !== "man";
    try { if (st.s3.streaming) await st.s3.stop(); if (prev.streaming) await startStream(); } catch (e) { /* the user restarts */ }
    streamUi(!!st.s3?.streaming);
    st.calRunning = false;
    $("dccal").disabled = !st.c3;
    calHint();
  }
};

/* ------------------------------------------------------------ FT8web (FT8 / FT4, protocol v1 of FT8web's nb-page-plan.md)
 * FT8web runs in a panel here (iframe) or its own window, CAT mode "NB page", and uses this page as its radio over postMessage:
 * hello -> hello-ack; status every second; rx: the receiver's demodulated audio at 12 kHz (USB, the dial at 0 Hz); tune: the
 * dial (QO-100: the downlink), the listen frequency here and with it the transmitter; tx: one transmission as audio at 50 kHz,
 * sent through the SSB path to the C3 (with every check of the TX row: callsign, the QO-100 bandplan), answered by tx-done;
 * stop. Only FT8web's own origins are listened to and written to: the page transmits on its command. */
const FT8WEB_ORIGINS = [...$("ft8src").options].map((o) => new URL(o.value).origin);
const FT8_FS = 12000, FT8_TX_FS = 50000;
{
  const saved = store.get("nb.ft8src");
  $("ft8src").value = [...$("ft8src").options].some((o) => o.value === saved) ? saved
    : location.hostname === "localhost" ? "http://localhost:3000/" : "https://ft8web.ok1cdj.com/";
  $("ft8src").onchange = () => store.set("nb.ft8src", $("ft8src").value);
}
function ft8Send(msg, transfer = []) {
  const b = st.ft8;
  if (!b?.origin || !b.win || b.win.closed) return;
  try { b.win.postMessage({ nb: 1, ...msg }, b.origin, transfer); } catch (e) { log("FT8web: " + e.message, "err"); }
}
function ft8Status() {
  ft8Send({ type: "status", dialHz: Math.round(st.listenHz + rxShow()), band: $("band").value,
            rx: !!(st.s3?.streaming || st.demo), tx: !!st.c3, txBusy: !!st.tx,
            ...(st.ft8?.rxLat !== undefined ? { rxLatencyMs: Math.round(st.ft8.rxLat) } : {}) });
  if (st.ft8?.win?.closed) { ft8Close("its window was closed"); return; }
  const b = st.ft8;
  if (b?.origin) $("ft8info").textContent = `FT8web: connected (${new URL(b.origin).host}) · audio ${((b.rxSent || 0) / FT8_FS).toFixed(0)} s sent` +
    (b.rxLat !== undefined ? ` · RX ${Math.round(b.rxLat)} ms late` : "") +
    (b.txs ? ` · TX ${b.txOk || 0} of ${b.txs}` : "") + (st.demod ? "" : " · no stream: Start the receiver");
}
function ft8Close(why) {
  if (!st.ft8) return;
  clearInterval(st.ft8.timer);
  if (st.tx?.pcmTx) stopTx();
  st.ft8 = null;
  $("ft8info").textContent = `FT8web: ${why}`;
  qoRows();
}
/** The receiver's audio for FT8web: resampled to 12 kHz, about 100 ms per message; tEnd = when its last sample was on the air
 *  (epoch ms, rxClock less the filters), so t0 is that of its first sample, however long it took to get here. */
function ft8Rx(a, tEnd) {
  const b = st.ft8;
  b.tEnd = tEnd;
  if (!b.rs || b.rsRate !== st.demod.audioRate) { b.rs = new Resampler(st.demod.audioRate, FT8_FS); b.rsRate = st.demod.audioRate; b.acc = []; b.n = 0; }
  const y = b.rs.process(a);
  b.acc.push(y); b.n += y.length;
  if (b.n < FT8_FS / 10) return;
  const pcm = new Float32Array(b.n); let o = 0;
  for (const c of b.acc) { pcm.set(c, o); o += c.length; }
  b.acc = []; b.n = 0;
  b.rxSent = (b.rxSent || 0) + pcm.length;
  const lat = Date.now() - b.tEnd;                          // how old its newest sample is
  b.rxLat = b.rxLat === undefined ? lat : 0.9 * b.rxLat + 0.1 * lat;
  ft8Send({ type: "rx", pcm, t0: b.tEnd - pcm.length / FT8_FS * 1000 }, [pcm.buffer]);
}
/** FT8web's dial: the band follows it (the QO-100 downlink -> profile QO-100, op FT8), then the listen frequency. */
function ft8Tune(hz) {
  const mhz = hz / 1e6, b = st.ft8;
  const uplink = mhz >= 2400 && mhz <= 2400.5;            // inside 13 cm, but QO-100's uplink: the dial has to be the downlink
  const want = uplink ? null : mhz >= 10489.4 && mhz <= 10490.1 ? "qo"
    : Object.keys(BANDS).find((k) => !BANDS[k].qo && mhz >= BANDS[k].fMin && mhz <= BANDS[k].fMax);
  if (!want) {
    const why = uplink ? `${mhz.toFixed(6)} MHz is QO-100's uplink: dial the downlink (10489.5-10490, uplink + 8089.5 MHz)`
      : `${mhz.toFixed(6)} MHz is outside this page's bands (13 cm, 6 cm, QO-100 10489.5-10490)`;
    if (b.badTune !== hz) log(`FT8web: ${why}`, "err");
    b.badTune = hz;
    ft8Send({ type: "error", why });
    ft8Status();                                          // FT8web takes the page's dial back
    return;
  }
  b.badTune = 0;
  if ($("band").value !== want) {
    if (want === "qo") { $("qomode").value = "ft8"; store.set("nb.qomode", "ft8"); }
    setBand(want, true);
    log(`FT8web: band ${BANDS[want].name}${want === "qo" ? ", op FT8" : ""}`);
  } else if (want === "qo" && $("qomode").value !== "ft8") { $("qomode").value = "ft8"; store.set("nb.qomode", "ft8"); qoRows(); }
  const rf = hz - rxShow();
  if ($("mode").value !== "usb") { $("mode").value = "usb"; fillFilters(); $("bw").value = "200-3000"; if (st.demod) { const o = demodOptions(); st.demod.setMode(o.mode, o); } }
  setListen(rf);
  if (!band().qo || !$("txfollow").checked) { $("c3f").value = (hz / 1e6).toFixed(6); c3Up(); applyHint(); }
  c3Prepare();
  if (st.fs && Math.abs(rf - st.centerHz) > 0.35 * st.fs) {   // outside the stream: a new centre (the dial in the middle)
    $("center").value = (hz / 1e6).toFixed(3);
    applyCenter();
  }
  ft8Status();                                            // FT8web holds its dial until a status confirms it
}
function ft8Tx(m) {
  const b = st.ft8;
  b.txs = (b.txs || 0) + 1;
  const id = m.id;                                         // returned in its tx-done (FT8web matches them)
  const done = (ok, why, lateMs = 0) => {
    if (ok) b.txOk = (b.txOk || 0) + 1;
    else if (why !== "superseded") log(`FT8web TX not sent: ${why}`, "err");
    ft8Send({ type: "tx-done", ...(id !== undefined ? { id } : {}), ok, ...(why ? { why } : {}), lateMs });
  };
  if (!(m.pcm instanceof Float32Array) || m.fs !== FT8_TX_FS) return done(false, `audio at ${FT8_TX_FS} S/s expected`);
  // FT8 is 12.64 s, FT4 5.04 s and FT8web sends all of it: shorter audio was made at another rate (12 kHz is 4.2 times short)
  if (m.pcm.length < 4.5 * FT8_TX_FS)
    return done(false, `audio of ${(m.pcm.length / FT8_TX_FS).toFixed(2)} s at ${FT8_TX_FS} S/s, shorter than FT4's 5.04 s: made at another rate?`);
  if (!st.c3) return done(false, "no transmitter connected in the NB page");
  if (st.tx?.pcmTx) { st.tx.err = "superseded"; stopTx(); }   // the last one began late and still runs: this slot's wins
  if (st.tx) return done(false, "the NB page is transmitting already");
  if (!station().call) return done(false, "no callsign set in the NB page");
  const why = qoWhy(3000);
  if (why) return done(false, why);
  const ahead = m.startAt - Date.now();                    // sent ahead of its slot: the page waits for startAt
  if (!(ahead < 3000)) return done(false, `startAt ${Math.round(ahead)} ms ahead (at most 3 s; the clocks?)`);
  log(`FT8web: TX ${(m.pcm.length / FT8_TX_FS).toFixed(1)} s at ${m.audioFreq} Hz` + (ahead > 0 ? `, ${Math.round(ahead)} ms ahead of its start` : ""));
  startTx({ pcm: m.pcm, startAt: m.startAt,
            done: (tx) => done(!!tx.complete, tx.complete ? "" : tx.err || "stopped", Math.round(tx.lateMs || 0)) });
}
window.addEventListener("message", (e) => {
  if (!FT8WEB_ORIGINS.includes(e.origin)) return;
  const m = e.data;
  if (!m || typeof m !== "object" || m.nb !== 1) return;
  if (st.ft8?.origin && (e.source !== st.ft8.win || e.origin !== st.ft8.origin)) return;   // one FT8web at a time
  if (m.type === "hello") {
    if (!st.ft8?.origin) {
      st.ft8 = { ...(st.ft8 || {}), win: e.source, origin: e.origin };
      st.ft8.timer = setInterval(ft8Status, 1000);
      log(`FT8web connected (${e.origin}${m.ver ? `, v${m.ver}` : ""})`, "ok");
      qoRows();
    }
    $("ft8info").textContent = `FT8web: connected (${new URL(e.origin).host})`;
    ft8Send({ type: "hello-ack", page: "nb", ver: 1, band: $("band").value, rxFs: FT8_FS });
    ft8Status();
    return;
  }
  if (!st.ft8?.origin) return;
  if (m.type === "tune" && Number.isFinite(m.hz)) ft8Tune(m.hz);
  else if (m.type === "tx") ft8Tx(m);
  else if (m.type === "stop") { if (st.tx?.pcmTx) stopTx(); }
});
// The panel is remembered (nb.ft8panel): it opens by itself with op FT8 (QO-100), and closes when the op changes.
const ft8PanelShown = () => $("ft8box").style.display !== "none";
function ft8PanelOpen() {
  ft8Close("connecting…");
  st.ft8 = { win: null, origin: null };
  $("ft8frame").src = $("ft8src").value;
  $("ft8box").style.display = ""; $("ft8panel").classList.add("on");
  $("ft8info").textContent = "FT8web: loading… (CAT mode \"NB page\" in its settings)";
}
function ft8PanelClose(why) {
  $("ft8box").style.display = "none"; $("ft8frame").src = "about:blank"; $("ft8panel").classList.remove("on");
  ft8Close(why);
}
/** The user's op / band choice: with op FT8 (QO-100) the remembered panel opens, with another op it closes (the choice stays
 *  remembered). Not on FT8web's own dial (that would unload the FT8web that sent it), not while FT8web is in a window. */
function ft8PanelAuto() {
  if (st.ft8?.origin && st.ft8.win !== $("ft8frame").contentWindow) return;   // FT8web connected through a window: leave it
  const ft8 = band().qo && $("qomode").value === "ft8";
  if (ft8 && store.get("nb.ft8panel") === "1" && !ft8PanelShown()) ft8PanelOpen();
  else if (!ft8 && ft8PanelShown()) ft8PanelClose("panel closed (op is not FT8)");
}
$("ft8panel").onclick = () => {
  if (ft8PanelShown()) { store.set("nb.ft8panel", "0"); ft8PanelClose("panel closed"); return; }
  store.set("nb.ft8panel", "1");
  ft8PanelOpen();
};
$("ft8src").addEventListener("change", () => { if (ft8PanelShown()) ft8PanelOpen(); });   // another FT8web: reload the panel
$("ft8win").onclick = () => {
  store.set("nb.ft8panel", "0");
  if (ft8PanelShown()) ft8PanelClose("panel closed");
  ft8Close("connecting…");
  const w = window.open($("ft8src").value, "ft8web");
  if (!w) { log("FT8web: the browser blocked the window", "err"); return; }
  st.ft8 = { win: null, origin: null };
  $("ft8info").textContent = "FT8web: window opened (CAT mode \"NB page\" in its settings)";
};

/* ------------------------------------------------------------ USB transmit through the C3 (SSB ON)
 * The page makes the analytic USB signal at the C3's rate (50 kS/s): the microphone or an audio file through TxChain (band pass
 * 300-2700 Hz, leveler with a noise gate, COMP: envelope clipper, limiter), or test tones directly; the int16 I, Q pairs go to the C3 after its OK line. The C3's fill reports pace the
 * stream of files and tones: topped up to about TX_FILL pairs. The microphone runs in real time and its chunks go out as
 * they come; the pairs still queued for the C3 are counted by the page's clock (the fill reports come late), silence is
 * added only when that queue has run dry and a chunk is dropped when it holds more than MIC_MAX (latency). Stopping the stream is the PTT: the C3 goes off 0.5 s later by itself.
 * The C3 transmits at its F and AMP: into a dummy load or an attenuator only. */
/** setInterval at a pace that a hidden or covered window keeps: Chrome stretches a page's own timers there (up to 1 s), which
 *  starved the transmitter (the C3 ends its run after 0.5 s without data); a worker's timer is not stretched. */
const TICKER = URL.createObjectURL(new Blob(["onmessage = (e) => setInterval(() => postMessage(0), e.data);"], { type: "text/javascript" }));
function tick(fn, ms) { const w = new Worker(TICKER); w.onmessage = fn; w.postMessage(ms); return w; }
const TX_FILL = 4000;                                        // pairs in the C3's ring (8192 = 164 ms) the stream aims at
const MIC_Q = 2000, MIC_MAX = 5000;                          // the microphone: queued pairs after a dry queue (40 ms), most (100 ms)
/** Pairs sent and not yet played by the C3 (its ring and on the way), by the page's clock at its rate; a fresh fill report
 * that is clearly higher wins (the C3 played slower). */
function queued(tx) {
  const now = performance.now(), c3 = st.c3;
  tx.q = Math.max(0, tx.q - (now - tx.qt) * tx.fs / 1000); tx.qt = now;
  if (c3 && now - c3.fillAt < 50 && c3.fill > tx.q + 1500) tx.q = c3.fill;
  return tx.q;
}
function showTxUi() {
  const s = $("txsrc").value;
  $("txtl").style.display = s === "tone" || s === "two" ? "" : "none";
  $("txt2").style.display = s === "two" ? "" : "none";
  $("txfl").style.display = s === "file" ? "" : "none";
  for (const id of ["txgl", "txcl", "txil"]) $(id).style.display = s === "mic" || s === "file" ? "" : "none";
}
$("txsrc").onchange = showTxUi;
showTxUi();
$("txgain").onchange = () => st.tx?.chain?.setGainDb(Number($("txgain").value));
const compDb = () => Math.max(0, Math.min(15, Number($("txcomp").value) || 0));
$("txcomp").value = store.get("txcomp") || "0";
$("txcomp").onchange = () => { $("txcomp").value = compDb(); store.set("txcomp", String(compDb())); st.tx?.chain?.setCompDb(compDb()); };

function sendPairs(tx, iq) {                                 // Float32 interleaved I, Q in -1..1 -> int16 LE to the C3
  if (!tx.running || !st.c3) return;
  const v = new Int16Array(iq.length);
  let pk = 0;
  for (let k = 0; k < iq.length; k++) v[k] = Math.round(Math.max(-1, Math.min(1, iq[k])) * 32767);
  for (let k = 0; k < iq.length; k += 2) pk = Math.max(pk, Math.hypot(iq[k], iq[k + 1]));
  tx.peak = Math.max(pk, tx.peak * 0.9);
  tx.sent += iq.length / 2;
  if (tx.qt) { queued(tx); tx.q += iq.length / 2; }
  const c3 = st.c3;
  tx.writes = tx.writes.then(() => c3.writer.write(new Uint8Array(v.buffer))).catch((e) => log("TX write: " + e.message, "err"));
}

/** pcmTx: a transmission from FT8web ({ pcm: Float32Array at 50 kHz, startAt: epoch ms, done(tx) }), else the SSB row's source. */
async function startTx(pcmTx = null) {
  if (st.tx || !st.c3 || !haveCall() || !qoOk(3000)) return;      // USB: up to 3 kHz above F
  const src = pcmTx ? "FT8web" : $("txsrc").value;
  const tx = st.tx = { src, running: true, sent: 0, peak: 0, writes: Promise.resolve(), t0: performance.now(), pcmTx };
  const released = () => !tx.running || st.tx !== tx;
  try {
    $("txbtn").textContent = "TX off"; $("txbtn").classList.add("on"); $("ptt").classList.add("on");
    rxAgcSave();
    // the previous run first has to end (0.5 s after its last data): in SSB mode the C3 takes every byte as audio
    for (let i = 0; i < 40 && st.c3.ssbBusy; i++) await new Promise((r) => setTimeout(r, 100));
    if (st.c3.ssbBusy) throw new Error("the C3 is still in its last SSB run");
    if (released()) return;
    // the source is ready before SSB ON: the C3 ends its run 0.5 s without data (3 s before the first), and the microphone
    // (its permission prompt, the worklet) or a file can take longer than that
    const FS = 50000;                                         // the C3's SSB rate (checked against its OK line)
    let tones = null, audio = null, pending = [];
    if (pcmTx) {                                              // FT8 / FT4: no leveler work, no clipper; 150-3050 Hz
      tx.chain = new TxChain(FS, { lo: 150, hi: 3050, maxGainDb: 0 });
      audio = pcmTx.pcm;
    } else if (src === "tone" || src === "two") {
      tones = new TestTones(FS, src === "tone" ? [Number($("txt1").value)] : [Number($("txt1").value), Number($("txt2").value)]);
    } else {
      tx.chain = new TxChain(FS, { gainDb: Number($("txgain").value), compDb: compDb() });
      tx.ctx = new AudioContext({ sampleRate: FS });
      if (src === "mic") {
        tx.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
        await tx.ctx.audioWorklet.addModule("audio-tx-worklet.js");
        if (released()) { tx.stream.getTracks().forEach((t) => t.stop()); tx.ctx.close().catch(() => {}); return; }   // let go meanwhile
        tx.node = new AudioWorkletNode(tx.ctx, "tx-capture", { numberOfOutputs: 0 });
        tx.ctx.createMediaStreamSource(tx.stream).connect(tx.node);
        tx.ctx.resume();                                      // not awaited: without a user gesture it would wait forever
        let acc = [], n = 0;
        tx.node.port.onmessage = (e) => {
          if (!tx.running) return;
          acc.push(e.data); n += e.data.length;
          if (n < 500) return;                                // about 10 ms
          const a = new Float32Array(n); let o = 0; for (const c of acc) { a.set(c, o); o += c.length; } acc = []; n = 0;
          const iq = tx.chain.process(a);
          if (!tx.on) { pending = [iq]; return; }               // before OK SSB: only the newest chunk is kept
          for (const p of pending.splice(0)) sendPairs(tx, p);
          const q = queued(tx), now = performance.now();
          if (tx.lastChunk) tx.maxGap = Math.max(tx.maxGap || 0, now - tx.lastChunk);
          tx.lastChunk = now;
          if (q > MIC_MAX) { tx.drops = (tx.drops || 0) + 1; return; }   // after a stall of the page: drop, so that the latency stays low
          if (q < 100) { tx.gaps = (tx.gaps || 0) + 1; sendPairs(tx, new Float32Array(2 * Math.round(MIC_Q - q))); }   // run dry: one gap, then the margin again
          sendPairs(tx, iq);
        };
      } else {
        const f = $("txfile").files[0];
        if (!f) throw new Error("choose an audio file first");
        audio = (await tx.ctx.decodeAudioData(await f.arrayBuffer())).getChannelData(0);
      }
    }
    if (released()) { tx.ctx?.close().catch(() => {}); return; }
    // AMP, F, NCO only when they differ from the transmitter's (each takes 250 ms; FT8web's are sent ahead, see c3Prepare)
    for (const cmd of c3pending().filter((c) => /^CW SET (AMP|F|NCO) /.test(c))) {
      await c3send(cmd); await new Promise((r) => setTimeout(r, 250));
    }
    if (released()) return;
    st.c3.lines.length = 0; st.c3.fill = 0; st.c3.under = 0;
    st.c3.ssbBusy = true; st.c3.ssbAt = performance.now();
    await c3send("SSB ON");
    let ok = null;
    for (let i = 0; i < 300 && !ok; i++) { await new Promise((r) => setTimeout(r, 10)); ok = st.c3.lines.find((l) => /^(OK SSB|ERR)/.test(l)); }
    if (!ok || ok.startsWith("ERR")) throw new Error(ok || "no OK SSB from the C3");
    const fs = Number((/RATE (\d+)/.exec(ok) || [0, FS])[1]);
    if (fs !== FS) throw new Error(`the C3 runs SSB at ${fs} S/s, the page at ${FS}`);
    if (released()) { tx.running = true; sendPairs(tx, new Float32Array(2 * 500)); tx.running = false; return; }   // a short tap: 10 ms, then off
    tx.fs = fs; tx.q = 0; tx.qt = performance.now();
    sendPairs(tx, new Float32Array(2 * MIC_Q));                  // 40 ms of silence first: no underrun at the start
    tx.on = true;
    if (tones) {
      tx.pump = tick(() => { if (tx.running && (st.c3.fill || 0) < TX_FILL) sendPairs(tx, tones.next(1250)); }, 10);
    } else if (audio) {
      let pos = 0;
      // FT8web: its first sample at startAt (epoch ms). Sent ahead: silence until then (the 40 ms above count). Late: all of
      // it however late (a few hundred ms = DT), skipping the start would cut FT4's data symbols (48 ms each).
      if (pcmTx) {
        const lead = Math.round((pcmTx.startAt - Date.now()) / 1000 * fs) - MIC_Q;
        tx.lateMs = Math.max(0, -lead / fs * 1000);
        if (lead > 0) { const a = new Float32Array(lead + audio.length); a.set(audio, lead); audio = a; }
      }
      tx.pump = tick(() => {
        if (!tx.running || (st.c3.fill || 0) >= TX_FILL) return;
        if (pos >= audio.length) { tx.complete = true; stopTx(); return; }
        sendPairs(tx, tx.chain.process(audio.subarray(pos, pos + 1250))); pos += 1250;
      }, 10);
    }
    if (released()) { tx.pump?.terminate(); return; }
    tx.status = setInterval(() => {
      const cs = tx.chain?.takeStats();
      $("txinfo").textContent = `${src}, ${(tx.sent / fs).toFixed(1)} s sent, queued ${(queued(tx) / fs * 1e3).toFixed(0)} ms, ` +
        `C3 ring ${st.c3?.fill ?? "-"} pairs, underruns ${st.c3?.under ?? "-"}` +
        (src === "mic" ? `, gaps ${tx.gaps || 0}, drops ${tx.drops || 0}, longest wait ${(tx.maxGap || 0).toFixed(0)} ms` : "") +
        (cs ? `, level ${cs.levelDb >= 0 ? "+" : ""}${cs.levelDb.toFixed(0)} dB, limiter ${cs.grDb.toFixed(1)} dB` : "");
      $("txmeter").style.width = `${Math.min(100, tx.peak * 100)}%`;
      if (cs) $("txin").style.width = `${Math.max(0, Math.min(100, (cs.inDb + 60) / 60 * 100))}%`;
    }, 200);
    log(`TX on: ${ok.slice(0, 90)}`, "ok");
  } catch (e) {
    log("TX: " + e.message, "err");
    tx.err = e.message;
    if (/no OK SSB/.test(e.message) && st.c3) st.c3.ssbBusy = false;      // nothing started: do not wait for an SSB END
    if (st.tx === tx) stopTx();
  }
}

function stopTx() {
  const tx = st.tx;
  if (!tx) return;
  tx.pcmTx?.done(tx);
  // the C3 ends 0.5 s after the last data (3 s when none came): ssbBusy until its SSB END
  tx.running = false;
  tx.pump?.terminate(); clearInterval(tx.status);
  tx.stream?.getTracks().forEach((t) => t.stop());
  tx.ctx?.close().catch(() => {});
  st.tx = null;
  rxAgcRestore();
  $("txbtn").textContent = "TX on"; $("txbtn").classList.remove("on"); $("ptt").classList.remove("on");
  $("txmeter").style.width = "0%"; $("txin").style.width = "0%";
  log(`TX off (the ${st.c3?.name || "C3"} stops 0.5 s after the last data)`);
}

$("txbtn").onclick = () => (st.tx ? stopTx() : startTx());
// held = transmit; the pointer is captured, so a finger sliding a little off the button does not end it, and a long touch
// does not open Android's copy menu
$("ptt").addEventListener("pointerdown", (e) => { e.preventDefault(); $("ptt").setPointerCapture(e.pointerId); startTx(); });
for (const ev of ["pointerup", "pointercancel", "lostpointercapture"]) $("ptt").addEventListener(ev, () => { if (st.tx) stopTx(); });
$("ptt").addEventListener("contextmenu", (e) => e.preventDefault());
// Tab is the PTT key: held = transmit (its focus moving is given up on this page; the key repeat is ignored)
let tabPtt = false;
window.addEventListener("keydown", (e) => {
  if (e.key !== "Tab") return;
  e.preventDefault();
  if (e.repeat || tabPtt || !st.c3 || $("ptt").disabled) return;
  tabPtt = true;
  startTx();
});
window.addEventListener("keyup", (e) => {
  if (e.key !== "Tab" || !tabPtt) return;
  e.preventDefault();
  tabPtt = false;
  if (st.tx) stopTx();
});
window.addEventListener("blur", () => { if (tabPtt) { tabPtt = false; if (st.tx) stopTx(); } });   // the window lost the key

// The flasher (ESP Web Tools) needs Web Serial and free ports: not through a bridge (the Android app, tools/web_bridge.py).
const HOSTED = "https://copykatze.github.io/ESP32-13cm-NB/";
// The bridge's protocol version (/bridge.json "version", none before it existed): a newer page may need a newer app.
const BRIDGE_MIN = 1;
bridgeReady.then((b) => {
  if (b && (b.version ?? 0) < BRIDGE_MIN)
    log(`this page needs a newer bridge (version ${BRIDGE_MIN}, have ${b.version ?? 0}): update the NB TRX app / tools/web_bridge.py`, "err");
  if (!b) { import("./vendor/esp-web-tools/install-button.js").catch((e) => log("flasher: " + e.message, "err")); return; }
  $("fwrow").replaceChildren(Object.assign(document.createElement("b"), { textContent: "FW" }),
    Object.assign(document.createElement("span"), { className: "stat",
      innerHTML: `Flash the boards from a computer (Chrome / Edge): <a href="${HOSTED}" target="_blank" rel="noopener">${HOSTED}</a>` }));
});
bridgeReady.then((b) => { if (!b && !("serial" in navigator)) log("Without the bridge (tools/web_bridge.py) this needs Web Serial: Chrome or Edge on a computer (https or http://localhost).", "err"); });

// ?demo: no board; a synthetic stream (noise and a keyed tone 1 kHz above the centre) to check the page and the audio
if (new URLSearchParams(location.search).has("demo")) {
  st.fs = 62500; st.centerHz = centerRf(); st.demo = true;
  st.spec = new Spectrum(FFT_N, 1, 32768, drawSpectrum);
  st.demod = newDemod();
  setListen(st.centerHz + 1000);
  st.t0 = performance.now();
  let ph = 0, n = 0;
  setInterval(() => {
    const m = st.fs / 10, iq = new Float32Array(2 * m);
    for (let k = 0; k < m; k++, n++) {
      const key = Math.floor(n / (st.fs * 0.08)) % 4 !== 3;            // dits at 15 WPM, a gap every fourth
      const a = key ? 300 : 0, g = () => (Math.random() + Math.random() + Math.random() - 1.5) * 20;
      ph += 2 * Math.PI * 1000 / st.fs;
      iq[2 * k] = a * Math.cos(ph) + g(); iq[2 * k + 1] = a * Math.sin(ph) + g();
    }
    onSamples(iq);
  }, 100);
  log("demo: synthetic stream, keyed tone at +1 kHz", "ok");
}

setBand(BANDS[store.get("nb.band")] ? store.get("nb.band") : "13", true);
st.ready = true;
ft8PanelAuto();
boardUi();

window.nb = st;                        // for debugging from the console
