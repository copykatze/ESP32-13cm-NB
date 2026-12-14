# TCXO 48 MHz pro ESP32-C5 (2 výstupy)

[English](README.md) · česky

[Deska TCXO 40 MHz](../tcxo-40m/README.cs.md) s **TCXO 48,000 MHz** pro ESP32-C5, který potřebuje referenci 48 MHz.
Plošný spoj, zapojení i všechny ostatní součástky jsou stejné, liší se jen Y1. Nahrazuje krystal až na **dvou**
modulech C5: vlastní vstup 5–5,5 V, nízkošumové LDO jen pro TCXO, emitorový sledovač (2SC3356) rozdělující TCXO do dvou
výstupů U.FL a třetí U.FL jako testovací odbočka −46 dB pro spektrální analyzátor.

| | |
|---|---|
| deska | 20 × 23 mm, 2 vrstvy, 1,6 mm, vše osazené na TOP (rozložení desky 40 MHz, osazovací data shodná) |
| napájení | pájecí plošky P1 vpravo nahoře: **VIN** (čtverec), **GND**; VIN **nejvýš 5–5,5 V** (LP5907) |
| výstupy | dole zleva: **J1 OUT1**, **J3 TEST**, **J2 OUT2** (U.FL Hirose, C88374) |
| TCXO | YXC **OW7EL89CENUXK7YLC-48M**, 48 MHz, **±0,5 ppm**, 3,3 V, clipped sine, 2016 (LCSC **C48888237**) |
| použití | NB transceiver na ESP32-C5 ([`c5nb/`](../../c5nb/)), 13 a 6 cm |
| stav | **postavená a funkční**: taktuje NiceMCU ESP32-C5 Mini s `c5nb` (13 cm RX i TX, OK0EA přijatý; 6 cm na stole) |

<img src="vyroba/TCXO-48M_3d_top.png" width="420" alt="Deska TCXO 48 MHz, 3D pohled z EasyEDA">

## C5 na desce

![NiceMCU ESP32-C5 Mini napojený na desku TCXO 48 MHz](foto/c5-modules.jpg)

NiceMCU ESP32-C5 Mini s odstraněným krystalem: **J2 OUT2** napájí jeho XTAL_P přes U.FL pigtail, jeho RF U.FL vede na
SMA, J1 je volný pro druhý C5 a J3 je testovací odbočka. Deska je napájená z modulu C5 (VIN, GND).
Celek s LPDA 2–6 GHz: [`foto/c5-lpda.jpg`](foto/c5-lpda.jpg).

## Zapojení

![Schéma desky TCXO 48 MHz](vyroba/TCXO-48M_schema.png)

