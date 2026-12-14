#!/usr/bin/env python3
"""c5_comb.py: the C5's comb of weak lines (every 3906.25 Hz = IN_RATE / 128 on 2026-12-10/14): record it at several centres and
estimator run lengths (REARM) and measure its spacing and where it sits, to tell what makes it.

    tools/c5_comb.py rec build/comb/load                       (50R on the input: 2320.804 and 2330.804 x REARM 128, 100, 160)
    tools/c5_comb.py rec build/comb/load --centers 2320.804e6 --rearms 128 64 --gain 80 --seconds 20
    tools/c5_comb.py ana build/comb/load_*.json                (analyse recordings again, also the page's Record: BASE.json + BASE.cf32)

Hypotheses (c5nb/main/rx.c): A) the restart of the IQ estimator every REARM inputs leaves a step that the run template does not
take off fully -> lines every IN_RATE / REARM, placed on the LO (the run starts are locked to the sample clock, not to RF);
B) a harmonic of the 80 MHz clock (29 x 80 = 2320.000) chopped by the runs -> lines every IN_RATE / REARM placed on the whole
2320.000 (seen 2026-12-10: 2320.000 + k x 3906.25 to 0.01 Hz), and none / weaker on 2330.804, which is not near a multiple of 80 MHz.
So: the spacing follows REARM in both; where the lines sit (their offset from the LO, from the whole MHz and from the nearest
multiple of 80 MHz, modulo the spacing) and whether they are there at 2330 tells A from B.

Analysis: a Welch spectrum (65536 points, about 1 Hz), lines = local maxima at least --min-db over the median; the spacing is the
largest one on whose grid most lines fall (100-20000 Hz, from the differences of the lines, then a least-squares fit of the line frequencies on their grid
numbers); lines off the grid (signals, the PLL's spur, sidebands) are listed apart. Several combs are fitted one after another
(the strongest grid first). REARM other than 128 also changes the run template's length (diagnostics, RAM only): rec sets 128
back at the end, a reset does too.
"""
import argparse
import datetime
import glob
import json
import os
import sys

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from iqs_record import BOARDS, Esp, log, record  # noqa: E402
from nbports import C5_PORT, tty_release  # noqa: E402

IN_RATE = 500e3                        # c5nb: estimator reads per second
NFFT = 1 << 16


