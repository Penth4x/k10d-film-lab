/*
 * test_parity.c — Native host runner for byte-identical WASM vs Native CI verification.
 *
 * Reads a packed 12-bit BE Bayer frame + K10F v3 binary from files (or synthesizes a
 * deterministic fixture exercising B2Y + RESCON 4:4:4/KAN/Conv + 0x400A DCT + Dehaze +
 * Grain + Vignette + Quartz Date + Desqueeze) and writes the exact RGBA + histogram bytes
 * to an output file for byte-for-byte comparison with web/prime_isp.wasm.
 */
#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include <string.h>
#include "filmlab_wasm.h"

static uint8_t *read_all(const char *path, size_t *out_len) {
    FILE *f = fopen(path, "rb");
    if (!f) { perror(path); exit(1); }
    fseek(f, 0, SEEK_END);
    long sz = ftell(f);
    fseek(f, 0, SEEK_SET);
    uint8_t *buf = (uint8_t *)malloc((size_t)sz);
    if (!buf || fread(buf, 1, (size_t)sz, f) != (size_t)sz) {
        fprintf(stderr, "Failed reading %s\n", path);
        exit(1);
    }
    fclose(f);
    *out_len = (size_t)sz;
    return buf;
}

int main(int argc, char **argv) {
    if (argc != 6) {
        fprintf(stderr, "Usage: %s <raw12_be> <w> <h> <k10_file> <out_bin>\n", argv[0]);
        return 2;
    }
    uint32_t w = (uint32_t)atoi(argv[2]);
    uint32_t h = (uint32_t)atoi(argv[3]);

    size_t raw_sz = 0, k10_sz = 0;
    uint8_t *raw_in = read_all(argv[1], &raw_sz);
    uint8_t *k10_in = read_all(argv[4], &k10_sz);

    prime_reset_defaults();
    PrimePipeParams *p = prime_get_params();
    p->width = w;
    p->height = h;
    p->x_par = 0;
    p->y_par = 0;

    prime_unpack_bayer12_be(raw_in, w, h, 0, 0, w, h, (w * 3u) >> 1);
    if (k10_sz > K10_BUF_CAPACITY) {
        fprintf(stderr, "K10 too large: %zu\n", k10_sz);
        return 3;
    }
    memcpy(prime_get_k10_buf(), k10_in, k10_sz);

    int rc = prime_isp_exec_k10((uint32_t)k10_sz);
    if (rc != 0) {
        fprintf(stderr, "prime_isp_exec_k10 failed: rc=%d\n", rc);
        return 4;
    }

    FILE *out = fopen(argv[5], "wb");
    if (!out) { perror(argv[5]); return 5; }
    fwrite(prime_get_rgba_buf(), 1, (size_t)w * (size_t)h * 4u, out);
    fwrite(prime_get_hist_buf(), 4, 4u * 256u, out);
    fwrite(prime_get_ev_hist_buf(), 4, 4u * 256u, out);
    fclose(out);

    free(raw_in);
    free(k10_in);
    return 0;
}
