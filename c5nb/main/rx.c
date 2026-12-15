/* ESP32-C5 NB transceiver (c5nb): the receiver, a continuous IQ stream as ESP-SDR's IQS on the ESP32-S3. GPL-3.0-or-later.
 *
 * Front end (ESP32-ATV rx/c5rx, after fedaykinofdune/esp32-C5-sdr-tx): phy_set_chanfreq(MHz) plus phy_set_rf_freq_offset(kHz),
 * then pbus work mode, TX off, RX on, RX clock on and a forced gain (force_rx_gain index 0-89; no AGC). The IQ estimator keeps
 * running sums of the 10-bit ADC I and Q at 80 MHz (CTRL0 0x600a044c mode 27:26 = 1, CTRL1 0x600a0450 source 20:19 = 2,
 * count 16:2, start bit 1, enable bit 0; sums at 0x600a0464 / 0x600a0468, >> 6): the difference of two reads is a boxcar of the
 * ADC samples in between. A run ends after 409.6 us, so it is restarted every REARM inputs; the read after a restart only takes
 * the new base, and that input is filled in from its neighbours.
 *
 * Chain (tools/design_taps.py, hb_taps.h): the sums read at IN_RATE (500 kS/s, a boxcar of 160 ADC samples). The LO: FREQ MHz +
 * FOFS kHz, which the PLL rounds down to 1 MHz / 8192 = 122.07 Hz (a generator tone over nine 1 kHz steps). The C5 has spurs of
 * its own at fixed frequencies (spur_hz; 2026-12-15, 50R on the input): 2320.000, about -86 dBm at the input; 5760.00003, with a
 * skirt of +-50 Hz; none at 2331.000, a weak one at 2400.000 - not one on every whole MHz as thought on 2026-12-10. Within
 * SPUR_RANGE of the LO the spur comes into the inputs (folded by IN_RATE), and the base read filled in from its neighbours (below)
 * chops it every run: a comb of lines IN_RATE / REARM apart on the spur's frequency over the whole band (3906.25 Hz, about 16 dB
 * over the noise; its spacing followed REARM, none at 2330.804). So an adaptive canceller takes the spur off the inputs first: an
 * NCO on its folded frequency (the spur less the PLL's LO, known exactly: 5 mHz, its phase 0.02 rad over 12 s), its amplitude and
 * phase estimated over 0.13 s and subtracted, base reads left out (a signal within a Hz or two of the spur goes with it). The
 * spur's level changes by 20 dB from one tuning to the next; in the band at gain 60 it is 68-71 dB over the noise (1 Hz bins)
 * and 18-20 dB is left, the comb goes; 5760: 52 to 29 dB (the skirt stays), its comb 15 to 10 dB. Then a run template taken off:
 * the mean of each place in a run (RAWFOLD 2026-12-10: the even places carry 1.3 % more DC than the odd ones). In mode 2 rotated
 * by (-j)^n so that the centre, IN_RATE / 4 above the LO, comes to 0 Hz (the LO leakage and the receiver's 1/f hump go to
 * -IN_RATE / 4), then three halfbands each decimating by 2: 62.5 kS/s. Each stage has slots of its own among the 8 inputs of an
 * output (HB1 odd, HB2 2 mod 4, HB3 4 mod 8, the output into its frame at 0 mod 8), so that no input period holds more than one
 * of them; a byte of CRC and a byte to USB go into most slots, and a frame's header a word a slot (see iqs_loop); no read is
 * later than 7 cycles once the chain has filled. 1 MS/s did not fit (2026-12-08: an estimator read takes 66 cycles, the rest of
 * an input's work about 100, the stages on average 100 more, of 240). The boxcar lets signals at multiples of IN_RATE from the centre in at -26 dB at
 * the band's edge (+-25 kHz), less nearer the centre.
 *
 * Commands, as ESP-SDR (fw/esp-sdr/docs/iq-stream.md), so that the page and tools/iqs_record.py need only the rate and the LO
 * plan of the C5 (IN_RATE / 4 instead of 4 MHz):
 *   FREQ MHz          the LO's whole MHz (2300-5900); FOFS kHz  a signed kHz offset added to it (the LO = FREQ x 1000 + FOFS kHz)
 *   GAIN MANUAL n     forced RX gain index 0-89; GAIN HARDWARE: no AGC on the C5, the default index (RX_GAIN_DEFAULT); G n the same
 *   IQS ms decim bits rate_code [shift] [mode]
 *                     decim 8 only (of IN_RATE: 62.5 kS/s), bits 8 or 16, rate_code ignored, shift: right shift of the output
 *                     (default 15 - bits, at least 0), mode 0 (centre at the LO) or 2. Reply "IQS rate decim bits shift mode LO_MHz",
 *                     then frames "IQS1" (24-byte header, I Q interleaved, Q inverted as on the S3: LO - RF, CRC32), until any
 *                     byte from the host or ms (0: no limit), then "IQSEND ...".
 *   RAW n             diagnostics: statistics of n raw inputs at IN_RATE (scale of the sums)
 *   RAWFOLD runs      diagnostics: the raw inputs averaged by their place in the estimator run (0: the base read), one line
 *                     "FOLD k I Q" each, for the inputs next to a restart
 *   NOTCH 0|1         the canceller of the C5's spur (see Chain) off / on (default on; RAM only)
 *   REARM n           diagnostics: inputs per estimator run, 16-204 (default REARM_DEFAULT; RAM only)
 */