def spectrum(x, fs):
    w = np.hanning(NFFT)
    segs = [np.abs(np.fft.fft(x[i:i + NFFT] * w)) ** 2 for i in range(0, len(x) - NFFT + 1, NFFT // 2)]
    p = 10 * np.log10(np.fft.fftshift(np.mean(segs, 0)) + 1e-30)
    return np.fft.fftshift(np.fft.fftfreq(NFFT, 1 / fs)), p


def find_lines(f, p, fs, min_db, sep=50.0, most=60):
    """Local maxima min_db over the median, at least sep Hz apart, the band edges (filter slopes) left out; the strongest most."""
    floor = np.median(p)
    edge = 0.45 * fs
    cand = [i for i in range(1, len(p) - 1)
            if p[i] >= p[i - 1] and p[i] > p[i + 1] and p[i] - floor >= min_db and abs(f[i]) < edge]
    lines = []
    for i in sorted(cand, key=lambda i: -p[i]):
        if all(abs(f[i] - g) > sep for g, _ in lines):
            # parabolic interpolation of the peak
            a, b, c = p[i - 1], p[i], p[i + 1]
            d = 0.5 * (a - c) / (a - 2 * b + c) if a - 2 * b + c else 0.0
            lines.append((f[i] + d * (f[1] - f[0]), b - floor))
            if len(lines) == most:
                break
    return sorted(lines), floor


def fit_comb(freqs, tol=3.0):
    """The largest spacing whose grid holds most lines: (spacing, offset, members mask) or None."""
    fr = np.asarray(freqs)
    if len(fr) < 4:
        return None
    diff = np.abs(fr[:, None] - fr[None, :])[np.triu_indices(len(fr), 1)]
    ds = np.unique(np.round(np.concatenate([diff / k for k in range(1, 9)]), 1))   # candidates: a difference of two lines / 1..8
    ds = ds[(ds >= 100.0) & (ds <= 20000.0)]
    if not len(ds):
        return None
    score = np.empty(len(ds), int)
    for i in range(0, len(ds), 200):                        # grid through each line in turn: the best count (outliers do not pull it)
        d = ds[i:i + 200, None, None]
        r = (fr[None, :, None] - fr[None, None, :]) / d
        r = np.abs((r + 0.5) % 1.0 - 0.5)
        score[i:i + 200] = (r < np.minimum(tol, 0.01 * d) / d).sum(1).max(1)   # within 1 % of a small spacing: no chance fits
    nmax = score.max()
    if nmax < 4:
        return None
    d = ds[score >= 0.9 * nmax].max()                       # the largest: its half and third score as well
    r = np.abs(((fr[:, None] - fr[None, :]) / d + 0.5) % 1.0 - 0.5) * d
    c0 = fr[np.argmax((r < tol).sum(0))]                    # a line on the grid
    for _ in range(3):                                      # refine: line = d * k + c, least squares on the members
        k = np.round((fr - c0) / d)
        m = np.abs(fr - c0 - k * d) < tol * 3
        A = np.vstack([k[m], np.ones(m.sum())]).T
        (d, c0), *_ = np.linalg.lstsq(A, fr[m], rcond=None)
    k = np.round((fr - c0) / d)
    m = np.abs(fr - c0 - k * d) < tol
    return d, c0, m


def wrap(x, d):
    return (x + d / 2) % d - d / 2


def analyse(base, min_db):
    meta = json.load(open(base + ".json"))
    x = np.fromfile(base + ".cf32", np.complex64)
    fs, centre = meta["fs"], meta["lo_hz"]
    lo_pll = meta.get("lo_pll_hz", centre - BOARDS["c5"]["ring_hz"] / 4)
    rearm = meta.get("rearm", 128)
    f, p = spectrum(x, fs)
    lines, floor = find_lines(f, p, fs, min_db)
    out = {"base": base, "centre_hz": centre, "lo_pll_hz": lo_pll, "rearm": rearm, "gain": meta.get("gain"),
           "lines": len(lines)}
    print(f"\n== {os.path.basename(base)}: centre {centre / 1e6:.6f} MHz, LO {lo_pll / 1e6:.6f}, REARM {rearm} "
          f"(IN_RATE/REARM {IN_RATE / rearm:.2f} Hz), gain {meta.get('gain')}, {len(x) / fs:.1f} s; {len(lines)} lines >= {min_db} dB")
    fr = np.array([g for g, _ in lines])
    db = np.array([v for _, v in lines])
    left = np.ones(len(fr), bool)
    out["combs"] = []
    while left.sum() >= 6 and len(out["combs"]) < 3:     # comb after comb: the strongest grid first, its lines taken out
        res = fit_comb(fr[left])
        if res is None or res[2].sum() < 6:
            break
        d, _, mm = res
        m = np.zeros(len(fr), bool)
        m[np.flatnonzero(left)[mm]] = True
        left &= ~m
        on, lvl = centre + fr[m], db[m]
        ref = on[np.argmax(lvl)]                            # the strongest grid line
        whole_mhz = np.floor(ref / 1e6) * 1e6
        x80 = np.round(ref / 80e6) * 80e6
        off_lo, off_mhz, off_80 = wrap(ref - lo_pll, d), wrap(ref - whole_mhz, d), wrap(ref - x80, d)
        rms = np.sqrt(np.mean(wrap(on - ref, d) ** 2))
        out["combs"].append({"spacing_hz": d, "expected_hz": IN_RATE / rearm, "members": int(m.sum()),
                             "median_db": float(np.median(lvl)), "max_db": float(lvl.max()), "off_lo_hz": off_lo,
                             "off_whole_mhz_hz": off_mhz, "off_80mhz_hz": off_80, "rms_hz": rms, "x80_mhz": x80 / 1e6})
        print(f"   comb: spacing {d:.3f} Hz (IN_RATE/REARM {IN_RATE / rearm:.3f}, ratio {d / (IN_RATE / rearm):.4f}), "
              f"{m.sum()} lines, median {np.median(lvl):.1f} dB, max {lvl.max():.1f} dB over the floor, grid scatter {rms:.2f} Hz")
        print(f"         offset (mod spacing): from the LO {off_lo:+8.2f} Hz | from the whole MHz {off_mhz:+8.2f} Hz | "
              f"from {x80 / 1e6:.0f} MHz (n x 80) {off_80:+8.2f} Hz")
    if not out["combs"]:
        print("   no comb (fewer than 6 lines on one grid)")
    for g, v in zip(fr[left], db[left]):
        print(f"   off grid {g:+9.1f} Hz  {centre + g:.1f}  {v:5.1f} dB")
    return out


def table(rows):
    print("\nbase                         centre MHz  REARM  spacing    expected   lines  med dB  off LO   off MHz  off 80M")
    for r in rows:
        name = os.path.basename(r["base"])[:28]
        if not r["combs"]:
            print(f"{name:28} {r['centre_hz'] / 1e6:11.6f} {r['rearm']:5}  {'-':>9}  {IN_RATE / r['rearm']:9.3f}   {r['lines']:4}   (no comb)")
        for c in r["combs"]:
            print(f"{name:28} {r['centre_hz'] / 1e6:11.6f} {r['rearm']:5}  {c['spacing_hz']:9.3f}  {c['expected_hz']:9.3f}   "
                  f"{c['members']:4}  {c['median_db']:6.1f}  {c['off_lo_hz']:+7.1f}  {c['off_whole_mhz_hz']:+7.1f}  {c['off_80mhz_hz']:+7.1f}")
            name = ""
    print("A spacing that follows IN_RATE/REARM: the runs make it. Offset steady from the LO across centres: A (the restart); steady"
          "\nfrom the whole MHz / n x 80 MHz and weaker or gone at 2330: B (a clock harmonic chopped by the runs).")


def cmd_rec(a):
    os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
    esp = Esp(a.port)
    bases = []
    try:
        caps = esp.cmd("CAPS")
        if "C5NB" not in caps:
            raise SystemExit(f"not a c5nb board: {caps!r}")
        for centre in a.centers:
            for rearm in a.rearms:
                r = esp.cmd(f"REARM {rearm}")
                log(r.splitlines()[-1] if r else f"REARM {rearm}: no reply")
                base = f"{a.out}_{centre / 1e6:.3f}_r{rearm}"
                t0 = datetime.datetime.now(datetime.timezone.utc)
                x, meta = record(esp, centre, a.seconds, 8, 16, a.gain, "c5")
                x.tofile(base + ".cf32")
                meta.update({"rearm": rearm, "signal_hz": centre, "start_utc": t0.isoformat(timespec="seconds"),
                             "seconds": a.seconds, "samples": len(x), "format": "cf32", "port": a.port, "note": a.note,
                             "firmware": BOARDS["c5"]["firmware"]})
                with open(base + ".json", "w") as f:
                    json.dump(meta, f, indent=1)
                log(f"{base}: {len(x)} samples, gaps {meta['gaps']}, CRC bad {meta['crc_bad']}")
                bases.append(base)
        esp.cmd("REARM 128")
    finally:
        tty_release(esp.s)
    table([analyse(b, a.min_db) for b in bases])


def cmd_ana(a):
    bases = []
    for pat in a.files:
        for p in sorted(glob.glob(pat)) or [pat]:
            bases.append(p[:-5] if p.endswith(".json") else p[:-5] if p.endswith(".cf32") else p)
    table([analyse(b, a.min_db) for b in dict.fromkeys(bases)])


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("rec", help="record the C5 at each centre x REARM, then analyse")
    r.add_argument("out", help="output prefix: OUT_<centre MHz>_r<REARM>.cf32 / .json")
    r.add_argument("--centers", type=float, nargs="+", default=[2320.804e6, 2330.804e6], help="centres in Hz")
    r.add_argument("--rearms", type=int, nargs="+", default=[128, 100, 160], help="inputs per estimator run, 16-204")
    r.add_argument("--gain", type=int, default=60, help="manual gain index 0-89 (default 60)")
    r.add_argument("--seconds", type=float, default=10)
    r.add_argument("--port", default=C5_PORT)
    r.add_argument("--note", default="")
    n = sub.add_parser("ana", help="analyse recordings (BASE.json + BASE.cf32)")
    n.add_argument("files", nargs="+", help="BASE, BASE.json or a glob")
    for s in (r, n):
        s.add_argument("--min-db", type=float, default=8.0, help="lines at least this far over the median, dB (default 8)")
    a = ap.parse_args()
    return cmd_rec(a) if a.cmd == "rec" else cmd_ana(a)


if __name__ == "__main__":
    sys.exit(main())
