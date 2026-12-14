# TCXO 48 MHz for ESP32-C5 (2 outputs)

English · [česky](README.cs.md)

The [40 MHz TCXO board](../tcxo-40m/README.md) with a **48.000 MHz TCXO** for the ESP32-C5, which needs a 48 MHz reference.
The PCB, the circuit and every other part are the same; only Y1 differs. It replaces the crystal on up to **two** C5
modules: its own 5–5.5 V input, a low-noise LDO for the TCXO alone, an emitter follower (2SC3356) splitting the TCXO into
two U.FL outputs, and a third U.FL as a −46 dB test tap for a spectrum analyser.

| | |
|---|---|
| board | 20 × 23 mm, 2 layers, 1.6 mm, all parts on TOP (the 40 MHz board's layout, placement identical) |
| power | solder pads P1 top right: **VIN** (square), **GND**; VIN **5–5.5 V max** (LP5907) |
| outputs | bottom, from the left: **J1 OUT1**, **J3 TEST**, **J2 OUT2** (U.FL Hirose, C88374) |
| TCXO | YXC **OW7EL89CENUXK7YLC-48M**, 48 MHz, **±0.5 ppm**, 3.3 V, clipped sine, 2016 (LCSC **C48888237**) |
| use | the ESP32-C5 NB transceiver ([`c5nb/`](../../c5nb/)), 13 and 6 cm |
| status | **built and working**: clocks a NiceMCU ESP32-C5 Mini with `c5nb` (13 cm RX and TX, OK0EA received; 6 cm on the bench) |

<img src="vyroba/TCXO-48M_3d_top.png" width="420" alt="48 MHz TCXO board, 3D view from EasyEDA">

## The C5 on the board

![NiceMCU ESP32-C5 Mini wired to the 48 MHz TCXO board](foto/c5-modules.jpg)

A NiceMCU ESP32-C5 Mini with its crystal removed: **J2 OUT2** feeds its XTAL_P through a U.FL pigtail, its RF U.FL goes
to the SMA, J1 is free for a second C5 and J3 is the test tap. The board is powered from the C5 module (VIN, GND).
The whole thing with a 2–6 GHz LPDA: [`foto/c5-lpda.jpg`](foto/c5-lpda.jpg).

## Circuit

![Schematic of the 48 MHz TCXO board](vyroba/TCXO-48M_schema.png)

The design notes of the 40 MHz board apply unchanged: [why a follower](../tcxo-40m/README.md#why-a-follower),
[amplitude at XTAL_P](../tcxo-40m/README.md#amplitude-at-xtal_p), [test output J3](../tcxo-40m/README.md#test-output-j3).
At 48 MHz the TCXO's specified 10 pF load is ≈ 330 Ω and the follower is even more welcome; the 2SC3356 (ft 7 GHz) still
has plenty of current gain there (ft/f ≈ 145, limited by its hFE 50–250).

| ref | LCSC | part | note |
|---|---|---|---|
| Y1 | C48888237 | YXC OW7EL89CENUXK7YLC-48M, 2016, 3.3 V, clipped sine, ±0.5 ppm | **the only difference from the 40 MHz board** |
| U1 | C80670 | TI LP5907MFX-3.3, SOT-23-5 | 6.5 µVrms, Vin max 5.5 V, EN = IN |
| Q1 | C2910157 | CJ 2SC3356, SOT-23 (1 B, 2 E, 3 C) | ft 7 GHz, hFE 50–250 |
| FB1 | C1002 | Sunlord GZ1608D601TF, 600 Ω @100 MHz | |
| C1, C2 | C15849 | 1 µF 0603 | |
| C3, C6 | C14663 | 100 nF 0603 | C3 at VDD of Y1, C6 at the collector of Q1 |
| C4, C5, C9 | C57112 | 10 nF 0603 | C4 closest to VDD of Y1, C5 coupling into the base, C9 test tap DC block |
| C7, C8 | C1671 | 47 pF C0G 0603 | DC block to XTAL_P |
| L1, L2 | C74305 | Sunlord SDCL1608C24NJTDF, 24 nH 0603 | series inductor at XTAL_P, may be 0 Ω |
| R1, R2 | C31850 | 22 kΩ 0603 | base divider |
| R3 | C22775 | 100 Ω 0603 | base stopper |
| R4 | C23179 | 470 Ω 0603 | emitter resistor |
| R5, R7 | C23182 | 47 Ω 0603 | series part of the output divider, isolates the outputs |
| R6, R8 | C25804 | 10 kΩ 0603, **DNP** | shunt part of the divider, fit only when tuning |
| R9 | C25804 | 10 kΩ 0603 | test tap |
| J1, J2, J3 | C88374 | Hirose U.FL-R-SMT-1(80) | OUT1, OUT2, TEST |
| P1 | – | solder pads 1×2 | no part, not in the BOM |

## The modules (ESP32-C5)

As on the C3 and the S3 ([the 40 MHz board's notes](../tcxo-40m/README.md#the-modules-esp32-c3-supermini-plus-esp32-s3-zero)):
remove the module's 48 MHz crystal and **both load capacitors**, a U.FL 1.13 mm pigtail with its centre conductor to the
XTAL_P pad and the shield to a GND pad of the crystal, XTAL_N left floating, the module's GND joined to the board with a
thicker wire. Pick a module whose crystal is not under a shield can.

The C5's firmware has to run with a 48 MHz reference (IDF picks it at boot; `c5nb` reports it in `INFO`).

**A harmonic on 6 cm:** 5760.000 MHz = 120 × 48 MHz, so a line at exactly 5760.000 MHz is to be expected while the C5 runs
(as 2320.000 MHz = 58 × 40 MHz on the C3). The 6 cm NB segment starts there; OK0EA (5760.0275) is 27.5 kHz above it.
On 13 cm the nearest harmonics are 2304 and 2352 MHz.

## Fabrication data: `vyroba/`

| file | use |
|---|---|
| `TCXO-48M_Gerber.zip` | Gerber + drill, upload to JLCPCB (the slots are in the outline layer) |
| `TCXO-48M_BOM_JLC.csv` | BOM for JLC assembly (25 SMD parts, R6/R8 left out as DNP) |
| `TCXO-48M_CPL_JLC.csv` | pick & place for JLC assembly |
| `TCXO-48M_BOM_full.csv` | full BOM including R6/R8 (DNP) |
| `TCXO-48M_3d_top.png` | 3D view from EasyEDA |
| `TCXO-48M_schema.png` | schematic |

**Order:** 2 layers, 1.6 mm, HASL lead-free, standard rules. Assembly on TOP. Before ordering check the stock of Y1
C48888237 at JLC on the day, and the rotation of Y1 (pin 1 = NC), U1, Q1 and J1–J3 in JLC's DFM preview. On the finished
board, first without modules: VF ≈ 5 V, V_TCXO 3.3 V, EMIT ≈ 1.3–1.7 V DC, 48.000 MHz at J3 with no spurious lines above
100 MHz.

Designed in EasyEDA Pro (project `TCXO-48M`), exported 2026-12-14. The EasyEDA source project is not included.

Licence: CERN-OHL-S-2.0 ([`../LICENSE`](../LICENSE)).
