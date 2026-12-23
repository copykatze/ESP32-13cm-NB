# ESP32 narrowband – CW / SSB on 13 cm (2320 MHz), 6 cm (5760 MHz) and QO-100 with ESP32 boards

> **Modified fork** of [ok1cdj/ESP32-13cm-NB](https://github.com/ok1cdj/ESP32-13cm-NB), changed 2026-12-23. Page: <https://copykatze.github.io/ESP32-13cm-NB/>
>
> - C3 beacon: a configurable **pause** between two texts (`CW SET PAUSE`), the long carrier off by default, and
>   **start at power-up** / **Save** on the page. The C3 image is changed for this, see [web/fw/c3](web/fw/c3/README.md).
> - The page starts on 2394.250 MHz instead of 2320.050 MHz.
>
> The text below is the original's; its links lead to the original page.

[![Pages](https://github.com/ok1cdj/ESP32-13cm-NB/actions/workflows/pages.yml/badge.svg)](https://ok1cdj.github.io/ESP32-13cm-NB/)
[![Buy Me a Coffee](https://img.shields.io/badge/Buy%20Me%20a%20Coffee-Become%20a%20Supporter-FFDD00?style=flat&logo=buy-me-a-coffee&logoColor=black)](https://buymeacoffee.com/ok1cdj)

### ▶ Web app: **[ok1cdj.github.io/ESP32-13cm-NB](https://ok1cdj.github.io/ESP32-13cm-NB/)**

Nothing to install: open it in Chrome or Edge on a computer, plug in the boards and press **Connect**; it flashes the
firmware too. `?demo` runs it without boards. On Android through the NB TRX app ([Quick start](#quick-start)).

Two ways to build it: **one ESP32-C5 for both 13 cm and 6 cm** (see [ESP32-C5](#esp32-c5-13--6-cm-on-one-board)), or the
original 13 cm station (2320.0–2320.2 MHz, beacons at 2320.8–2321.0) built from two small
ESP32-C3 / ESP32-S3 boards (ESP32-C3 SuperMini Plus, Waveshare ESP32-S3-Zero) on one 40 MHz TCXO: the **ESP32-C3 transmits** (I/Q DAC driven by the CPU, the trick of SP8ESA), the
**ESP32-S3 receives** (raw I/Q over USB, ESP-SDR firmware). Control and DSP run in a web page on a PC, or on an Android
phone through a small USB bridge app. Companion of [ESP32-ATV](https://github.com/ok1cdj/ESP32-ATV) (DATV on the same
boards).

**New: one ESP32-C5 board for 13 cm and 6 cm** (2320 and 5760 MHz): receiver and transmitter in one chip, half duplex,
firmware [`c5nb/`](c5nb/) in this repository. The same page drives it. Experimental: it receives (OK0EA heard on 13 cm), the
transmitter is measured only roughly, see [ESP32-C5](#esp32-c5-13--6-cm-on-one-board).

> **Status: experimental, work in progress.** It works on one bench (OK1CDJ). The measurements below are from that
> bench, not from a batch of boards. Expect to read the docs and to change things. Questions and reports are welcome.

> [!WARNING]
> **This equipment transmits on the 13 cm and 6 cm amateur radio bands (2320 and 5760 MHz). Using it requires an amateur radio licence.**
> Transmit only with your own callsign, on frequencies and at power levels your licence and national band plan allow:
> narrowband modes around 2320.0–2320.2 / 5760.0–5760.2 MHz (IARU Region 1), never in the beacon segments
> 2320.8–2321.0 / 5760.8–5761.0 MHz or on a beacon's frequency. The receiver alone needs no licence.
>
> **Zařízení vysílá v radioamatérských pásmech 13 cm a 6 cm (2320 a 5760 MHz). K vysílání je nutné platné oprávnění (koncese)
> radioamatéra.** Vysílejte jen se svou značkou, na kmitočtech a s výkonem, které vaše oprávnění a národní kmitočtový
> plán dovolují: úzkopásmové provozy kolem 2320,0–2320,2 / 5760,0–5760,2 MHz (IARU Region 1), nikdy v segmentech majáků
> 2320,8–2321,0 / 5760,8–5761,0 MHz ani na kmitočtu majáku. Samotný příjem koncesi nevyžaduje.

**Without a TCXO this does not work.** A stock C3 board (XIAO C3, own crystal) drifts about 6.5 kHz in the
first minute of transmitting and 300–450 Hz per 10 s over after that (measured,
[`docs/s3-trx/report.md`](docs/s3-trx/report.md), step 5). The crystal has to be replaced by an external 40 MHz TCXO, see [Hardware](#hardware).

## What works

- **CW beacon on the C3**: software NCO with a Hz-step offset from the LO, raised-cosine keying, Morse text + long carrier,
  settings in NVS. Received carrier −0.3 Hz from the set value, ±3 mHz over 10 s (TX and RX on the shared TCXO).
- **USB (SSB) transmit on the C3**: the host streams I/Q at 50 kS/s, the C3 interpolates to the DAC.
  Carrier −67 dBc, opposite sideband −69 dBc, IM3 −38 dBc at AMP 100 / −47 dBc at AMP 50.
- **Receiver on the S3**: gapless I/Q stream with loss detection (ESP-SDR `IQS`), spectrum, waterfall, CW and USB audio,
  presets for the IARU Region 1 beacons (nearest first), DC (LO leakage) calibration of the C3 through the S3.
- **QO-100 (on the bench)**: uplink from the C3 / C5, downlink from an RTL-SDR + LNB in the page, FT8 / FT4 through FT8web
  ([QO-100](#qo-100-experimental-not-yet-on-the-satellite)).
- **Over the air**: the beacon OK0EA (2320.804 MHz, JO70UP) received at 65 km with a 2 dBi Wi-Fi antenna (video below).
- **Web page** [`web/`](web/README.md): RX + TX (microphone, WAV file, tones, PTT, speech processor COMP), Web Serial or a
  local bridge; tuning by tap or by dragging the spectrum (the listen frequency stays in the middle, as on a WebSDR);
  **Record** saves the I/Q stream as `.cf32` + `.json` (on a phone too).
- **Android app** [`android/`](android/README.md): the same page on a phone, boards on a USB OTG hub.
- **Bench tools** [`tools/`](tools/): I/Q recording, CW analysis, tinySA Ultra+ measurements, SSB transmit from the
  command line.

OK0EA at 65 km on a phone (NB TRX app, CW, 500 Hz filter, about 28 dB above the noise), 2026-11-15:


https://github.com/user-attachments/assets/7d58eeb1-0484-4311-8040-a0c143e946e6



C3 output at the U.FL connector (2026-12-01, attenuator measured on a VNA): ≈ −35.3 dBm + 20·log(AMP), within 0.5 dB up to
AMP 50, 1 dB compression at AMP 100 (≈ +3.7 dBm), saturated from AMP 400 (≈ +14.2 dBm). AMP is the envelope's peak: for SSB
keep the peak ≤ AMP 50–100; CW (constant envelope) may go up to AMP 400.
Spurious: DAC images ±2 MHz −40 dBc, 2nd harmonic −46 dBc, LO leakage −21 dBc uncalibrated / −40…−46 dBc calibrated.

## Open issues

- A fixed spur at 2320.000 MHz (58 × 40 MHz, −34 dBc) while transmitting.
- QO-100 uplink: a spur on 2400.000 MHz (the lower beacon's spot) while transmitting, on the C3 and the C5 alike, whatever F
  and the LO; it grows about twice as fast as the carrier: C3 −30 dBc at AMP 100, −48 dBc at AMP 20; C5 −44.5 dBc at AMP 100,
  −50 dBc at AMP 30. The page keeps AMP ≤ 20 (C3) / 30 (C5) on QO-100; the power has to come from an external PA.
- DAC images at ±2 MHz need a filter or a faster DAC.
- Absolute frequency: only as good as the TCXO (±0.5 ppm ≈ ±1.2 kHz).
- GPS correction: the page has it (switch **GPS** in the S3 row: true frequencies shown, corrected ones sent to the S3 and
  the C3), the S3 firmware for it (ESP-SDR fork, branch `nb-gps`: 1 PPS on GPIO1, NMEA on GPIO44) is **not tried on
  hardware yet** and not in the flasher. Planned for the C5 too.
- Speech processor (COMP): checked with a WAV file on the air (+4.7 / +7.8 dB talk power at COMP 6 / 12), not yet with
  the microphone.
- Phase noise not measured yet; OOK48 not started.
- The LO leakage calibration is lost at every C3 reset (the PHY calibrates anew at start): calibrate after power-up.

## Hardware

| Part | Status |
|---|---|
| ESP32-C3 SuperMini Plus (TX) and Waveshare ESP32-S3-Zero (RX), RF output to coax | in use |
| [**TCXO 40 MHz board**](hw/tcxo-40m/README.md), one TCXO for both boards (outputs to XTAL_P of the C3 and the S3, a −46 dB test tap) | **built and working** |
| [RX/TX antenna switch](hw/tr-switch/README.md) (HMC8038, interlock for the PA) | built, **small signal measured** (loss 1.6 dB, isolation TX→RX 51.7 dB), power tests pending |
| ESP32-C5 (Waveshare C5-Zero, NiceMCU C5 Mini) on a [**TCXO 48 MHz board**](hw/tcxo-48m/README.md) (the 40 MHz board with a 48 MHz TCXO), 13 + 6 cm on one board | **built and working** with a NiceMCU C5 Mini; on the bench, see [ESP32-C5](#esp32-c5-13--6-cm-on-one-board) |
| PA, LNA | not designed |

Both boards come with Gerbers, BOM and pick & place for JLCPCB in `hw/*/vyroba/` (README in English and Czech,
the switch's design report in Czech).

<img src="hw/tcxo-40m/foto/prototype.jpg" width="420" alt="Prototype: C3 SuperMini Plus, TCXO board, S3-Zero, USB hub">

The prototype: TX and RX SMA at the top, the two modules and the TCXO board, a USB hub at the bottom (the hub will be
published separately). Close-up: [`hw/tcxo-40m`](hw/tcxo-40m/README.md#the-modules-esp32-c3-supermini-plus-esp32-s3-zero).

Converting a board to the TCXO means removing its crystal and the load capacitors and feeding the TCXO to the XTAL_P
pin through a U.FL pigtail. These two boards are used because they have no shield can over the crystal (the XIAO
have one; XIAO boards served only for the plain-crystal and GPS tests). It is fine work on a small module; do it
only if you can. A detailed step-by-step description will follow.

Sharing one TCXO between TX and RX makes them coherent: the frequency difference between them is only the PLL rounding,
which the software computes, so the received beacon sits on the exact Hz.

## ESP32-C5: 13 + 6 cm on one board

The ESP32-C5 has a 2.4 and 5 GHz radio; [`c5nb/`](c5nb/) (ESP-IDF 6.1) turns it into a narrowband transceiver for 2320 and
5760 MHz on the radio path that [ESP32-ATV](https://github.com/ok1cdj/ESP32-ATV) found for DATV (`tx/c5cw`, `rx/c5rx`). It
speaks the C3's transmit commands and the S3's IQS stream, so the page drives it as the two boards: **Connect** finds it,
it takes both the RX and the TX rows, and the **band** selector switches between 13 cm and 6 cm (with each band's beacons, e.g. OK0EA 2320.804 and 5760.0275).

- **Receive**: 62.5 kS/s I/Q (IQ estimator at 500 kS/s, three halfbands), manual gain 0–89 (no AGC yet). The PLL rounds the
  LO down to 1 MHz / 8192 = 122.07 Hz; the page and `tools/iqs_record.py` compute it. The C5's own spurs at 2320.000 and
  5760.000 MHz are taken off the 500 kS/s input by an adaptive canceller, and with them the comb of weak lines 3906 Hz apart that
  the estimator's restarts made of them (`tools/c5_comb.py`). OK0EA (2320.804) received and decoded indoors on 13 cm, 2026-12-10.
- **Transmit**: CW beacon, CW text, SSB from the page, as on the C3. Rough tinySA check (±1 dB): AMP 100 ≈ +7 dBm at 2320 and
  ≈ +4 dBm at 5760 MHz.
- **Half duplex**: a transmission stops the stream, it comes back afterwards. No DC calibration through a second board.
- **Boards**: Waveshare ESP32-C5-Zero (RF switch on GPIO 26, the flasher's image) and NiceMCU ESP32-C5 Mini
  (`C5NB_ANT_GPIO=-1 c5nb/build.sh PORT`), 48 MHz reference: the [TCXO 48 MHz board](hw/tcxo-48m/README.md) for NB.
- **Open**: a weak comb of lines every 3906 Hz from the C5 itself, a leak of about −85 dBm into the receiver on the bench
  (USB ground), sensitivity not measured, 6 cm not yet tried on the air.

<img src="hw/tcxo-48m/foto/c5-lpda.jpg" width="280" alt="NiceMCU ESP32-C5 Mini on the 48 MHz TCXO board with a 2–6 GHz LPDA">

The bench C5: a NiceMCU ESP32-C5 Mini and the 48 MHz TCXO board in a printed frame, an SMA bulkhead and a DB4UM
2–6 GHz log-periodic antenna for both bands. Close-up: [`hw/tcxo-48m`](hw/tcxo-48m/README.md#the-c5-on-the-board).

## QO-100 (experimental, not yet on the satellite)

The page has a **QO-100** band: a split station for the narrowband transponder (uplink 2400.0–2400.5, downlink
10489.5–10490.0 MHz). **Every frequency on the page is the downlink**; the transmitter is set to the uplink, 8089.5 MHz
lower (shown as ↑ beside F). Details: [`web/README.md`](web/README.md).

- **Uplink: the C3 (or the C5)** as an exciter. Its LO goes to 2399.750 MHz, below the transponder, so its LO leakage and
  I/Q image fall outside it (no DC calibration needed). F is refused outside 2400.005–2400.495 and on the PSK beacon's
  slot. AMP is capped at 20 (C3) / 30 (C5) because of the spur on 2400.000 MHz ([Open issues](#open-issues)): the power for
  the satellite has to come from an external PA (and a filter).
- **Downlink: an RTL-SDR** (RTL2832U + R820T / R828D, e.g. RTL-SDR Blog V3) with an ordinary LNB (TCXO or GPS-locked
  reference), over WebUSB in Chrome on a computer: **Connect RTL-SDR**, **LNB LO** (default 9750 MHz; it also holds the
  LNB's and the dongle's errors). The LNB is fed from an inserter (13–18 V) with a DC block towards the dongle, not from the
  dongle's 4.5 V bias tee. Up to 512 kS/s: the whole transponder in one waterfall. Bench-tested with a V3, not yet with an LNB.
  Without it, the S3 / C5 can hear the uplink on the bench (shown as the downlink).
- **Full duplex**: the receiver keeps running while transmitting, the own signal comes back as an echo (a red marker shows
  where).
- **op CW / SSB / FT8**: CW and SSB from the page; **FT8 / FT4** through [FT8web](https://ft8web.ok1cdj.com) in a panel,
  which uses this page as its radio (receive audio, tuning, transmit audio). Bench-tested C3 → S3 on the uplink: own FT8
  and FT4 transmissions decoded.
- **Not yet**: transmitting to the satellite (the 2400.000 spur), a one-click calibration on the PSK beacon (10489.750),
  RTL-SDR in the Android app (its WebView has no WebUSB).

## Firmware

The C3 and S3 firmware are forks kept in their own repositories; the C5 firmware is here. The built images are in
[`web/fw/`](web/fw) for the page's flasher (`tools/fw_bundle.sh`, `c5nb/build.sh --web web/fw/c5`).

| Board | Firmware | Licence |
|---|---|---|
| C3 (TX) | [ok1cdj/ESP32-DATV-SA](https://github.com/ok1cdj/ESP32-DATV-SA), branch `cw-beacon` (fork of SP8ESA's ESP32-DATV-SA); build with [`tools/build_c3_cw.sh`](tools/build_c3_cw.sh) | PolyForm Noncommercial 1.0.0 |
| S3 (RX) | [zodoczi/esp-sdr](https://github.com/zodoczi/esp-sdr), release `s3-fw-2026.10.08b` | GPL-3.0-or-later |
| C5 (13 + 6 cm TRX) | [`c5nb/`](c5nb/) in this repository, built with [`c5nb/build.sh`](c5nb/build.sh) (ESP-IDF 6.1) | GPL-3.0-or-later |

The C3 firmware is **non-commercial only** (licence of the original by SP8ESA).

## Quick start

**In the browser, nothing to install:** open **https://ok1cdj.github.io/ESP32-13cm-NB/** in Chrome or Edge on a computer.

1. Plug in the C3 and the S3 (on the TCXO) and flash them from the page: **Flash C3 (TX)**, **Flash S3 (RX)** (row FW);
   or one ESP32-C5 (**Flash C5**).
2. **Connect** (the browser asks for the ports), then **Start**, choose a preset and **Audio on**.

The page talks to the boards over Web Serial. `?demo` runs it without boards. Details in [`web/README.md`](web/README.md).

**On an Android phone:** Chrome there has no Web Serial; install the **NB TRX** app (APK from
[Releases](https://github.com/ok1cdj/ESP32-13cm-NB/releases), Android 9+), plug both boards into a USB OTG hub, then
**Open in Chrome**. The app passes the boards to the page and takes the page itself from the web, kept for offline use
([`android/`](android/README.md)). It offers a newer release by itself (once a day).

**What changed** in the app and the page: [CHANGELOG.md](CHANGELOG.md).

**Locally, with the bridge** (any browser, ports known by name). Python 3 with `pyserial` and `websockets` (the
bridge); `numpy` and `matplotlib` for the analysis tools. Port defaults are in [`tools/nbports.py`](tools/nbports.py);
set your own through the environment:

```sh
export TX_PORT=/dev/serial/by-id/usb-Espressif_USB_JTAG_serial_debug_unit_<C3 MAC>-if00
export RX_PORT=/dev/serial/by-id/usb-Espressif_USB_JTAG_serial_debug_unit_<S3 MAC>-if00
tools/nb_rx.sh            # bridge + browser on http://localhost:8080
```

`http://localhost:8080/?demo` runs the page without boards. Details in [`web/README.md`](web/README.md).

Analysis tools (`tools/`): `iqs_record.py` (I/Q recording from the S3 or the C5), `cw_analyze.py`, `ab_compare.py` (S3 vs
C5 by turns on one antenna), `c3_power.py` (power vs AMP on the tinySA, the C5 too).

## Documentation (Czech)

| File | Content |
|---|---|
| [`docs/nb-cw-ssb-13cm.md`](docs/nb-cw-ssb-13cm.md) | plan: why the TCXO, modes, RF path, steps |
| [`docs/nb-cw-krok1.md`](docs/nb-cw-krok1.md) | step 1: CW beacon on the C3, spectrum, reception on the S3 |
| [`docs/nb-s3-trx-report.md`](docs/nb-s3-trx-report.md) | survey: one ESP32-S3 as TX and RX |
| [`docs/s3-trx/report.md`](docs/s3-trx/report.md) | single-board S3 experiments, LO leakage vs temperature, plain-crystal drift, decision to stay with the TCXO; measured data in `docs/s3-trx/*.csv` |

## Licence

Software and docs: GPL-3.0 ([`LICENSE`](LICENSE)). Hardware in `hw/`: CERN-OHL-S-2.0 ([`hw/LICENSE`](hw/LICENSE)).
`android/.../UsbCdc.kt` comes from ESP32-ATV (GPL-3.0). The firmware forks above keep
their own licences.

If you like the project: [Buy Me a Coffee](https://buymeacoffee.com/ok1cdj) ☕

73 de OK1CDJ
