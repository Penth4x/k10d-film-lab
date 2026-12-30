/*
 * filmlab_wasm.c — Thin K10F v3 WASM/Native Dispatcher for Pentax K10D Film Lab
 *
 * Contains ZERO standalone ISP algorithms:
 *   - Hardware stages dispatch directly to third_party/qemu/hw/frn/prime/prime_kernels.c
 *   - Software FX stages dispatch directly to third_party/k10d-firmware-c/custom/k10d_fx_kernels.c
 */
#include "filmlab_wasm.h"
#include "prime_kernels.h"
#include "k10d_fx_kernels.h"

#define MAX_W   3936u
#define MAX_H   2624u
#define MAX_PIX (MAX_W * MAX_H)
#define STRIP_H 16u

/* ---- Static Zero-Libc Buffers (fits comfortably inside 96 MiB WASM linear memory) ---- */
static PrimePipeParams g_params;
static uint8_t  bank_4010[0x10000];
static uint8_t  wr_4010[0x10000];
static uint8_t  bank_400a[0x10000];

static uint16_t raw_buf[MAX_PIX];
static uint8_t  plane_y[MAX_PIX];
static uint8_t  plane_cb[MAX_PIX / 2u];
static uint8_t  plane_cr[MAX_PIX / 2u];
/* rgba_buf (41.3 MB) doubles as 4:4:4 working planes during UP444..DN422 and DCT scratch */
static uint8_t  rgba_buf[MAX_PIX * 4u];
static uint32_t hist_buf[4u * 256u];
static uint32_t ev_hist_buf[4u * 256u];
static uint8_t  k10_buf[K10_BUF_CAPACITY];

/* 5-row rolling WB-applied Bayer window + 5-row 12-bit linear RGB rings + row chroma scratch */
static uint16_t bayer_win[5u * (MAX_W + 4u)];
static uint16_t lin_r[5u][MAX_W], lin_g[5u][MAX_W], lin_b[5u][MAX_W];
static uint16_t ynr_r[5u][MAX_W], ynr_g[5u][MAX_W], ynr_b[5u][MAX_W];
static uint16_t out_r[MAX_W],     out_g[MAX_W],     out_b[MAX_W];
static uint8_t  row_rcb[MAX_W + 4u];
static uint8_t  row_rcr[MAX_W + 4u];

/* Strip scratch for Dual-RESCON BOOST_444 (16 rows x 3936 px x 4 planes = ~252 KB each) */
static uint8_t  strip_in[4u][STRIP_H * MAX_W];
static uint8_t  strip_tmp[4u][STRIP_H * MAX_W];
static uint8_t  strip_acc[3u][STRIP_H * MAX_W];

/* 12-bit linear -> EV bin LUT spanning [-12.0 .. +4.0 EV] relative to 18.45% mid-grey */
static uint8_t  ev_bin_lut[4096];
static int      ev_bin_ready = 0;

static inline void mem_zero(void *dst, uint32_t n) {
    uint8_t *p = (uint8_t *)dst;
    for (uint32_t i = 0; i < n; i++) p[i] = 0;
}

static inline void mem_copy(void *dst, const void *src, uint32_t n) {
    uint8_t *d = (uint8_t *)dst;
    const uint8_t *s = (const uint8_t *)src;
    for (uint32_t i = 0; i < n; i++) d[i] = s[i];
}

static inline uint16_t rd_be16(const uint8_t *b, uint32_t off) {
    return (uint16_t)(((uint16_t)b[off] << 8) | (uint16_t)b[off + 1u]);
}

static inline uint32_t rd_be32(const uint8_t *b, uint32_t off) {
    return ((uint32_t)b[off] << 24) | ((uint32_t)b[off + 1u] << 16) |
           ((uint32_t)b[off + 2u] << 8) | (uint32_t)b[off + 3u];
}

static inline void wr_be16(uint8_t *b, uint32_t off, uint16_t v) {
    b[off]      = (uint8_t)(v >> 8);
    b[off + 1u] = (uint8_t)(v & 0xffu);
}

static inline void wr_be32(uint8_t *b, uint32_t off, uint32_t v) {
    b[off]      = (uint8_t)(v >> 24);
    b[off + 1u] = (uint8_t)(v >> 16);
    b[off + 2u] = (uint8_t)(v >> 8);
    b[off + 3u] = (uint8_t)(v & 0xffu);
}

static inline int clamp_i(int v, int lo, int hi) {
    return v < lo ? lo : (v > hi ? hi : v);
}

static void init_ev_bin_lut(void) {
    if (ev_bin_ready) return;
    ev_bin_ready = 1;
    ev_bin_lut[0] = 0u;
    for (int i = 1; i < 4096; i++) {
        float v = ((float)i / 4095.0f) / 0.1845f;
        int e = 0;
        while (v >= 2.0f) { v *= 0.5f; e++; }
        while (v < 1.0f)  { v *= 2.0f; e--; }
        float u = (v - 1.0f) / (v + 1.0f);
        float u2 = u * u;
        float lnv = 2.0f * u * (1.0f + u2 * (0.3333333f + u2 * 0.2f));
        float log2v = (float)e + lnv * 1.44269504f;
        float norm = (log2v + 12.0f) / 16.0f;
        int bin = (int)(norm * 255.0f + 0.5f);
        ev_bin_lut[i] = (uint8_t)clamp_i(bin, 0, 255);
    }
}