Poznámky k návrhu desky 40 MHz platí beze změny: [proč sledovač](../tcxo-40m/README.cs.md#proč-sledovač),
[amplituda na XTAL_P](../tcxo-40m/README.cs.md#amplituda-na-xtal_p), [testovací výstup J3](../tcxo-40m/README.cs.md#testovací-výstup-j3).
Na 48 MHz je zátěž 10 pF ze specifikace TCXO ≈ 330 Ω, sledovač je tu tedy ještě užitečnější; 2SC3356 (ft 7 GHz) má
i tady proudového zisku dost (ft/f ≈ 145, omezeno jeho hFE 50–250).

| ref | LCSC | díl | pozn. |
|---|---|---|---|
| Y1 | C48888237 | YXC OW7EL89CENUXK7YLC-48M, 2016, 3,3 V, clipped sine, ±0,5 ppm | **jediný rozdíl proti desce 40 MHz** |
| U1 | C80670 | TI LP5907MFX-3.3, SOT-23-5 | 6,5 µVrms, Vin max 5,5 V, EN = IN |
| Q1 | C2910157 | CJ 2SC3356, SOT-23 (1 B, 2 E, 3 C) | ft 7 GHz, hFE 50–250 |
| FB1 | C1002 | Sunlord GZ1608D601TF, 600 Ω @100 MHz | |
| C1, C2 | C15849 | 1 µF 0603 | |
| C3, C6 | C14663 | 100 nF 0603 | C3 u VDD Y1, C6 u kolektoru Q1 |
| C4, C5, C9 | C57112 | 10 nF 0603 | C4 nejblíž VDD Y1, C5 vazba do báze, C9 oddělení DC testovací odbočky |
| C7, C8 | C1671 | 47 pF C0G 0603 | oddělení DC k XTAL_P |
| L1, L2 | C74305 | Sunlord SDCL1608C24NJTDF, 24 nH 0603 | sériová indukčnost u XTAL_P, může být 0 Ω |
| R1, R2 | C31850 | 22 kΩ 0603 | dělič báze |
| R3 | C22775 | 100 Ω 0603 | odpor v bázi |
| R4 | C23179 | 470 Ω 0603 | emitorový odpor |
| R5, R7 | C23182 | 47 Ω 0603 | sériová část výstupního děliče, odděluje výstupy |
| R6, R8 | C25804 | 10 kΩ 0603, **neosazovat** | paralelní část děliče, jen při ladění |
| R9 | C25804 | 10 kΩ 0603 | testovací odbočka |
| J1, J2, J3 | C88374 | Hirose U.FL-R-SMT-1(80) | OUT1, OUT2, TEST |
| P1 | – | pájecí plošky 1×2 | žádná součástka, není v BOM |

## K modulu (ESP32-C5)

Stejně jako u C3 a S3 ([poznámky k desce 40 MHz](../tcxo-40m/README.cs.md#k-modulu-esp32-c3-supermini-plus-esp32-s3-zero)):
z modulu sundat krystal 48 MHz a **oba zatěžovací kondenzátory**, U.FL pigtail 1,13 mm živým vodičem na pad XTAL_P a
stíněním na GND pad krystalu, XTAL_N nechat volný, GND modulu spojit s deskou silnějším drátem. Vybrat modul, který nemá
krystal pod stínicím krytem.

Firmware C5 musí běžet s referencí 48 MHz (IDF ji pozná při startu; `c5nb` ji hlásí v `INFO`).

**Harmonická na 6 cm:** 5760,000 MHz = 120 × 48 MHz, takže za chodu C5 je třeba počítat s čárou přesně na 5760,000 MHz
(jako 2320,000 MHz = 58 × 40 MHz u C3). Tam začíná úzkopásmový segment 6 cm; OK0EA (5760,0275) je 27,5 kHz nad ní.
Na 13 cm jsou nejbližší harmonické 2304 a 2352 MHz.

## Data pro výrobu: `vyroba/`

| soubor | k čemu |
|---|---|
| `TCXO-48M_Gerber.zip` | Gerber + vrtání, nahrát do JLCPCB (výřezy jsou ve vrstvě obrysu) |
| `TCXO-48M_BOM_JLC.csv` | BOM pro osazení u JLC (25 SMD součástek, R6/R8 vynechané jako neosazované) |
| `TCXO-48M_CPL_JLC.csv` | pick & place pro osazení u JLC |
| `TCXO-48M_BOM_full.csv` | úplný BOM včetně R6/R8 (neosazovat) |
| `TCXO-48M_3d_top.png` | 3D pohled z EasyEDA |
| `TCXO-48M_schema.png` | schéma |

**Objednávka:** 2 vrstvy, 1,6 mm, HASL bez olova, standardní pravidla. Osazení TOP. Před objednáním ověř skladem
Y1 C48888237 u JLC v daný den a natočení Y1 (pin 1 = NC), U1, Q1 a J1–J3 v DFM náhledu JLC. Na hotové desce nejdřív bez
modulů: VF ≈ 5 V, V_TCXO 3,3 V, EMIT ≈ 1,3–1,7 V DC, na J3 48,000 MHz bez parazitních čar nad 100 MHz.

Navrženo v EasyEDA Pro (projekt `TCXO-48M`), exportováno 14. 12. 2026. Zdrojový projekt EasyEDA není přiložen.

Licence: CERN-OHL-S-2.0 ([`../LICENSE`](../LICENSE)).
