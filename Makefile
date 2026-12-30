# Penth4x/k10d-film-lab — Single-Source-of-Truth Pentax K10D Film Lab
#
# Hardware ISP kernels compile directly from third_party/qemu (frn-publish, hw/frn/prime/).
# Software FX kernels compile directly from third_party/k10d-firmware-c (custom/lvgl-lua-poc).
# Single command `make` builds the static web/ directory using clang + wasm-ld.

CLANG    ?= clang
CC       ?= cc
WASM_LD  ?= $(shell command -v wasm-ld 2>/dev/null || find $(HOME)/.rustup -name rust-lld 2>/dev/null | head -n 1)
LD_FLAGS := $(if $(findstring rust-lld,$(WASM_LD)),-flavor wasm,)

QEMU_DIR := third_party/qemu
FW_DIR   := third_party/k10d-firmware-c

QEMU_PRIME_DIR := $(QEMU_DIR)/hw/frn/prime
QEMU_ISP_SRC   := $(QEMU_PRIME_DIR)/prime_kernels.c
QEMU_XCHECK    := $(QEMU_PRIME_DIR)/prime_xcheck.c
FW_FX_SRC      := $(FW_DIR)/custom/k10d_fx_kernels.c
GLUE_SRC       := src/filmlab_wasm.c

INC_FLAGS   := -Isrc -I$(QEMU_PRIME_DIR) -I$(FW_DIR)/custom
WASM_CFLAGS := --target=wasm32 -O3 -ffreestanding -ffp-contract=off -Wall -Wextra -Werror -nostdlib -fno-builtin $(INC_FLAGS)
HOST_CFLAGS := -O2 -ffp-contract=off -Wall -Wextra -Werror $(INC_FLAGS)

BUILD_DIR := build
WASM_OBJS := $(BUILD_DIR)/filmlab_wasm.o $(BUILD_DIR)/prime_kernels.o $(BUILD_DIR)/k10d_fx_kernels.o

.PHONY: all wasm test xcheck bundle check-submodules serve clean

all: wasm

wasm: web/prime_isp.wasm

$(BUILD_DIR):
	mkdir -p $(BUILD_DIR)

$(BUILD_DIR)/filmlab_wasm.o: $(GLUE_SRC) src/filmlab_wasm.h $(QEMU_PRIME_DIR)/prime_kernels.h $(FW_DIR)/custom/k10d_fx_kernels.h | $(BUILD_DIR)
	$(CLANG) $(WASM_CFLAGS) -c $(GLUE_SRC) -o $@

$(BUILD_DIR)/prime_kernels.o: $(QEMU_ISP_SRC) $(QEMU_PRIME_DIR)/prime_kernels.h $(QEMU_PRIME_DIR)/prime_tables.inc | $(BUILD_DIR)
	$(CLANG) --target=wasm32 -O3 -ffreestanding -ffp-contract=off -nostdlib -I$(QEMU_PRIME_DIR) -c $(QEMU_ISP_SRC) -o $@

$(BUILD_DIR)/k10d_fx_kernels.o: $(FW_FX_SRC) $(FW_DIR)/custom/k10d_fx_kernels.h | $(BUILD_DIR)
	$(CLANG) $(WASM_CFLAGS) -c $(FW_FX_SRC) -o $@

web/prime_isp.wasm: $(WASM_OBJS)
	@test -n "$(WASM_LD)" || { echo "error: wasm-ld not found (install lld)"; exit 1; }
	$(WASM_LD) $(LD_FLAGS) --no-entry --export-dynamic \
		--initial-memory=100663296 --max-memory=134217728 \
		$(WASM_OBJS) -o $@

$(BUILD_DIR)/test_parity: tests/test_parity.c $(GLUE_SRC) $(QEMU_ISP_SRC) $(FW_FX_SRC) | $(BUILD_DIR)
	$(CC) $(HOST_CFLAGS) -Wno-unused-parameter tests/test_parity.c $(GLUE_SRC) $(QEMU_ISP_SRC) $(FW_FX_SRC) -o $@

$(BUILD_DIR)/prime_xcheck_native: $(QEMU_XCHECK) $(QEMU_ISP_SRC) | $(BUILD_DIR)
	$(CC) -O2 -ffp-contract=off -DNATIVE -I$(QEMU_PRIME_DIR) $(QEMU_XCHECK) $(QEMU_ISP_SRC) -o $@

$(BUILD_DIR)/prime_xcheck.o: $(QEMU_XCHECK) $(QEMU_PRIME_DIR)/prime_kernels.h | $(BUILD_DIR)
	$(CLANG) --target=wasm32 -O3 -ffreestanding -ffp-contract=off -nostdlib -I$(QEMU_PRIME_DIR) -c $(QEMU_XCHECK) -o $@

$(BUILD_DIR)/prime_xcheck.wasm: $(BUILD_DIR)/prime_xcheck.o $(BUILD_DIR)/prime_kernels.o
	@test -n "$(WASM_LD)" || { echo "error: wasm-ld not found (install lld)"; exit 1; }
	$(WASM_LD) $(LD_FLAGS) --no-entry --export=run $(BUILD_DIR)/prime_xcheck.o $(BUILD_DIR)/prime_kernels.o -o $@

xcheck: $(BUILD_DIR)/prime_xcheck_native $(BUILD_DIR)/prime_xcheck.wasm
	node tests/test_prime_xcheck.mjs $(BUILD_DIR)/prime_xcheck_native $(BUILD_DIR)/prime_xcheck.wasm

test: xcheck wasm $(BUILD_DIR)/test_parity
	node tests/test_wasm_vs_native.mjs $(BUILD_DIR)/test_parity web/prime_isp.wasm
	node tests/test_k10d_link.mjs

bundle: wasm
	python3 tools/build_standalone.py

check-submodules:
	./tests/check_submodules.sh

serve: wasm
	python3 -m http.server 8765 --directory web

clean:
	rm -rf $(BUILD_DIR) dist web/prime_isp.wasm
