# Changelog

NB TRX (the Android app in `android/`) and the web page (`web/`, https://ok1cdj.github.io/ESP32-13cm-NB/). Versions are the
app's release tags. The app takes the page from the web, so page changes reach it without a new app; they are listed under the
version that was current when they came out.

## Unreleased

### App
- **ESP32-C5:** the bridge passes an ESP32-C5 to the page too (`/serial/c5`, bridge version 2), plugged straight into OTG.
- A new install drops the kept copy of the page, so an older page from the web no longer wins over the app's own.

### Page
- **ESP32-C5 on 13 cm and 6 cm:** one board receives and transmits on both bands (half duplex, firmware `c5nb`). One
  **Connect** button finds the C5, or the S3 and the C3; **band** 13 / 6 cm with each band's beacons (e.g. OK0EA 5760.0275);
  **Flash C5** in the firmware row.
- **Tuning by dragging:** drag the spectrum or the waterfall sideways and the listen frequency stays in the middle, as on a
  WebSDR; the waterfall's history moves with it. A tap still tunes to the tapped place.
- **Speech processor COMP** 0–15 dB (envelope clipper, about +5 / +8 dB talk power at 6 / 12 dB), with an input meter and a
  noise gate.
- **Record:** saves the I/Q of the stream for N seconds as `.cf32` + `.json`, e.g. on a phone in the field.
- **QO-100 profile** (band **QO-100**, not tried on the satellite yet): the page shows the downlink everywhere, op **CW / SSB /
  FT8** with bandplan presets and the beacons, the transmitter follows the listen frequency (**= listen**). **FT8 through
  FT8web** (its CAT mode "NB page", in a panel or a window): this page sends it the receiver's audio and transmits for it. The C3 (or the C5) puts its LO at 2399.750 MHz, below
  the NB transponder (NCO 255–745 kHz), so its LO leakage and image stay outside it without Calibrate DC; F only in
  2400.005–2400.495 and off the PSK beacon's slot 2400.245–2400.255. The downlink is heard elsewhere.
- **QO-100 AMP limit:** at most AMP 20 on the C3 and 30 on the C5 (refused above, set back when the band is chosen):
  both put a spur on 2400.000 MHz, the lower beacon's spot, that grows faster than the carrier (−48 / −50 dBc there). The
  C5 is the cleaner exciter. The TX row shows the C5's measured output in dBm too.
- **GPS** correction from a 1 PPS on the S3 (needs the ESP-SDR fork's branch `nb-gps`, not tried on hardware yet).

## 0.4 – 2026-11-13

### App
- **Update check:** once a day the app asks GitHub for a newer release and offers it with what is new (*Download*,
  *Skip this version*, *Later*). *Check for updates* asks right away; the daily check can be switched off.

## 0.3 – 2026-11-13

### Page
- **Transmitting from the microphone works.** The page opened the microphone only after it had switched the C3 to SSB; asking
  for the permission took longer than the C3 waits for data (0.5 s), so the C3 ended its run and the audio went nowhere
  while the *out* meter moved.
- **Microphone without dropouts and with little delay:** the page counts what is queued in the C3 by its own clock (the C3's
  reports come late) and keeps about 40 ms there. The TX row shows the queue and gaps, drops and the longest wait.
- **You hear yourself while transmitting** (headphones), and the receiver is back at full sensitivity right after the PTT:
  its AGC returns to the level from before the transmission instead of recovering for about 10 s.
- **▼ ▲ buttons** next to centre, F and AMP, in the page's colours, on a phone too (it has no spinners); held = repeats.
- Frequencies keep three decimals: 2320.050, not 2320.05.
- **PTT on a phone:** holding it no longer opens Android's copy menu, and a finger sliding a little off the button does not
  end the transmission.

## 0.2 – 2026-11-13

First release of the app.

### App
- USB bridge for the page: the ESP32-S3 receiver and the ESP32-C3 transmitter on USB OTG (a powered hub for both), the page
  in Chrome on http://localhost:8080. Boards plugged in later are added, unplugged ones dropped.
- The page comes from the web and is kept for offline use (or the copy built into the app).
- Own icon, About, signed with its own release key.

### Page
- Receiver (S3, ESP-SDR IQS): spectrum, waterfall, CW and USB audio, beacon presets of IARU Region 1 nearest first.
- Transmitter (C3): CW beacon, CW text sent once, USB from the microphone, a file or test tones, PTT button and Tab key,
  *Calibrate DC (S3)*.
- Callsign and locator (no transmitting without a callsign), firmware flasher for both boards (Chrome / Edge on a computer).
