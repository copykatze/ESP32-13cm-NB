# NB 13 cm transceiver – web page

Receive on the ESP32-S3 with the ESP-SDR firmware (IQS stream): spectrum, frequency axis, waterfall, CW / USB audio. Transmit
on the ESP32-C3: USB from the microphone, a file or test tones, and its CW beacon (ESP32-DATV-SA, branch `cw-beacon`). Or both
on one ESP32-C5 (`c5nb/`, 13 and 6 cm, half duplex). Works offline: everything is served from this computer.

```sh
tools/nb_rx.sh                       # bridge + browser on http://localhost:8080 (Ctrl-C ends the bridge)
tools/web_bridge.py                  # the bridge alone
tools/web_serve.py                   # the page alone, for Web Serial (no caching: a changed page loads at once)
node web/test/test.mjs               # tests of the protocol and DSP (recording build/rx/iqs_cw.cf32)
```

Hosted: **https://ok1cdj.github.io/ESP32-13cm-NB/** (GitHub Pages, `.github/workflows/pages.yml` publishes this folder on
every push to `main`). There is no bridge, the page uses Web Serial (Chrome / Edge on a computer).

| URL | Boards through |
|---|---|
| http://localhost:8080 | the bridge (WebSocket, any browser, no port chooser; ports from `tools/nbports.py`) |
| http://localhost:8080/?webserial | Web Serial (Chrome / Edge; the browser asks for the port) |
| http://localhost:8080/?demo | no board: a synthetic keyed tone, to check the page and the audio |

- **Connect**: finds the C5, or the S3 and the C3. Web Serial gives the page no device path or serial number and both boards are 303A:1001, but Chrome keeps
  the ports this page was once allowed. Each is asked `CAPS`: the S3 answers `CAPS …`, the C3 `ERR ? (commands: …)` (its
  beacon pauses for 5 s, it is not switched off). The chooser comes only for a board still missing; once both ports are
  allowed, one click connects both (bench: 0.9 s). Through the bridge the ports are known by MAC.
- **ESP32-C5** (`c5nb`): one port takes both the S3 row (RX) and the C3 row (TX). Half duplex: a TX command stops the
  stream, it comes back 0.6 s after a setting or after the transmission ends. Rate 62.5 kS/s, manual gain 0–89 (no AGC on the
  C5), no Calibrate DC. **Band** 13 / 6 cm sets the presets and the defaults; 6 cm only on the C5.