/* ---- WASM Exports: Shared Memory Buffers & Geometry ---- */
WASM_EXPORT PrimePipeParams *prime_get_params(void)      { return &g_params; }
WASM_EXPORT uint16_t        *prime_get_raw_buf(void)     { return raw_buf; }
WASM_EXPORT uint8_t         *prime_get_rgba_buf(void)    { return rgba_buf; }
WASM_EXPORT uint32_t        *prime_get_hist_buf(void)    { return hist_buf; }
WASM_EXPORT uint32_t        *prime_get_ev_hist_buf(void) { return ev_hist_buf; }
WASM_EXPORT uint8_t         *prime_get_k10_buf(void)     { return k10_buf; }

WASM_EXPORT void prime_reset_defaults(void) {
    init_ev_bin_lut();
    mem_zero(&g_params, (uint32_t)sizeof(g_params));
    mem_zero(bank_4010, (uint32_t)sizeof(bank_4010));
    mem_zero(wr_4010,   (uint32_t)sizeof(wr_4010));
    mem_zero(bank_400a, (uint32_t)sizeof(bank_400a));
    mem_zero(hist_buf,    (uint32_t)sizeof(hist_buf));
    mem_zero(ev_hist_buf, (uint32_t)sizeof(ev_hist_buf));
}

/* Unpack 12-bit big-endian packed K10D Bayer rows into 16-bit raw_buf[] */
WASM_EXPORT void prime_unpack_bayer12_be(const uint8_t *packed, uint32_t full_w, uint32_t full_h,
                                         uint32_t crop_x, uint32_t crop_y,
                                         uint32_t crop_w, uint32_t crop_h,
                                         uint32_t row_stride_bytes) {
    if (crop_w > MAX_W) crop_w = MAX_W;
    if (crop_h > MAX_H) crop_h = MAX_H;
    if (crop_x + crop_w > full_w) crop_w = (full_w > crop_x) ? (full_w - crop_x) : 0u;
    if (crop_y + crop_h > full_h) crop_h = (full_h > crop_y) ? (full_h - crop_y) : 0u;

    for (uint32_t y = 0; y < crop_h; y++) {
        const uint8_t *src = packed + (crop_y + y) * row_stride_bytes;
        uint16_t *dst = raw_buf + y * crop_w;
        for (uint32_t x = 0; x < crop_w; x++) {
            uint32_t sx = crop_x + x;
            uint32_t o = (sx >> 1) * 3u;
            dst[x] = (sx & 1u) == 0u
                ? (uint16_t)(((uint16_t)src[o] << 4) | (src[o + 1u] >> 4))
                : (uint16_t)(((uint16_t)(src[o + 1u] & 0x0fu) << 8) | src[o + 2u]);
        }
    }
    g_params.width  = crop_w;
    g_params.height = crop_h;
    g_params.x_par  = crop_x & 1u;
    g_params.y_par  = crop_y & 1u;
}

/* Compute scene-referred linear EV histogram directly from WB+exposure-scaled Bayer quads */
static void compute_ev_histogram(uint32_t w, uint32_t h, uint32_t x_par, uint32_t y_par,
                                 const int gain[4], int32_t ob_ped) {
    mem_zero(ev_hist_buf, (uint32_t)sizeof(ev_hist_buf));
    for (uint32_t y = 0; y + 1u < h; y += 2u) {
        const uint16_t *r0 = raw_buf + y * w;
        const uint16_t *r1 = r0 + w;
        for (uint32_t x = 0; x + 1u < w; x += 2u) {
            int p00 = (int)r0[x]     - ob_ped; if (p00 < 0) p00 = 0;
            int p01 = (int)r0[x + 1] - ob_ped; if (p01 < 0) p01 = 0;
            int p10 = (int)r1[x]     - ob_ped; if (p10 < 0) p10 = 0;
            int p11 = (int)r1[x + 1] - ob_ped; if (p11 < 0) p11 = 0;
            int R, G, B;
            if ((y_par ^ x_par) == 0u) {
                if (y_par == 0u) { R = p00; G = (p01 + p10) >> 1; B = p11; }
                else             { B = p00; G = (p01 + p10) >> 1; R = p11; }
            } else {
                if (y_par == 0u) { G = (p00 + p11) >> 1; R = p01; B = p10; }
                else             { G = (p00 + p11) >> 1; B = p01; R = p10; }
            }
            int rr = (R * gain[0]) >> 8; if (rr > 4095) rr = 4095;
            int gg = (G * gain[1]) >> 8; if (gg > 4095) gg = 4095;
            int bb = (B * gain[3]) >> 8; if (bb > 4095) bb = 4095;
            int yy = (77 * rr + 150 * gg + 29 * bb) >> 8;
            if (yy > 4095) yy = 4095;
            ev_hist_buf[0u   + ev_bin_lut[yy]]++;
            ev_hist_buf[256u + ev_bin_lut[rr]]++;
            ev_hist_buf[512u + ev_bin_lut[gg]]++;
            ev_hist_buf[768u + ev_bin_lut[bb]]++;
        }
    }
}