#include <inttypes.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "c5_led.h"
#include "c5nb.h"
#include "driver/gpio.h"
#include "esp_cpu.h"
#include "esp_rom_sys.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "hal/usb_serial_jtag_ll.h"
#include "soc/soc.h"

#include "hb_taps.h"                     /* tools/design_taps.py */

#define IQE_CTRL0_REG 0x600a044cu
#define IQE_CTRL0_MODE (3u << 26)
#define IQE_CTRL1_REG 0x600a0450u
#define IQE_CTRL1_SRC (3u << 19)
#define IQE_CTRL1_COUNT (0x7fffu << 2)
#define IQE_CTRL1_START (1u << 1)
#define IQE_CTRL1_EN (1u << 0)
#define IQE_SUM_I_REG 0x600a0464u
#define IQE_SUM_Q_REG 0x600a0468u

#define IN_RATE 500000u                  /* estimator reads per second: 480 CPU cycles each */
#define SLOT (CPU_HZ / IN_RATE)
#define REARM_DEFAULT 128u               /* inputs per estimator run (256 us of its 409.6 us): keep, the template needs it */
#define REARM_MAX 204u                   /* 408 us: a run ends after 409.6 us */
#define DECIM 8u
#define HIST 32u                         /* stage history rings, mirrored: a window is contiguous */
#define FIFO_N 16384u                    /* output byte ring (power of two) */
#define FRAME_PAYLOAD 1024u              /* bytes of samples per frame */
#define FRAME_HDR 24u
#define TPL_SHIFT 10                     /* run template: first order per place, 1024 runs = 0.26 s at REARM 128 */
#define RX_GAIN_DEFAULT 50u
#define NOTCH_SIN_BITS 10u               /* the spur canceller's sine table: 1024 points Q14 (phase error -56 dBc of the spur) */
#define NOTCH_SIN_N (1u << NOTCH_SIN_BITS)
#define NOTCH_FRAC 12                    /* its estimate in 1/4096 LSB; subtracted in 1/16 LSB (32-bit products up to 8192 LSB) */
#define NOTCH_UPD 17                     /* first order, 2^16 inputs = 0.13 s (a spur at 2320.020, 68 dB over the noise: 20 dB
                                         * left; 2^18 inputs: 30 dB), rounded: a floor's bias held the estimate at about half the
                                         * spur (2026-12-10: 7 dB off, not 40). In 32 bits:
                                         * with 64-bit products the worst slot took 520 cycles of 480, and the late reads (every
                                         * frame) put lines 244 Hz apart round the spur */
#define SPUR_RANGE 5e6                   /* Hz: a spur this near the LO is taken off (none seen 10.8 MHz away) */

/* the C5's spurs, Hz in its own frame (the PLL's LO as below); 5760: 1 MHz / 32768 above, at two LOs 23 kHz apart */
static const double spur_hz[] = {2320e6, 5760e6 + 1e6 / 32768.0};

static uint32_t rx_mhz = 2320, gain = RX_GAIN_DEFAULT, ctrl1, rearm = REARM_DEFAULT;
static int32_t rx_fofs;                  /* kHz */
static bool rx_ready;
static uint32_t rx_ready_khz;
static uint8_t *fifo;
static uint32_t crc_tab[256];
static int32_t tpl_i[REARM_MAX], tpl_q[REARM_MAX];       /* the run template, << 8 */
static int16_t notch_sin[NOTCH_SIN_N];                    /* Q14 */
static bool notch_on = true;

static uint32_t lo_khz(void) { return (uint32_t)((int32_t)(rx_mhz * 1000u) + rx_fofs); }

