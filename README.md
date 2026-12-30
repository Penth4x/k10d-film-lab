# Pentax K10D Film Lab

Browser-based RAW darkroom and K10F v3 recipe studio for the Pentax K10D custom firmware (**PentH4X**).

Every image-processing kernel in Film Lab compiles directly from the exact C sources that run on the camera or model its 2006 Fujitsu Milbeaut M-4 (PRIME) silicon — Film Lab has no standalone ISP algorithms of its own:

- **Hardware ISP kernels** (`third_party/qemu`, branch `frn-publish`): B2Y 5×5 Bayer demosaic + 6-tap chroma decimation + `0x4010B000`/`0x4010C000` tone LUTs, Dual-RESCON 4:4:4 4-channel matrix+LUT / resize / 3×3 convolution (running 55 film simulations via Kolmogorov-Arnold Networks), and the `0x400A` 8×8 2D-DCT spectral engine.
- **On-camera software FX kernels** (`third_party/k10d-firmware-c`, branch `custom/lvgl-lua-poc`): `custom/k10d_fx_kernels.c` — organic silver-halide film grain, smooth radial vignette, Dark Channel Prior haze removal, 90s Quartz Date Back LED imprinter, and anamorphic desqueeze.
- **Direct USB Camera Link (WebSerial + WebUSB)**: connects directly to a Pentax K10D running PentH4X custom firmware (`0x0A17:0x006E`, CDC-ACM) using **WebSerial** on desktop Chromium / Firefox 151+ or **WebUSB** on Android Chromium (via USB-C OTG/hub + Pentax I-USB7/UC-E6 cable) to browse and pull `.DNG`/`.PEF` shots with a live progress bar, push `.K10`/`.LUA` recipes straight to `C:\RECIPES\` + `!reload`, and run an interactive Lua 5.4 / `!diag` console.

## Build

Requires `clang` and `lld` (`wasm-ld`):

```bash
git clone --recurse-submodules https://github.com/Penth4x/k10d-film-lab.git
cd k10d-film-lab
make
```

`make` produces the self-contained static `web/` directory (`index.html`, `filmlab.js`, `prime_isp.wasm`, `presets_t3mujinpack.json`, `sample_k10d_raw.bin`). To also build the single-file offline `dist/filmlab.html` (runs directly via `file://` double-click) and `dist/k10d-film-lab-web.zip`:

```bash
make bundle
```

Serve locally with:

```bash
make serve
```

## Verification

CI verifies on every push:
1. Neither submodule pin (`third_party/qemu`, `third_party/k10d-firmware-c`) has fallen behind its upstream branch (`make check-submodules`).
2. `third_party/qemu/hw/frn/prime/prime_xcheck.c` produces identical per-kernel FNV-1a hashes between native host and `wasm32` (`make xcheck`).
3. `web/prime_isp.wasm` produces **byte-identical** RGBA + histogram output against native x86_64 compilation of the same QEMU hardware (`hw/frn/prime/prime_kernels.c`) and firmware software (`custom/k10d_fx_kernels.c`) C units across a full K10F v3 pipeline (`make test`).

## License

MIT License end-to-end (see [LICENSE](LICENSE)).

Third-party components compiled into Film Lab are all MIT-licensed:
- `third_party/qemu` (`Penth4x/qemu`, `frn-publish`; `hw/frn/prime/`): MIT License (see `third_party/qemu/hw/frn/prime/LICENSE`; the rest of the QEMU repository outside `hw/frn/prime/` retains its own GPL-2.0 license and is not compiled into Film Lab)
- `third_party/k10d-firmware-c` (`Penth4x/k10d-firmware-c`, `custom/lvgl-lua-poc`; `custom/k10d_fx_kernels.{h,c}`): MIT License
- `web/presets_t3mujinpack.json` (fitted from `t3mujinpack` HaldCLUTs, Copyright (c) 2017 Joao Almeida): MIT License