/* Fill one WB+exposure-scaled Bayer window row (width bw = w + 4, clamped 2-px borders) */
static void fill_bayer_win_row(const PrimeB2y *b2y, uint32_t w, uint32_t h,
                               uint32_t x_par, uint32_t y_par, int32_t ob_ped,
                               int32_t sy_signed, uint16_t *dst) {
    uint32_t sy = (sy_signed < 0) ? 0u : ((uint32_t)sy_signed >= h ? (h - 1u) : (uint32_t)sy_signed);
    const uint16_t *srow = raw_buf + sy * w;
    uint32_t bw = w + 4u;
    uint32_t rpar = (sy + y_par) & 1u;
    for (uint32_t rx = 0; rx < bw; rx++) {
        uint32_t sx = (rx >= 2u) ? (rx - 2u) : 0u;
        if (sx >= w) sx = w - 1u;
        int v = (int)srow[sx] - ob_ped;
        if (v < 0) v = 0;
        if (b2y->ev_shl2) { v <<= 2; if (v > 4095) v = 4095; }
        uint32_t site = (rpar << 1) | ((sx + x_par) & 1u);
        int gv = (v * b2y->gain[site]) >> 8;
        dst[rx] = (uint16_t)(gv > 4095 ? 4095 : gv);
    }
}

/* Run one full plane through QEMU's exact 8x8 prime_dct400a_block() kernel */
static void run_dct400a_plane_once(const PrimeDctMode *dm, const uint8_t *src, uint8_t *dst,
                                   uint32_t w, uint32_t h) {
    for (uint32_t by = 0; by < h; by += 8u) {
        for (uint32_t bx = 0; bx < w; bx += 8u) {
            if (bx + 8u <= w && by + 8u <= h) {
                const uint8_t *srows[8];
                uint8_t *drows[8];
                for (uint32_t r = 0; r < 8u; r++) {
                    srows[r] = src + (by + r) * w + bx;
                    drows[r] = dst + (by + r) * w + bx;
                }
                prime_dct400a_block(dm, bank_400a, srows, drows);
            } else {
                uint8_t st[8][8], dt[8][8];
                const uint8_t *srows[8];
                uint8_t *drows[8];
                for (uint32_t r = 0; r < 8u; r++) {
                    uint32_t sy = (by + r < h) ? (by + r) : (h - 1u);
                    for (uint32_t c = 0; c < 8u; c++) {
                        uint32_t sx = (bx + c < w) ? (bx + c) : (w - 1u);
                        st[r][c] = src[sy * w + sx];
                    }
                    srows[r] = st[r];
                    drows[r] = dt[r];
                }
                prime_dct400a_block(dm, bank_400a, srows, drows);
                for (uint32_t r = 0; r < 8u && by + r < h; r++) {
                    for (uint32_t c = 0; c < 8u && bx + c < w; c++) {
                        dst[(by + r) * w + (bx + c)] = dt[r][c];
                    }
                }
            }
        }
    }
}

/* Cycle-spun 0x400A 8x8 2D-DCT via QEMU's exact prime_dct400a_block() kernel */
static void exec_dct400a_shifted(uint8_t *plane, uint32_t w, uint32_t h,
                                 uint32_t bank_idx, uint32_t n_passes) {
    static const uint8_t shifts16[16][2] = {
        {0,0}, {4,4}, {0,4}, {4,0},
        {2,2}, {6,6}, {2,6}, {6,2},
        {0,2}, {4,6}, {2,0}, {6,4},
        {0,6}, {4,2}, {6,0}, {2,4},
    };
    PrimeDctMode dm;
    uint16_t mode_reg = (uint16_t)(((bank_idx & 3u) << 12) | 0x8000u); /* LUT_C + LUT_A filter */
    if (!prime_dct400a_mode(mode_reg, &dm)) return;

    if (n_passes < 1u) n_passes = 1u;
    if (n_passes > 16u) n_passes = 16u;
    uint32_t npix = w * h;
    if (n_passes == 1u) {
        run_dct400a_plane_once(&dm, plane, plane, w, h);
        return;
    }

    /* Reuse rgba_buf: [0..2*npix) = uint16_t sum, [2*npix..3*npix) = shifted src, [3*npix..4*npix) = dst */
    uint16_t *acc    = (uint16_t *)(void *)rgba_buf;
    uint8_t  *sh_in  = rgba_buf + 2u * npix;
    uint8_t  *sh_out = rgba_buf + 3u * npix;
    mem_zero(acc, npix * 2u);

    for (uint32_t p = 0; p < n_passes; p++) {
        uint32_t ox = shifts16[p][0];
        uint32_t oy = shifts16[p][1];
        for (uint32_t y = 0; y < h; y++) {
            uint32_t sy = (y + oy < h) ? (y + oy) : (h - 1u);
            const uint8_t *srow = plane + sy * w;
            uint8_t *drow = sh_in + y * w;
            for (uint32_t x = 0; x < w; x++) {
                uint32_t sx = (x + ox < w) ? (x + ox) : (w - 1u);
                drow[x] = srow[sx];
            }
        }
        run_dct400a_plane_once(&dm, sh_in, sh_out, w, h);
        for (uint32_t y = 0; y < h; y++) {
            uint32_t sy = (y >= oy) ? (y - oy) : 0u;
            const uint8_t *srow = sh_out + sy * w;
            uint16_t *arow = acc + y * w;
            for (uint32_t x = 0; x < w; x++) {
                uint32_t sx = (x >= ox) ? (x - ox) : 0u;
                arow[x] = (uint16_t)(arow[x] + srow[sx]);
            }
        }
    }
    uint32_t half = n_passes >> 1;
    for (uint32_t i = 0; i < npix; i++) {
        plane[i] = (uint8_t)((acc[i] + half) / n_passes);
    }
}