- **Band QO-100** (a split station, not tried on the satellite yet): **every frequency on the page is the downlink**
  (10489.5–10490.0: centre, listen, scale, presets, F); the transmitter goes to the uplink 8089.5 MHz lower (shown as ↑ beside
  F). **op CW / SSB / FT8** sets the receiver's mode and filter, a bandplan segment (CW 10489.525, SSB 10489.700, FT8 10489.540)
  and the rows shown (FT8: a panel for FT8web, coming). **= listen**: the transmitter follows the listen frequency (tap, drag,
  presets); off, F by hand and a dashed red line where the own signal comes back. Presets for the three beacons (RX only).
  **op FT8: FT8web** (ft8web.ok1cdj.com, its devel ft8web-test.ok1cdj.com or `npm run dev` on localhost:3000) in a **Panel** here or its own
  **Window**, CAT mode "NB page" there: this page is its radio over `postMessage` (protocol v1, FT8web's `nb-page-plan.md`):
  the receiver's USB audio at 12 kHz goes to FT8web, its dial tunes the listen frequency (and the transmitter), its
  transmissions (audio at 50 kHz) go through the SSB path to the C3 with every check of the TX row (callsign, bandplan), and it
  gets told why when one is refused. A transmission sent ahead of its slot (up to 3 s) goes out on its `startAt`: the C3
  is keyed at once with silence until then, so that SSB ON and the C3's start do not make it late (about 0.26 s when it comes
  at the slot's start). Each piece of receiver audio carries `t0`, when its first sample was on the air: the stream's clock
  (samples counted from the S3, anchored on the block that came quickest in the last 10 s) less the filters, so queues on
  the way do not age it; `status` carries `rxLatencyMs`, how old the newest audio is when it is sent (also shown in the FT8
  row). The transmitter is fed from a worker's timer: a hidden or covered window does not starve it. Only FT8web's own origins are listened to. FT8web has to stay visible. The panel is
  remembered: it opens by itself with op FT8 and closes with another op. FT8web may also open this page (its "Open NB page").
  A dial from FT8web switches the band here (the QO-100 downlink: profile QO-100, op FT8).
  No beacon (CW ON) here. **Connect RTL-SDR** (RTL2832U + R820T / R828D, e.g. RTL-SDR Blog V3, over WebUSB: Chrome on a
  computer, not the Android app) takes the receiver's row and hears the satellite through an LNB: IF = downlink − **LNB LO**
  (default 9750.000000 MHz, kept in this browser; it also holds the LNB's and the dongle's errors: a beacon heard x Hz high →
  add x). Feed the LNB from an inserter (13–18 V) with a DC block towards the dongle, not from its 4.5 V bias tee. Linux: the
  DVB driver `dvb_usb_rtl28xxu` blacklisted and librtlsdr's udev rule. The tuner's LO goes 512 kHz below the centre (its DC
  outside the stream); rates 512 kS/s (the whole transponder) down to 16 kS/s; AGC or manual gain 0–49 dB; the C3 transmits
  beside it (full duplex). Driver: `vendor/webrtlsdr` (the rtlsdr part of @jtarrio/webrtlsdr 3.0.7, Apache-2.0). Bench test
  without an LNB: LNB LO 10392.350 puts FM 97.4 MHz on 10489.750. Without the RTL-SDR the S3 / C5 hears the uplink on the
  bench, shown as the downlink. The transmitter's LO goes to 2399.750 MHz,
  below the NB transponder (`CW SET NCO` = F − 2399.750 MHz, 255–745 kHz; 20 kHz again on 13 / 6 cm), so its LO leakage and the
  I/Q image fall outside it and Calibrate DC is hidden. F is refused outside 2400.005–2400.495 and on the PSK beacon's slot
  2400.245–2400.255 (SSB: F to F + 3 kHz); CW ON only warns (a beacon into a dummy load only). The downlink is heard on another
  receiver; the S3 can listen to the uplink on the bench (preset 2400.050). **AMP at most 20 on the C3, 30 on the C5**
  (refused above, set back to it when the band is chosen): both chips put a spur on 2400.000 MHz, the lower beacon's spot,
  whatever F and the LO, and it grows about twice as fast as the carrier (tinySA, F 2400.300, 2026-12-14): C3 −48 dBc at
  AMP 20 (−30 at AMP 100), C5 −50 dBc at AMP 30 (−44.5 at AMP 100). The power comes from an external linear PA. **The C5 is
  the cleaner exciter** (spur 12–15 dB lower, LO leakage −45 dBc without calibration), half duplex: its receiver pauses while
  it transmits.
- **Connect S3 / Connect C3**: one board through the chooser; the page checks it (S3 `INFO`, C3 `CW` – `INFO` would switch a
  running beacon off) and refuses a swapped port.
- **Presets**: the C3 test beacon, the whole beacon segment 2320.79–2320.99 MHz at 250 kS/s, and the 13 cm beacons of
  IARU Region 1 from `beacons.json`, nearest first from the locator (row ST, or the ⌖ button: the browser's
  geolocation, used in the page only) with distance and bearing; beacons marked QRT left out, old reports show their year.
  `beacons.json` is ours, edited by hand: the ČRK list for OK, the rest from the reception reports of DL0TUD (DJ5CW,
  https://dl0tud.tu-dresden.de/beacons/); `tools/beacons_update.py` compares it with DL0TUD's current CSV. A preset restarts a running stream on its centre.
- **Station (row ST)**: callsign and locator, kept in this browser (localStorage). Without a callsign the page does not
  transmit: CW ON, Calibrate DC (BDC TEST sends the LO leakage), TX and PTT ask for it first. The beacon text is made
  from them (`VVV DE <call> <locator>`, editable, at most 64 characters of A-Z 0-9 / ? . , = - +). F, AMP and the
  text go to the C3 with Apply and before CW ON (only what differs from the settings the C3 reported); Apply lights up
  while they differ.
- **Start / Stop** (one button, Stop while the stream runs): the S3's LO 4 MHz below the centre (mode 2), the PLL's rounding computed → exact frequencies on the shared TCXO.
  A new centre, rate or gain on a running stream restarts it (bench: 23–39 ms). The firmware's in-stream retune
  (`T <MHz> <kHz>`) is not used: a kHz-only retune left the LO where it was although `IQSEND` counted it.
- **Tuning**: drag the spectrum or the waterfall sideways (finger or mouse; the spectrum follows it and the listen frequency
  stays in the middle of the view, as on a WebSDR; the waterfall's history moves with it), tap or click a place (CW: snaps to
  the strongest bin within ±5 px, ±20 px for a finger), wheel over the waterfall 10 Hz (Shift 100 Hz), or the listen field.
  Vertical swipes scroll the page. Zoom around the listen frequency; the axis between spectrum and waterfall in MHz.
- **Record**: the I/Q of the running stream for N seconds, saved as `name_n_board_gGAIN.cf32` + `.json` (as
  `tools/iqs_record.py`), e.g. on a phone in the field; analyse at home with `tools/ab_compare.py` or `cw_analyze.py`.
- **GPS** (S3 row, shown when the S3 reports a PPS): the S3 with the ESP-SDR fork's branch `nb-gps` measures the shared TCXO
  against a GPS 1 PPS; the page shows true frequencies and sends the S3 and the C3 corrected ones, keeps the last good value
  without a fix. Not tried on hardware yet.
- **RX mode CW / USB**: shift to 0 Hz, decimation to 7812.5 Hz, a complex band pass (the other sideband rejected, >100 dB in
  the test), AGC; audio through an AudioWorklet. CW: ±width/2 around the listen frequency, heard at the pitch; the click
  snaps to the strongest bin. USB: the listen frequency is the suppressed carrier, the filter passes 300–2400 / 300–2700 /
  200–3000 Hz above it (shaded in the spectrum); no snapping.
- **Calibrate DC (S3)**: the C3 sends its LO leakage alone (`BDC TEST`), the S3 measures it through crosstalk (single-bin
  DFT, manual gain 50) and a coordinate search sets the DC correction (`BDC i q`, about 25 s). Valid until the C3 resets (the
  PHY calibrates anew at every start). Bench 2026-11-10: the page found −1.5 / −1.5, the tinySA at the C3's connector gave
  −39 dBm there against −23 dBm at 0 / 0. **Shown with the S3's ceramic antenna next to the C3 only**: check again after the
  S3 gets a connector or the boards move.
- **C3**: CW ON / OFF, AMP with its power at the connector next to it (from the measurement of 2026-11-10, `tools/c3_power.py`:
  linear to AMP 100 ≈ +2.5 dBm, compressed above AMP 150, at most ≈ +12.5 dBm; the board also radiates directly: the S3 next
  to it hears it strongly even at AMP 1), F.

- **TX (USB through the C3, `SSB ON`)**: source microphone, audio file (WAV …), one tone or two tones; **TX on** toggles,
  **PTT (hold)** transmits while held, and so does the **Tab** key (held; it no longer moves the focus on this page). The page makes the analytic USB signal at the C3's rate (50 kS/s): microphone and file
  through `TxChain` (AudioContext at 50 kHz, decimation to 10 kHz, complex band pass 300–2700 Hz, a leveler up to +20 dB with
  a noise gate, then **COMP** 0–15 dB: an envelope (RF) clipper with band passes, and a 3 ms look-ahead limiter keeping the
  peak at 0.9; interpolation back), tones directly; int16 I, Q to the C3, paced by its fill reports (ring kept near 4000
  pairs = 80 ms; the microphone drops a chunk when the ring runs full and adds silence when it runs low). Stopping the stream
  is the PTT: the C3 goes off 0.5 s after the last data. F and AMP are the C3 row's (AMP ≤ 50–100 for linear SSB).
  Bench 2026-11-10: tone 1 kHz at F + 995 Hz on the S3 in USB mode, no underrun while transmitting; two tones equal.
  Use headphones with the microphone (the receiver's audio would feed back).

- **CW (row CW)**: a text sent once in Morse by the C3 (`CW SEND`, firmware cw-beacon 9dff5f6 or later) at F, AMP and
  WPM; Enter sends, the button waits for `CW SENT`, CW OFF stops it, a running beacon starts again afterwards.
- **Firmware (row FW)**: **Flash C3 (TX)** / **Flash S3 (RX)** / **Flash C5** write the images in `fw/c3`, `fw/s3`, `fw/c5` through ESP Web Tools
  (`vendor/esp-web-tools`, 10.5.2, Apache-2.0, served from here: works offline). The dialog offers to erase the flash
  first (the C3 then forgets its NVS settings). Disconnect the board on the page before flashing. `tools/fw_bundle.sh`
  refreshes the images from the C3 build and the ESP-SDR release zip, `c5nb/build.sh --web web/fw/c5` the C5's. On Linux the user needs access to the port
  (group `uucp` or `dialout`).

`iqs.js` (protocol, no DOM) and `dsp.js` (FFT, demodulator, TX chain) are shared by the page and the Node tests.

## Web Serial and "The device has been lost"

Chrome on Linux, at once after opening a port: pyserial, esptool and `idf.py monitor` leave `VMIN = 0, VTIME = 0` on the
port (`stty -F /dev/ttyACM1 -a` → `min = 0`). Chrome does not set VMIN, its first `read()` returns 0 bytes and it takes that
for a lost device. Fix: `stty -F /dev/ttyACMn min 1 time 0` (while no program holds the port); our tools
(`nbports.tty_release`) leave `min 1` themselves. Shown on the bench 2026-11-09: a port with `min 1` works, with `min 0` not.
While Chrome has opened a port it sets exclusive mode (TIOCEXCL): until the last program closes it, others get "busy".