static void rx_prepare(void) {
    const uint32_t lo = lo_khz(), mhz = lo / 1000, khz = lo % 1000;
    phy_set_chanfreq(mhz, 0);
    if (khz) phy_set_rf_freq_offset(phy_param[PHY_PARAM_XTAL], mhz, (int)khz);
    phy_stop_tx_tone(1);
    phy_pbus_workmode();
    phy_pbus_xpd_tx_off();
    phy_pbus_xpd_rx_on(1);
    phy_set_rxclk_en(1);
    force_rx_gain(1, gain, 0);
    ant_set();
    REG_WRITE(IQE_CTRL0_REG, (REG_READ(IQE_CTRL0_REG) & ~IQE_CTRL0_MODE) | (1u << 26));
    ctrl1 = (REG_READ(IQE_CTRL1_REG) & ~(IQE_CTRL1_SRC | IQE_CTRL1_COUNT | IQE_CTRL1_START | IQE_CTRL1_EN)) | (2u << 19) |
            IQE_CTRL1_COUNT;
    REG_WRITE(IQE_CTRL1_REG, ctrl1);
    esp_rom_delay_us(3000);              /* PLL and front end settle */
    rx_ready = true;
    rx_ready_khz = lo;
}

static inline void IRAM_ATTR iqe_start(void) {
    REG_WRITE(IQE_CTRL1_REG, ctrl1 | IQE_CTRL1_EN);
    REG_WRITE(IQE_CTRL1_REG, ctrl1 | IQE_CTRL1_EN | IQE_CTRL1_START);
}

/* Q read before and after I, their mean taken at the instant I is (no I/Q skew) */
static inline __attribute__((always_inline)) void iqe_read(int32_t *si, int32_t *sq) {
    const int32_t q1 = (int32_t)REG_READ(IQE_SUM_Q_REG) >> 6;
    *si = (int32_t)REG_READ(IQE_SUM_I_REG) >> 6;
    *sq = (q1 + ((int32_t)REG_READ(IQE_SUM_Q_REG) >> 6)) / 2;
}

/* ------------------------------------------------------------ stream */

typedef struct { int32_t i[2 * HIST], q[2 * HIST]; uint32_t w; } hist_t;

static hist_t h1, h2, h3;
#define IQS_PROF 0                       /* 1: cycles per slot phase (its work, from the end of the wait), shown by IQSEND */
static uint64_t prof_ph[8], prof_rd, prof_pre, prof_stage;

static inline __attribute__((always_inline)) void push(hist_t *h, int32_t i, int32_t q) {
    h->i[h->w] = h->i[h->w + HIST] = i;
    h->q[h->w] = h->q[h->w + HIST] = q;
    h->w = (h->w + 1u) & (HIST - 1u);
}

/* x: the oldest of taps inputs; Q15 halfband */
static inline __attribute__((always_inline)) int32_t hb(const int32_t *x, const int taps, const int32_t centre, const int16_t *side,
                                                        const int nside) {
    const int32_t *const c = x + (taps - 1) / 2;
    int32_t acc = centre * c[0] + (1 << 14);
    for (int j = 0; j < nside; ++j) acc += side[j] * (c[-2 * j - 1] + c[2 * j + 1]);
    return acc >> 15;
}