/* Parse a 1056-byte (4x256B LUT + 16x int16 BE Q8 matrix) or 800-byte RESCON block */
static void parse_rescon_block(const uint8_t *blk, uint32_t len,
                               uint8_t lut_out[4 * 256], int16_t mat_out[4][4]) {
    uint16_t regs[16];
    if (len == 800u) {
        mem_copy(lut_out, blk, 768u);
        for (uint32_t i = 0; i < 256u; i++) lut_out[768u + i] = (uint8_t)i;
        for (uint32_t k = 0; k < 16u; k++) regs[k] = rd_be16(blk, 768u + k * 2u);
    } else {
        mem_copy(lut_out, blk, 1024u);
        for (uint32_t k = 0; k < 16u; k++) regs[k] = rd_be16(blk, 1024u + k * 2u);
    }
    prime_rc_matrix(regs, mat_out);
}

/* Convert final planar YCbCr 4:2:2 (exact K10D JPEG input) -> RGBA8888 + 4-ch sRGB histogram */
static void finish_rgba_and_hist(uint32_t w, uint32_t h) {
    uint32_t cw = w >> 1;
    mem_zero(hist_buf, (uint32_t)sizeof(hist_buf));
    for (uint32_t y = 0; y < h; y++) {
        const uint8_t *py  = plane_y  + y * w;
        const uint8_t *pcb = plane_cb + y * cw;
        const uint8_t *pcr = plane_cr + y * cw;
        uint8_t *dst = rgba_buf + y * w * 4u;
        for (uint32_t x = 0; x < w; x++) {
            uint32_t cx = x >> 1;
            int Y = (int)py[x];
            int cb = (int)pcb[cx] - 128;
            int cr = (int)pcr[cx] - 128;
            if ((x & 1u) && cx + 1u < cw) {
                cb = (((int)pcb[cx] + (int)pcb[cx + 1u] + 1) >> 1) - 128;
                cr = (((int)pcr[cx] + (int)pcr[cx + 1u] + 1) >> 1) - 128;
            }
            int R = clamp_i(Y + ((359 * cr + 128) >> 8), 0, 255);
            int G = clamp_i(Y - ((88 * cb + 183 * cr + 128) >> 8), 0, 255);
            int B = clamp_i(Y + ((454 * cb + 128) >> 8), 0, 255);
            dst[x * 4u + 0u] = (uint8_t)R;
            dst[x * 4u + 1u] = (uint8_t)G;
            dst[x * 4u + 2u] = (uint8_t)B;
            dst[x * 4u + 3u] = 255u;
            hist_buf[0u   + (uint32_t)Y]++;
            hist_buf[256u + (uint32_t)R]++;
            hist_buf[512u + (uint32_t)G]++;
            hist_buf[768u + (uint32_t)B]++;
        }
    }
}

