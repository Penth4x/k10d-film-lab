/*
 * filmlab_wasm.h — Thin K10F v3 WASM/Native Dispatcher for Pentax K10D Film Lab
 *
 * Contains ZERO standalone ISP algorithms:
 *   - Hardware stages dispatch directly to third_party/qemu/hw/frn/k10d_isp_kernels.c
 *   - Software FX stages dispatch directly to third_party/k10d-firmware-c/custom/k10d_fx_kernels.c
 */
#ifndef FILMLAB_WASM_H
#define FILMLAB_WASM_H

#include <stdint.h>

#ifdef __wasm__
#define WASM_EXPORT __attribute__((visibility("default")))
#else
#define WASM_EXPORT
#endif

/* K10F v3 binary header flags (u16 BE @ offset 6) */
#define K10_HDR_OB_PEDESTAL        (1u << 0)
#define K10_HDR_GMACTL_SHARED      (1u << 1)
#define K10_HDR_HN_B000            (1u << 2)
#define K10_HDR_MCAS_EN            (1u << 3)

/* K10F v3 ordered post-B2Y stage opcodes (real K10D camera ops only) */
#define K10_OP_YNR                 1u
#define K10_OP_EE                  2u
#define K10_OP_DCT400A             4u
#define K10_OP_RESCON_CHROMA       5u
#define K10_OP_GRAIN               8u
#define K10_OP_VIGNETTE            9u
#define K10_OP_MONO_LOCK           10u
#define K10_OP_QUARTZ_DATE         11u
#define K10_OP_RESCON_UP444        12u
#define K10_OP_RESCON_444_MAT      13u
#define K10_OP_RESCON_DN422        14u
#define K10_OP_RESCON_BOOST_444    15u
#define K10_OP_DEHAZE              16u
#define K10_OP_DESQUEEZE           17u

#define K10_BUF_CAPACITY           524288u

typedef struct {
    uint32_t flags;
    uint32_t width;
    uint32_t height;
    uint32_t x_par;
    uint32_t y_par;
    uint32_t reserved[16];
} PrimePipeParams;

WASM_EXPORT PrimePipeParams *prime_get_params(void);
WASM_EXPORT uint16_t *prime_get_raw_buf(void);
WASM_EXPORT uint8_t  *prime_get_rgba_buf(void);
WASM_EXPORT uint32_t *prime_get_hist_buf(void);
WASM_EXPORT uint32_t *prime_get_ev_hist_buf(void);
WASM_EXPORT uint8_t  *prime_get_k10_buf(void);

WASM_EXPORT void prime_reset_defaults(void);
WASM_EXPORT void prime_unpack_bayer12_be(const uint8_t *packed, uint32_t full_w, uint32_t full_h,
                                         uint32_t crop_x, uint32_t crop_y,
                                         uint32_t crop_w, uint32_t crop_h,
                                         uint32_t row_stride_bytes);
WASM_EXPORT int  prime_isp_exec_k10(uint32_t k10_len);

#endif /* FILMLAB_WASM_H */