#define HB(h, k, out_i, out_q)                                                                          \
    do {                                                                                                \
        const uint32_t o = ((h).w - HB##k##_TAPS) & (HIST - 1u);                                        \
        out_i = hb((h).i + o, HB##k##_TAPS, HB##k##_CENTRE, hb##k##_side, HB##k##_SIDE);                \
        out_q = hb((h).q + o, HB##k##_TAPS, HB##k##_CENTRE, hb##k##_side, HB##k##_SIDE);                \
    } while (0)

typedef struct {
    uint32_t late_max, late, slots, frames, dropped, rearms;
    uint64_t samples;
    int32_t spur_i, spur_q;              /* the canceller's estimate (NOTCH_FRAC) */
} iqs_stats_t;

static inline int32_t clampv(int32_t v, int32_t lim) { return v < -lim - 1 ? -lim - 1 : v > lim ? lim : v; }

static void __attribute__((noinline)) IRAM_ATTR iqs_loop(uint32_t bits, uint32_t sh, bool rotate, uint32_t end_slots, uint32_t nco_inc,
                                                        iqs_stats_t *st) {
    const uint32_t bps = bits / 4u, spf = FRAME_PAYLOAD / bps, total = FRAME_HDR + FRAME_PAYLOAD + 4u, M = FIFO_N - 1u;
    const int32_t lim = bits == 16u ? 32767 : 127;
    uint32_t late_max = 0, late = 0, frames = 0, dropped = 0, rearms = 0, seq = 0;
    uint64_t idx = 0;                                         /* output sample index */
    uint32_t left = rearm, s = 0, n = 0;                      /* s: slot; n: input count (rotation) */
    int32_t pi = 0, pq = 0;
    uint32_t tsh = 0;                                         /* the template's shift: log2 of the runs so far, up to TPL_SHIFT */
    int32_t zi1 = 0, zq1 = 0, zi2 = 0, zq2 = 0;               /* the input before (not yet pushed) and the one before that */
    bool base = true, bad1 = true;
    int32_t oi = 0, oq = 0;                                   /* HB3's output, packed at the next 0 mod 8 */
    uint32_t nco_ph = 0;                                      /* the spur canceller (nco_inc 0: off): its phase per input */
    int32_t ai = 0, aq = 0;                                   /* estimate (NOTCH_FRAC) */
    bool out_ready = false;
    /* byte ring: head (written), tail (sent), commit (end of the last whole frame), crc_pos (bytes in the CRC so far) */
    uint32_t head = 0, tail = 0, commit = 0, crc_pos = 0, crc = 0xFFFFFFFFu, chunk = 0;
    uint32_t frame_n = 0, frame_end = 0, skip = 0;            /* samples in the open frame; skip: samples of a dropped frame */
    bool open = false, crc_due = false, drop_flag = false;
    /* the open frame's header: its fields set at the open, copied into the ring a word a slot from hdr_pos (hdr_n bytes so far)
     * ahead of the CRC (head stays a multiple of 4: a word never wraps). All of it in one slot overran it by 330 cycles, and the
     * reads late after it turned the LO's leakage into a pulse every frame (lines 244 Hz apart on the LO; 2026-12-15: the pulse
     * 19-27 dB less, the lines gone) */
    union { uint8_t b[FRAME_HDR]; uint32_t w[FRAME_HDR / 4u]; } hd = {.b = {'I', 'Q', 'S', '1', 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
                                                                        (uint8_t)spf, (uint8_t)(spf >> 8), (uint8_t)bits, 0,
                                                                        (uint8_t)DECIM, 0, 0, (uint8_t)sh}};
    uint32_t hdr_pos = 0, hdr_n = FRAME_HDR;
    memset(tpl_i, 0, sizeof(tpl_i));
    memset(tpl_q, 0, sizeof(tpl_q));
    memset(&h1, 0, sizeof(h1));
    memset(&h2, 0, sizeof(h2));
    memset(&h3, 0, sizeof(h3));
    memset(prof_ph, 0, sizeof(prof_ph));
    prof_rd = prof_pre = prof_stage = 0;
    const unsigned irq = portSET_INTERRUPT_MASK_FROM_ISR();
    REG_WRITE(IQE_CTRL1_REG, ctrl1 | IQE_CTRL1_EN);
    esp_rom_delay_us(1);
    REG_WRITE(IQE_CTRL1_REG, ctrl1 | IQE_CTRL1_EN | IQE_CTRL1_START);
    uint32_t t = esp_cpu_get_cycle_count() + SLOT;
    for (;; ++s) {
        uint32_t c;
        while ((int32_t)((c = esp_cpu_get_cycle_count()) - t) < 0) {}
        const uint32_t c0 = c;
        int32_t si, sq;
        iqe_read(&si, &sq);
        if (IQS_PROF) prof_rd += esp_cpu_get_cycle_count() - c;
        c -= t;
        if (s >= 256u) {                                      /* the start (the chain filling) is late by up to 480 */
            if (c > late_max) late_max = c;
            if (c >= SLOT) ++late;
        }
        t += SLOT;
        int32_t vi = clampv(si - pi, 32767), vq = clampv(sq - pq, 32767);
        pi = si;
        pq = sq;
        const bool bad = base;                                /* the first read of a run: only its base */
        const uint32_t k = rearm - left;                      /* its place in the run */
        base = false;
        if (nco_inc) {                                        /* the spur off: e = v - a e^(j phase), a += e e^(-j phase) / 2^17 */
            const uint32_t j = nco_ph >> (32u - NOTCH_SIN_BITS);
            const int32_t c = notch_sin[(j + NOTCH_SIN_N / 4u) & (NOTCH_SIN_N - 1u)], sn = notch_sin[j];
            nco_ph += nco_inc;
            if (!bad) {
                const int32_t bi = ai >> (NOTCH_FRAC - 4), bq = aq >> (NOTCH_FRAC - 4);
                vi -= (bi * c - bq * sn + (1 << 17)) >> 18;
                vq -= (bi * sn + bq * c + (1 << 17)) >> 18;
                ai += (vi * c + vq * sn + (1 << (NOTCH_UPD - 1))) >> NOTCH_UPD;
                aq += (vq * c - vi * sn + (1 << (NOTCH_UPD - 1))) >> NOTCH_UPD;
            }
        }
        if (--left == 0) {
            iqe_start();
            base = true;
            left = rearm;
            if (++rearms + 1u >= (2u << tsh) && tsh < TPL_SHIFT) ++tsh;   /* a mean of the runs so far, then first order */
        }
        if (!bad) {
            tpl_i[k] += ((vi << 8) - tpl_i[k]) >> tsh;
            tpl_q[k] += ((vq << 8) - tpl_q[k]) >> tsh;
        }
        vi -= tpl_i[k] >> 8;
        vq -= tpl_q[k] >> 8;
        int32_t zi = vi, zq = vq;                             /* times (-j)^n: the centre IN_RATE / 4 above the LO to 0 Hz */
        if (rotate) {
            switch (n & 3u) {
            case 1: zi = vq; zq = -vi; break;
            case 2: zi = -vi; zq = -vq; break;
            case 3: zi = -vq; zq = vi; break;
            default: break;
            }
        }
        ++n;
        if (bad1) {                                           /* the input before was a base read: from its neighbours */
            zi1 = (zi2 + zi) / 2;
            zq1 = (zq2 + zq) / 2;
        }
        push(&h1, zi1, zq1);
        zi2 = zi1;
        zq2 = zq1;
        zi1 = zi;
        zq1 = zq;
        bad1 = bad;
        const uint32_t ph = s & 7u;
        uint32_t cp = 0;
        if (IQS_PROF) { cp = esp_cpu_get_cycle_count(); prof_pre += cp - c0; }
        if (ph & 1u) {
            int32_t yi, yq;
            HB(h1, 1, yi, yq);
            push(&h2, yi, yq);
        } else if ((ph & 3u) == 2u) {
            int32_t yi, yq;
            HB(h2, 2, yi, yq);
            push(&h3, yi, yq);
        } else if (ph == 4u) {
            HB(h3, 3, oi, oq);
            out_ready = s >= 256u;                            /* the chain filled */
        } else if (out_ready) {                               /* ph 0: the output into its frame */
            out_ready = false;
            if (skip) {
                --skip;
            } else {
                if (!open) {
                    if (crc_due || FIFO_N - (head - tail) < total) {   /* no room (or the last CRC not done): drop a frame */
                        skip = spf - 1u;
                        ++dropped;
                        drop_flag = true;
                        idx += 1;
                        goto usb;
                    }
                    hd.w[1] = seq;                            /* little endian */
                    hd.w[2] = (uint32_t)idx;
                    hd.w[3] = (uint32_t)(idx >> 32);
                    hd.b[19] = drop_flag ? 2u : 0u;
                    hdr_pos = head;
                    hdr_n = 0;
                    head += FRAME_HDR;
                    ++seq;
                    drop_flag = false;
                    open = true;
                    frame_n = 0;
                }
                const int32_t a = clampv(oi >> sh, lim), b = clampv(-oq >> sh, lim);   /* Q inverted: LO - RF, as the S3 */
                if (bits == 16u) {
                    fifo[head & M] = (uint8_t)a;
                    fifo[(head + 1u) & M] = (uint8_t)(a >> 8);
                    fifo[(head + 2u) & M] = (uint8_t)b;
                    fifo[(head + 3u) & M] = (uint8_t)(b >> 8);
                    head += 4u;
                } else {
                    fifo[head & M] = (uint8_t)a;
                    fifo[(head + 1u) & M] = (uint8_t)b;
                    head += 2u;
                }
                if (++frame_n == spf) {                       /* the frame is whole: its CRC goes after it, when done */
                    open = false;
                    crc_due = true;
                    frame_end = head;
                    head += 4u;
                    ++frames;
                }
            }
            idx += 1;
        }
    usb:
        if (IQS_PROF) prof_stage += esp_cpu_get_cycle_count() - cp;
        if (ph != 4u) {
            if (hdr_n < FRAME_HDR && (ph & 3u) != 2u) {       /* the header ahead of the CRC (one byte a slot), not with HB2 */
                *(uint32_t *)(fifo + ((hdr_pos + hdr_n) & M)) = hd.w[hdr_n / 4u];
                hdr_n += 4u;
            }
            if (crc_due || open) {                            /* a byte into the CRC */
                const uint32_t lim_pos = crc_due ? frame_end : head;
                if (crc_pos != lim_pos) {
                    crc = crc_tab[(crc ^ fifo[crc_pos & M]) & 255u] ^ (crc >> 8);
                    ++crc_pos;
                } else if (crc_due) {
                    crc ^= 0xFFFFFFFFu;
                    for (int k = 0; k < 4; ++k) fifo[(frame_end + k) & M] = (uint8_t)(crc >> (8 * k));
                    crc_pos = commit = frame_end + 4u;
                    crc = 0xFFFFFFFFu;
                    crc_due = false;
                }
            }
            if (tail != commit && (chunk || USB_SERIAL_JTAG.ep1_conf.serial_in_ep_data_free)) {
                USB_SERIAL_JTAG.ep1.val = fifo[tail & M];     /* the whole register: a bit-field store reads it first */
                ++tail;
                if (++chunk == 64u || tail == commit) {
                    usb_serial_jtag_ll_txfifo_flush();
                    chunk = 0;
                }
            }
        }
        if (IQS_PROF) prof_ph[ph] += esp_cpu_get_cycle_count() - c0;
        if ((s & 1023u) == 0 && usb_serial_jtag_ll_rxfifo_data_available()) break;   /* any byte from the host */
        if (end_slots && s >= end_slots) break;
    }
    portCLEAR_INTERRUPT_MASK_FROM_ISR(irq);
    if (chunk) usb_serial_jtag_ll_txfifo_flush();
    if (crc_due) {                                            /* the last whole frame's CRC */
        for (; crc_pos != frame_end; ++crc_pos) crc = crc_tab[(crc ^ fifo[crc_pos & M]) & 255u] ^ (crc >> 8);
        crc ^= 0xFFFFFFFFu;
        for (int k = 0; k < 4; ++k) fifo[(frame_end + k) & M] = (uint8_t)(crc >> (8 * k));
        commit = frame_end + 4u;
    }
    while (tail != commit) {                                  /* the whole frames still in the ring; an open one is dropped */
        const uint32_t from = tail & M, nb = commit - tail, run = from + nb <= FIFO_N ? nb : FIFO_N - from;
        usb_write(fifo + from, run);
        tail += run;
    }
    *st = (iqs_stats_t){late_max, late, s, frames, dropped, rearms, idx, ai, aq};
}

/* The canceller's phase step per input for the C5's spur within SPUR_RANGE of the LO (folded by IN_RATE: the step wraps), 0 when
 * there is none or it is off. The LO is the PLL's: the kHz rounded down to 1 MHz / 8192. */
static uint32_t spur_inc(void) {
    const double lo = (double)((uint64_t)lo_khz() * 8192u / 1000u) * (1e6 / 8192.0);
    if (!notch_on) return 0;
    for (size_t k = 0; k < sizeof(spur_hz) / sizeof(spur_hz[0]); ++k) {
        const double f = spur_hz[k] - lo;
        if (fabs(f) < SPUR_RANGE) return (uint32_t)(uint64_t)llround(f / IN_RATE * 4294967296.0);
    }
    return 0;
}

static void iqs(char *args) {
    long ms = -1, decim = 0, bits = 0, rate = 0, shift = -1, mode = 2;
    const int na = sscanf(args, "%ld %ld %ld %ld %ld %ld", &ms, &decim, &bits, &rate, &shift, &mode);
    if (na < 4 || ms < 0 || decim != (long)DECIM || (bits != 8 && bits != 16) || (na >= 5 && (shift < 0 || shift > 15)) ||
        (mode != 0 && mode != 2)) {
        say("ERR IQS ms decim(8: %lu S/s) bits(8|16) rate_code [shift 0-15] [mode 0|2]\r\n", (unsigned long)(IN_RATE / DECIM));
        return;
    }
    if (na < 5) shift = 15 - bits < 0 ? 0 : 15 - bits;
    if (!fifo) { say("ERR IQS no memory\r\n"); return; }
    if (!rx_ready || rx_ready_khz != lo_khz()) rx_prepare();
    force_rx_gain(1, gain, 0);
    usb_drain();
    say("IQS %lu %ld %ld %ld %ld %.3f\r\n", (unsigned long)(IN_RATE / DECIM), decim, bits, shift, mode, lo_khz() / 1000.0);
    led(LED_RX);
    iqs_stats_t st;
    const uint32_t inc = spur_inc();
    iqs_loop((uint32_t)bits, (uint32_t)shift, mode == 2, ms ? (uint32_t)((uint64_t)ms * IN_RATE / 1000u) : 0u, inc, &st);
    led(LED_IDLE);
    esp_rom_delay_us(20000);
    usb_drain();
    say("\r\nIQSEND frames %lu samples %llu dropped %lu late %lu worst %lu slots %lu rearms %lu gain %lu spur %.2f Hz %.2f\r\n",
        (unsigned long)st.frames, (unsigned long long)st.samples, (unsigned long)st.dropped, (unsigned long)st.late,
        (unsigned long)st.late_max, (unsigned long)st.slots, (unsigned long)st.rearms, (unsigned long)gain,
        (int32_t)inc / 4294967296.0 * IN_RATE, hypot(st.spur_i, st.spur_q) / (1 << NOTCH_FRAC));   /* folded Hz, amplitude (0: off) */
    if (IQS_PROF && st.slots >= 8u) {
        char b[200];
        int k = snprintf(b, sizeof(b), "PROF read %lu pre %lu stage %lu, phases", (unsigned long)(prof_rd / st.slots),
                     (unsigned long)(prof_pre / st.slots), (unsigned long)(prof_stage / st.slots));
        for (int p = 0; p < 8 && k < (int)sizeof(b); ++p) k += snprintf(b + k, sizeof(b) - k, " %lu", (unsigned long)(prof_ph[p] * 8u / st.slots));
        say("%s\r\n", b);
    }
}

/* RAW n: n inputs at IN_RATE (base reads left out): min, max, mean, rms of I and Q - the scale of the sums for the chain */
static void __attribute__((noinline)) IRAM_ATTR raw_loop(uint32_t n, int32_t *mn, int32_t *mx, int64_t *sum, uint64_t *sq2) {
    uint32_t left = rearm;
    int32_t pi = 0, pq = 0;
    bool base = true;
    const unsigned irq = portSET_INTERRUPT_MASK_FROM_ISR();
    iqe_start();
    uint32_t t = esp_cpu_get_cycle_count() + SLOT;
    for (uint32_t k = 0; k < n + 4u; ++k) {
        while ((int32_t)(esp_cpu_get_cycle_count() - t) < 0) {}
        t += SLOT;
        int32_t si, sq;
        iqe_read(&si, &sq);
        const int32_t v[2] = {si - pi, sq - pq};
        pi = si;
        pq = sq;
        if (!base && k >= 4u)
            for (int j = 0; j < 2; ++j) {
                if (v[j] < mn[j]) mn[j] = v[j];
                if (v[j] > mx[j]) mx[j] = v[j];
                sum[j] += v[j];
                sq2[j] += (uint64_t)((int64_t)v[j] * v[j]);
            }
        base = false;
        if (--left == 0) {
            iqe_start();
            base = true;
            left = rearm;
        }
    }
    portCLEAR_INTERRUPT_MASK_FROM_ISR(irq);
}

/* RAWFOLD: the sums of the raw inputs by their place k in the run (0: the base read); the first run is left out */
static void __attribute__((noinline)) IRAM_ATTR fold_loop(uint32_t runs, int64_t *fi, int64_t *fq) {
    int32_t pi = 0, pq = 0;
    const unsigned irq = portSET_INTERRUPT_MASK_FROM_ISR();
    iqe_start();
    uint32_t t = esp_cpu_get_cycle_count() + SLOT;
    for (uint32_t r = 0; r <= runs; ++r)
        for (uint32_t k = 0; k < rearm; ++k) {
            while ((int32_t)(esp_cpu_get_cycle_count() - t) < 0) {}
            t += SLOT;
            int32_t si, sq;
            iqe_read(&si, &sq);
            if (r) {
                fi[k] += si - pi;
                fq[k] += sq - pq;
            }
            pi = si;
            pq = sq;
            if (k == rearm - 1u) iqe_start();
        }
    portCLEAR_INTERRUPT_MASK_FROM_ISR(irq);
}

static void rawfold(uint32_t runs) {
    if (runs < 10u || runs > 50000u) { say("ERR RAWFOLD runs (10-50000)\r\n"); return; }
    if (!rx_ready || rx_ready_khz != lo_khz()) rx_prepare();
    force_rx_gain(1, gain, 0);
    int64_t *f = calloc(2u * REARM_MAX, sizeof(int64_t));
    if (!f) { say("ERR RAWFOLD no memory\r\n"); return; }
    fold_loop(runs, f, f + REARM_MAX);
    say("RAWFOLD LO %.3f MHz gain %lu runs %lu of %lu inputs at %lu S/s\r\n", lo_khz() / 1000.0, (unsigned long)gain,
        (unsigned long)runs, (unsigned long)rearm, (unsigned long)IN_RATE);
    for (uint32_t k = 0; k < rearm; ++k)
        say("FOLD %lu %.2f %.2f\r\n", (unsigned long)k, (double)f[k] / runs, (double)f[REARM_MAX + k] / runs);
    say("RAWFOLD END\r\n");
    free(f);
}

static void raw(uint32_t n) {
    if (n < 100u || n > 10000000u) { say("ERR RAW n (100-10000000)\r\n"); return; }
    if (!rx_ready || rx_ready_khz != lo_khz()) rx_prepare();
    force_rx_gain(1, gain, 0);
    int32_t mn[2] = {INT32_MAX, INT32_MAX}, mx[2] = {INT32_MIN, INT32_MIN};
    int64_t sum[2] = {0};
    uint64_t sq2[2] = {0};
    raw_loop(n, mn, mx, sum, sq2);
    const double m = (double)n * (rearm - 1u) / rearm;        /* about: base reads left out */
    for (int j = 0; j < 2; ++j) {
        const double mean = sum[j] / m, rms = sqrt(sq2[j] / m - mean * mean);
        say("RAW %c min %ld max %ld mean %.1f rms %.1f\r\n", j ? 'Q' : 'I', (long)mn[j], (long)mx[j], mean, rms);
    }
    say("RAW LO %.3f MHz gain %lu inputs %lu at %lu S/s\r\n", lo_khz() / 1000.0, (unsigned long)gain, (unsigned long)n,
        (unsigned long)IN_RATE);
}

/* ------------------------------------------------------------ interface */

void rx_init(void) {
    for (uint32_t k = 0; k < 256; ++k) {                       /* CRC-32 (zlib), reflected */
        uint32_t c = k;
        for (int j = 0; j < 8; ++j) c = c & 1u ? 0xEDB88320u ^ (c >> 1) : c >> 1;
        crc_tab[k] = c;
    }
    fifo = malloc(FIFO_N);
    for (uint32_t k = 0; k < NOTCH_SIN_N; ++k) notch_sin[k] = (int16_t)lroundf(16384.0f * sinf(6.2831853f * k / NOTCH_SIN_N));
}

void rx_radio_lost(void) { rx_ready = false; }

void rx_state(void) {
    say("ST RX LO %.3f MHz (FREQ %lu FOFS %ld) gain %lu ready %u notch %u\r\n", lo_khz() / 1000.0, (unsigned long)rx_mhz, (long)rx_fofs,
        (unsigned long)gain, (unsigned)rx_ready, (unsigned)notch_on);
}

static bool word_is(const char *line, const char *w) {
    const size_t n = strlen(w);
    return !strncmp(line, w, n) && (line[n] == 0 || line[n] == ' ');
}

static bool set_gain(long g) {
    if (g < 0 || g > 89) { say("ERR GAIN MANUAL 0-89 | HARDWARE\r\n"); return false; }
    gain = (uint32_t)g;
    if (rx_ready) force_rx_gain(1, gain, 0);
    return true;
}

bool rx_command(char *line) {
    if (word_is(line, "FREQ")) {
        char *e;
        const long mhz = strtol(line + 4, &e, 10);
        const int64_t lo = (int64_t)mhz * 1000 + rx_fofs;
        if (e == line + 4 || *e || lo < FMIN_KHZ || lo > FMAX_KHZ) {
            say("ERR FREQ MHz: the LO (with FOFS) within %lu-%lu MHz\r\n", (unsigned long)(FMIN_KHZ / 1000), (unsigned long)(FMAX_KHZ / 1000));
            return true;
        }
        rx_mhz = (uint32_t)mhz;
        rx_ready = false;
        say("OK FREQ %lu LO %.3f MHz\r\n", (unsigned long)rx_mhz, lo_khz() / 1000.0);
        return true;
    }
    if (word_is(line, "FOFS")) {
        char *e;
        const long k = strtol(line + 4, &e, 10);
        if (e == line + 4 || *e || k < -999 || k > 999) { say("ERR FOFS kHz (-999..999)\r\n"); return true; }
        rx_fofs = (int32_t)k;
        rx_ready = false;
        say("OK FOFS %ld\r\n", k);
        return true;
    }
    if (word_is(line, "GAIN")) {
        const char *a = line + 4;
        while (*a == ' ') ++a;
        if (!strcmp(a, "HARDWARE")) {
            gain = RX_GAIN_DEFAULT;
            if (rx_ready) force_rx_gain(1, gain, 0);
            say("OK GAIN HARDWARE: no AGC on the C5, manual %lu\r\n", (unsigned long)gain);
        } else if (!strncmp(a, "MANUAL ", 7)) {
            if (set_gain(strtol(a + 7, NULL, 10))) say("OK GAIN MANUAL %lu\r\n", (unsigned long)gain);
        } else {
            say("ERR GAIN MANUAL 0-89 | HARDWARE\r\n");
        }
        return true;
    }
    if (word_is(line, "G")) {
        if (set_gain(strtol(line + 1, NULL, 10))) say("OK G %lu\r\n", (unsigned long)gain);
        return true;
    }
    if (word_is(line, "IQS")) { iqs(line + 3); return true; }
    if (word_is(line, "RAW")) { raw((uint32_t)strtoul(line + 3, NULL, 10)); return true; }
    if (word_is(line, "RAWFOLD")) { rawfold((uint32_t)strtoul(line + 7, NULL, 10)); return true; }
    if (word_is(line, "NOTCH")) {
        notch_on = strtol(line + 5, NULL, 10) != 0;
        say("OK NOTCH %u\r\n", (unsigned)notch_on);
        return true;
    }
    if (word_is(line, "REARM")) {
        const unsigned long r = strtoul(line + 5, NULL, 10);
        if (r < 16u || r > REARM_MAX) { say("ERR REARM 16-%lu\r\n", (unsigned long)REARM_MAX); return true; }
        rearm = (uint32_t)r;
        say("OK REARM %lu (%.2f Hz)\r\n", r, (double)IN_RATE / r);
        return true;
    }
    if (word_is(line, "T")) { say("ERR T: no retune in a stream on the C5 (stop, FREQ / FOFS, IQS)\r\n"); return true; }
    return false;
}