/* ---- Single-Source-of-Truth K10F v3 Binary Interpreter ---- */
WASM_EXPORT int prime_isp_exec_k10(uint32_t k10_len) {
    init_ev_bin_lut();
    if (k10_len < 64u || k10_len > K10_BUF_CAPACITY) return -1;
    if (k10_buf[0] != 0x4bu || k10_buf[1] != 0x31u ||
        k10_buf[2] != 0x30u || k10_buf[3] != 0x46u) return -2;
    if (rd_be16(k10_buf, 4u) != 3u) return -3;

    uint32_t w = g_params.width & ~1u;
    uint32_t h = g_params.height & ~1u;
    if (w < 8u || h < 8u || w > MAX_W || h > MAX_H) return -4;

    uint16_t hdr_flags   = rd_be16(k10_buf, 6u);
    uint16_t wb_r        = rd_be16(k10_buf, 8u);
    uint16_t wb_b        = rd_be16(k10_buf, 10u);
    uint16_t exposure_q8 = rd_be16(k10_buf, 12u);
    uint16_t ob_pedestal = rd_be16(k10_buf, 14u);
    uint16_t op_count    = rd_be16(k10_buf, 16u);
    uint32_t b2y_off     = rd_be32(k10_buf, 20u);
    uint32_t ops_off     = rd_be32(k10_buf, 24u);

    const uint32_t B2Y_BLOCK_SZ = 18u + 18u + 216u + 4096u + 4096u + 12288u;
    if (b2y_off + B2Y_BLOCK_SZ > k10_len) return -5;
    if (op_count > 64u || ops_off + (uint32_t)op_count * 16u > k10_len) return -6;

    if (!wb_r) wb_r = 0x0100u;
    if (!wb_b) wb_b = 0x0100u;
    if (!exposure_q8) exposure_q8 = 256u;
    int32_t ob_ped = (hdr_flags & K10_HDR_OB_PEDESTAL) ? (int32_t)ob_pedestal : 0;

    /* Load real Milbeaut M-4 0x4010xxxx B2Y registers strictly from K10F binary */
    mem_zero(bank_4010, (uint32_t)sizeof(bank_4010));
    mem_zero(wr_4010,   (uint32_t)sizeof(wr_4010));
    wr_be16(bank_4010, 0x0140u, wb_r);
    wr_be16(bank_4010, 0x0142u, wb_b);
    wr_be16(bank_4010, 0x0144u, 0x0100u);
    wr_be16(bank_4010, 0x0146u, 0x0100u);
    wr_be16(bank_4010, 0x0400u, 0x0100u); /* CCM enable */
    wr_be16(bank_4010, 0x0b00u, 0x8000u); /* RGB->YCbCr enable */
    wr_be16(bank_4010, 0x0c00u, 0x0800u); /* Cb/Cr ^0x80 offset-128 */
    wr_be16(bank_4010, 0x0a00u, (uint16_t)(0x0800u | ((hdr_flags & K10_HDR_HN_B000) ? 0x8000u : 0x0000u)));

    const uint8_t *b2y_in = k10_buf + b2y_off;
    mem_copy(bank_4010 + 0x0402u, b2y_in + 0u,  18u);   /* 12-bit CCM */
    mem_copy(bank_4010 + 0x0500u, b2y_in + 18u, 18u);   /* 9-bit M2 (MCAS hue classifier) */
    mem_copy(bank_4010 + 0x0b02u, b2y_in + 18u, 18u);   /* 9-bit M2 RGB->YCbCr */
    if (hdr_flags & K10_HDR_MCAS_EN) {
        /* 12 uniform 30-deg hue sectors (silicon Body #2 verified 0x40100520..054C layout) */
        static const uint16_t k_thr[4] = { 0x0512u, 0x02edu, 0x0000u, 0x0000u };
        static const uint32_t k_ids[4] = { 0x01222000u, 0x34555000u, 0x67888000u, 0x9abbb000u };
        for (uint32_t q = 0u; q < 4u; q++) {
            for (uint32_t b = 0u; b < 4u; b++) {
                wr_be16(bank_4010, 0x0520u + (q * 4u + b) * 2u, k_thr[b]);
            }
            wr_be32(bank_4010, 0x0540u + q * 4u, k_ids[q]);
        }
        for (uint32_t s = 0u; s < 12u; s++) {
            mem_copy(bank_4010 + 0x0560u + s * 0x20u, b2y_in + 36u + s * 18u, 18u);
        }
    }
    mem_copy(bank_4010 + 0xb000u, b2y_in + 252u, 4096u);/* 0x4010B000 HN-LUT */
    if (hdr_flags & K10_HDR_GMACTL_SHARED) {
        mem_copy(bank_4010 + 0xc000u, b2y_in + 252u + 4096u, 4096u); /* 0x4010C000 broadcast LUT */
        wr_4010[0xc000u] = 1u;
    } else {
        /* Per-channel 12->8 hardware RGB gamma LUTs (0x4010D000=R, E000=G, F000=B; Body #2 d364) */
        const uint8_t *rgb_lut = b2y_in + 252u + 4096u + 4096u;
        mem_copy(bank_4010 + 0xd000u, rgb_lut + 0u,    4096u);
        mem_copy(bank_4010 + 0xe000u, rgb_lut + 4096u, 4096u);
        mem_copy(bank_4010 + 0xf000u, rgb_lut + 8192u, 4096u);
        wr_4010[0xd000u] = wr_4010[0xe000u] = wr_4010[0xf000u] = 1u;
    }

    /* Pre-scan K10F ops for hardware B2Y YNR (0x40100700) and 5x5 EE (0x40100800..080E) so they
     * execute at their exact physical Milbeaut M-4 silicon position: 12-bit linear RGB BEFORE
     * 0x4010B000 gain and 0x4010C000..F000 gamma (Body #2 d364). */
    for (uint32_t i = 0; i < op_count; i++) {
        uint32_t eo = ops_off + i * 16u;
        uint8_t  opcode = k10_buf[eo + 0u];
        uint16_t p0     = rd_be16(k10_buf, eo + 2u);
        uint32_t poff   = rd_be32(k10_buf, eo + 8u);
        uint32_t plen   = rd_be32(k10_buf, eo + 12u);
        if (plen > 0u && (poff > k10_len || plen > k10_len - poff)) return -7;
        if (opcode == K10_OP_YNR) {
            wr_be16(bank_4010, 0x0700u, p0);
            wr_4010[0x0702u] = 0u;
            wr_4010[0x0704u] = 0u;
        } else if (opcode == K10_OP_EE) {
            wr_be16(bank_4010, 0x0800u, 0x8003u);
            if (plen == 12u) {
                mem_copy(bank_4010 + 0x0802u, k10_buf + poff, 12u);
            } else {
                /* Stock Pentax K10D FIR [352, -52, 0, -36, 0, 0] << 2 */
                wr_be16(bank_4010, 0x0802u, 0x0580u);
                wr_be16(bank_4010, 0x0804u, 0x0330u);
                wr_be16(bank_4010, 0x0806u, 0x0000u);
                wr_be16(bank_4010, 0x0808u, 0x0370u);
                wr_be16(bank_4010, 0x080au, 0x0000u);
                wr_be16(bank_4010, 0x080cu, 0x0000u);
            }
            wr_be16(bank_4010, 0x080eu, p0 ? p0 : 0x0110u);
            wr_4010[0x3000u] = 0u;
            wr_4010[0x4000u] = 0u;
            wr_4010[0x5000u] = 0u;
        }
    }

    PrimeB2y b2y;
    prime_b2y_from_regs(&b2y, bank_4010, wr_4010, 0x0007u);
    for (int s = 0; s < 4; s++) {
        b2y.gain[s] = (int)(((uint32_t)b2y.gain[s] * (uint32_t)exposure_q8) >> 8);
    }

    compute_ev_histogram(w, h, g_params.x_par, g_params.y_par, b2y.gain, ob_ped);

    /* Stage 1: Hardware B2Y Develop via QEMU's exact prime_b2y_* kernels */
    uint32_t bw = w + 4u;
    uint32_t cw = w >> 1;
    if (!b2y.ynr_en && !b2y.ee_en) {
        for (int32_t r = 0; r < 5; r++) {
            fill_bayer_win_row(&b2y, w, h, g_params.x_par, g_params.y_par, ob_ped, r - 2, bayer_win + (uint32_t)r * bw);
        }
        for (uint32_t y = 0; y < h; y++) {
            if (y > 0u) {
                mem_copy(bayer_win, bayer_win + bw, 4u * bw * (uint32_t)sizeof(uint16_t));
                fill_bayer_win_row(&b2y, w, h, g_params.x_par, g_params.y_par, ob_ped, (int32_t)y + 2, bayer_win + 4u * bw);
            }
            prime_b2y_develop_row(&b2y, bayer_win, bw, 0u, g_params.x_par, (g_params.y_par + y) & 1u, w,
                                  plane_y + y * w, plane_cb + y * cw, plane_cr + y * cw,
                                  row_rcb, row_rcr);
        }
    } else {
        /* 5-row streaming linear RGB rings for hardware YNR + 5x5 EE before B000 & gamma */
        for (int32_t r = 0; r < 5; r++) {
            fill_bayer_win_row(&b2y, w, h, g_params.x_par, g_params.y_par, ob_ped, r - 2, bayer_win + (uint32_t)r * bw);
        }
        int32_t lin_loaded = -1, ynr_loaded = -1;
        for (uint32_t y = 0; y < h; y++) {
            int32_t need_lin = (int32_t)y + ((b2y.ynr_en && b2y.ee_en) ? 4 : 2);
            if (need_lin >= (int32_t)h) need_lin = (int32_t)h - 1;
            while (lin_loaded < need_lin) {
                lin_loaded++;
                if (lin_loaded > 0) {
                    mem_copy(bayer_win, bayer_win + bw, 4u * bw * (uint32_t)sizeof(uint16_t));
                    fill_bayer_win_row(&b2y, w, h, g_params.x_par, g_params.y_par, ob_ped, lin_loaded + 2, bayer_win + 4u * bw);
                }
                int slot = lin_loaded % 5;
                prime_b2y_linear_row(&b2y, bayer_win, bw, 0u, g_params.x_par, (g_params.y_par + (uint32_t)lin_loaded) & 1u,
                                     w, lin_r[slot], lin_g[slot], lin_b[slot]);
            }
            if (b2y.ynr_en && b2y.ee_en) {
                int32_t need_ynr = (int32_t)y + 2;
                if (need_ynr >= (int32_t)h) need_ynr = (int32_t)h - 1;
                while (ynr_loaded < need_ynr) {
                    ynr_loaded++;
                    const uint16_t *wr[5], *wg[5], *wb[5];
                    for (int dy = -2; dy <= 2; dy++) {
                        int32_t sy = ynr_loaded + dy;
                        if (sy < 0) sy = 0; else if (sy >= (int32_t)h) sy = (int32_t)h - 1;
                        wr[dy + 2] = lin_r[sy % 5]; wg[dy + 2] = lin_g[sy % 5]; wb[dy + 2] = lin_b[sy % 5];
                    }
                    int yslot = ynr_loaded % 5;
                    prime_b2y_ynr_row(&b2y, wr, wg, wb, w, ynr_r[yslot], ynr_g[yslot], ynr_b[yslot]);
                }
                const uint16_t *er[5], *eg[5], *eb[5];
                for (int dy = -2; dy <= 2; dy++) {
                    int32_t sy = (int32_t)y + dy;
                    if (sy < 0) sy = 0; else if (sy >= (int32_t)h) sy = (int32_t)h - 1;
                    er[dy + 2] = ynr_r[sy % 5]; eg[dy + 2] = ynr_g[sy % 5]; eb[dy + 2] = ynr_b[sy % 5];
                }
                prime_b2y_ee5x5_row(&b2y, er, eg, eb, w, out_r, out_g, out_b);
            } else {
                const uint16_t *wr[5], *wg[5], *wb[5];
                for (int dy = -2; dy <= 2; dy++) {
                    int32_t sy = (int32_t)y + dy;
                    if (sy < 0) sy = 0; else if (sy >= (int32_t)h) sy = (int32_t)h - 1;
                    wr[dy + 2] = lin_r[sy % 5]; wg[dy + 2] = lin_g[sy % 5]; wb[dy + 2] = lin_b[sy % 5];
                }
                if (b2y.ynr_en) prime_b2y_ynr_row(&b2y, wr, wg, wb, w, out_r, out_g, out_b);
                else            prime_b2y_ee5x5_row(&b2y, wr, wg, wb, w, out_r, out_g, out_b);
            }
            prime_b2y_finish_row(&b2y, out_r, out_g, out_b, w, plane_y + y * w,
                                 plane_cb + y * cw, plane_cr + y * cw, row_rcb, row_rcr);
        }
    }

    /* Stage 2..N: Execute ordered post-B2Y op list strictly from K10F binary */
    uint32_t npix = w * h;
    for (uint32_t i = 0; i < op_count; i++) {
        uint32_t eo = ops_off + i * 16u;
        uint8_t  opcode = k10_buf[eo + 0u];
        uint8_t  oflags = k10_buf[eo + 1u];
        uint16_t p0     = rd_be16(k10_buf, eo + 2u);
        uint16_t p1     = rd_be16(k10_buf, eo + 4u);
        uint16_t p2     = rd_be16(k10_buf, eo + 6u);
        uint32_t poff   = rd_be32(k10_buf, eo + 8u);
        uint32_t plen   = rd_be32(k10_buf, eo + 12u);
        if (plen > 0u && (poff > k10_len || plen > k10_len - poff)) return -7;

        switch (opcode) {
        case K10_OP_YNR:
        case K10_OP_EE:
            /* Already executed inside Stage 1 B2Y 12-bit linear RGB pipeline (pre-B000/gamma). */
            break;
        case K10_OP_DCT400A: {
            if (plen != 580u) return -9;
            const uint8_t *pay = k10_buf + poff;
            mem_copy(bank_400a + 0x0100u, pay + 0u,   128u);
            mem_copy(bank_400a + 0x0180u, pay + 128u, 34u);
            mem_copy(bank_400a + 0x0200u, pay + 162u, 128u);
            mem_copy(bank_400a + 0x0300u, pay + 290u, 128u);
            mem_copy(bank_400a + 0x0380u, pay + 418u, 34u);
            mem_copy(bank_400a + 0x0400u, pay + 452u, 128u);
            if (oflags & 1u) exec_dct400a_shifted(plane_y,  w,  h, 0u, p0 ? p0 : 1u);
            if (oflags & 2u) {
                exec_dct400a_shifted(plane_cb, cw, h, 1u, p1 ? p1 : 1u);
                exec_dct400a_shifted(plane_cr, cw, h, 1u, p1 ? p1 : 1u);
            }
            break;
        }
        case K10_OP_RESCON_CHROMA: {
            static const int16_t k_binom_q8[9] = { 16, 32, 16, 32, 64, 32, 16, 32, 16 };
            uint32_t lvl = p0 > 4u ? 4u : p0;
            for (uint32_t pass = 0; pass < lvl; pass++) {
                prime_rc_conv3x3(plane_cb, plane_cb, cw, h, cw, cw, k_binom_q8, rgba_buf);
                prime_rc_conv3x3(plane_cr, plane_cr, cw, h, cw, cw, k_binom_q8, rgba_buf);
            }
            break;
        }
        case K10_OP_RESCON_UP444: {
            uint8_t *dst0 = rgba_buf;
            uint8_t *dst1 = rgba_buf + npix;
            uint8_t *dst2 = rgba_buf + 2u * npix;
            uint8_t *dst3 = rgba_buf + 3u * npix;
            mem_copy(dst0, plane_y, npix);
            prime_rc_resize(plane_cb, dst1, w, h, cw, w, 0x0100u, 0x0080u, 0u, 0u);
            prime_rc_resize(plane_cr, dst2, w, h, cw, w, 0x0100u, 0x0080u, 0u, 0u);
            for (uint32_t j = 0; j < npix; j++) dst3[j] = 255u;
            break;
        }
        case K10_OP_RESCON_444_MAT: {
            if (plen != 800u && plen != 1056u) return -12;
            uint8_t luts[4 * 256];
            int16_t mat[4][4];
            parse_rescon_block(k10_buf + poff, plen, luts, mat);
            const uint8_t *in_p[4] = {
                rgba_buf, rgba_buf + npix, rgba_buf + 2u * npix, rgba_buf + 3u * npix
            };
            uint8_t *out_p[4] = {
                rgba_buf, rgba_buf + npix, rgba_buf + 2u * npix, rgba_buf + 3u * npix
            };
            prime_rc_mat_lut(in_p, out_p, w, h, w, w, mat, luts);
            break;
        }
        case K10_OP_RESCON_DN422: {
            const uint8_t *src0 = rgba_buf;
            const uint8_t *src1 = rgba_buf + npix;
            const uint8_t *src2 = rgba_buf + 2u * npix;
            mem_copy(plane_y, src0, npix);
            prime_rc_resize(src1, plane_cb, cw, h, w, cw, 0x0100u, 0x0200u, 0u, 0u);
            prime_rc_resize(src2, plane_cr, cw, h, w, cw, 0x0100u, 0x0200u, 0u, 0u);
            break;
        }
        case K10_OP_RESCON_BOOST_444: {
            if (plen == 0u || (plen % 2112u) != 0u || plen > 8448u) return -13;
            uint32_t n_branches = plen / 2112u;
            int shift = ((oflags & 3u) == 1u) ? 2 : (((oflags & 3u) == 2u) ? 3 : 1);
            int accum_in = (oflags & 0x80u) != 0u;
            uint8_t luts[8][4 * 256];
            int16_t mats[8][4][4];
            for (uint32_t p = 0; p < n_branches * 2u; p++) {
                parse_rescon_block(k10_buf + poff + p * 1056u, 1056u, luts[p], mats[p]);
            }
            for (uint32_t y0 = 0; y0 < h; y0 += STRIP_H) {
                uint32_t sh = (y0 + STRIP_H <= h) ? STRIP_H : (h - y0);
                uint32_t sn = sh * w;
                uint32_t off = y0 * w;
                for (uint32_t c = 0; c < 4u; c++) {
                    mem_copy(strip_in[c], rgba_buf + c * npix + off, sn);
                }
                if (accum_in) {
                    for (uint32_t c = 0; c < 3u; c++) mem_copy(strip_acc[c], strip_in[c], sn);
                } else {
                    for (uint32_t c = 0; c < 3u; c++) mem_zero(strip_acc[c], sn);
                }
                const uint8_t *in_p[4]   = { strip_in[0],  strip_in[1],  strip_in[2],  strip_in[3] };
                const uint8_t *tmp_in[4] = { strip_tmp[0], strip_tmp[1], strip_tmp[2], strip_tmp[3] };
                uint8_t       *tmp_p[4]  = { strip_tmp[0], strip_tmp[1], strip_tmp[2], strip_tmp[3] };
                for (uint32_t b = 0; b < n_branches; b++) {
                    prime_rc_mat_lut(in_p,   tmp_p, w, sh, w, w, mats[b * 2u],      luts[b * 2u]);
                    prime_rc_mat_lut(tmp_in, tmp_p, w, sh, w, w, mats[b * 2u + 1u], luts[b * 2u + 1u]);
                    if (b == 0u && !accum_in) {
                        for (uint32_t c = 0; c < 3u; c++) mem_copy(strip_acc[c], strip_tmp[c], sn);
                    } else {
                        for (uint32_t c = 0; c < 3u; c++) {
                            for (uint32_t j = 0; j < sn; j++) {
                                int v = (int)strip_acc[c][j] + (((int)strip_tmp[c][j] - 128) >> shift);
                                strip_acc[c][j] = (uint8_t)clamp_i(v, 0, 255);
                            }
                        }
                    }
                }
                for (uint32_t c = 0; c < 3u; c++) {
                    mem_copy(rgba_buf + c * npix + off, strip_acc[c], sn);
                }
                uint8_t *dst3 = rgba_buf + 3u * npix + off;
                for (uint32_t j = 0; j < sn; j++) dst3[j] = 255u;
            }
            break;
        }
        case K10_OP_GRAIN:
            if (p0 > 0u) {
                k10d_fx_grain_vig(plane_y, w, h, p0, p2, 0u, (uint8_t *)0, (k10d_fx_yield_fn)0, (k10d_fx_copyback_fn)0);
            }
            break;
        case K10_OP_VIGNETTE:
            if (p0 > 0u) {
                k10d_fx_grain_vig(plane_y, w, h, 0u, 0u, p0, (uint8_t *)0, (k10d_fx_yield_fn)0, (k10d_fx_copyback_fn)0);
            }
            break;
        case K10_OP_MONO_LOCK: {
            uint32_t n = cw * h;
            for (uint32_t j = 0; j < n; j++) { plane_cb[j] = 128u; plane_cr[j] = 128u; }
            break;
        }
        case K10_OP_QUARTZ_DATE:
            k10d_fx_quartz_date(plane_y, plane_cb, plane_cr, w, h, 0, poff ? poff : 261225u);
            break;
        case K10_OP_DEHAZE:
            if (p0 > 0u) {
                k10d_fx_dehaze(plane_y, plane_cb, plane_cr, w, h, 0, p0, p1 ? p1 : 60u,
                               (k10d_fx_abort_fn)0, (k10d_fx_yield_fn)0);
            }
            break;
        case K10_OP_DESQUEEZE:
            if (p0 >= 1u && p0 <= 4u) {
                k10d_fx_desqueeze_letterbox(plane_y, plane_cb, plane_cr, w, h, 0, (uint8_t)p0, 0u);
            }
            break;
        default:
            return -11;
        }
    }

    finish_rgba_and_hist(w, h);
    return 0;
}
