#!/usr/bin/env node
/*
 * test_wasm_vs_native.mjs — Byte-Identical CI Gate:
 * Verifies web/prime_isp.wasm produces 100% bit-exact output (RGBA + sRGB histogram +
 * scene-linear EV histogram) vs native x86_64 compilation of the exact same QEMU hardware
 * and K10D firmware C units across ALL supported camera stages:
 *   1. B2Y (5x5 silicon demosaic + WB + CCM + 0x4010B000 + 0x4010C000 + 0x40100B02 + 6-tap chroma)
 *   2. RESCON (UP444 + 444_MAT + 2-branch BOOST_444 KAN + DN422 + RESCON_CHROMA 3x3 conv)
 *   3. 0x400A 8x8 2D-DCT (4-pass Y bank 0 + 1-pass Cb/Cr bank 1)
 *   4. Firmware SW FX (Dehaze + Grain + Vignette + Quartz Date + Desqueeze)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";

const [nativeBin, wasmPath] = process.argv.slice(2);
if (!nativeBin || !wasmPath) {
  console.error("Usage: node tests/test_wasm_vs_native.mjs <build/test_parity> <web/prime_isp.wasm>");
  process.exit(2);
}

const W = 160;
const H = 120;

function makeSyntheticRaw12Be(w, h) {
  const rowBytes = (w * 3) >> 1;
  const out = new Uint8Array(h * rowBytes);
  let s = 0x12345678;
  const next = () => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; return s >>> 0; };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x += 2) {
      const base0 = Math.round(((x / w) * 2800 + (y / h) * 900 + ((x ^ y) & 63) * 6));
      const base1 = Math.round((((x + 1) / w) * 2800 + (y / h) * 900 + (((x + 1) ^ y) & 63) * 6));
      const p0 = Math.max(0, Math.min(4095, base0 + (next() & 127)));
      const p1 = Math.max(0, Math.min(4095, base1 + (next() & 127)));
      const off = y * rowBytes + (x >> 1) * 3;
      out[off]     = (p0 >> 4) & 0xff;
      out[off + 1] = ((p0 & 0x0f) << 4) | ((p1 >> 8) & 0x0f);
      out[off + 2] = p1 & 0xff;
    }
  }
  return out;
}

function makeMatrixLutBlock(mat16, lutFn) {
  const out = new Uint8Array(1056);
  const dv = new DataView(out.buffer);
  for (let c = 0; c < 4; c++) {
    for (let i = 0; i < 256; i++) out[c * 256 + i] = lutFn(c, i);
  }
  for (let k = 0; k < 16; k++) dv.setInt16(1024 + k * 2, mat16[k], false);
  return out;
}

function makeFullTestK10(sharedGamma = true) {
  const B2Y_SZ = 18 + 18 + 216 + 4096 + 4096 + 12288;
  const b2y = new Uint8Array(B2Y_SZ);
  const bdv = new DataView(b2y.buffer);
  let bo = 0;
  // CCM (0x40100402)
  const ccm = [394, 9, -61, -48, 486, -96, -12, -94, 434];
  for (const v of ccm) { bdv.setUint16(bo, v & 0x0fff, false); bo += 2; }
  // M2 (0x40100B02)
  const m2 = [77, 150, 29, -43, -85, 128, 128, -107, -21];
  for (const v of m2) { bdv.setUint16(bo, v & 0x01ff, false); bo += 2; }
  // 12-sector MCAS (0x40100560..06DF): test non-identity skin-protected vibrance across sectors!
  for (let s = 0; s < 12; s++) {
    const off = (s === 4 || s === 5) ? -32 : -96;
    const diag = 1024 - 2 * off;
    for (let k = 0; k < 9; k++) {
      const v = (k % 4 === 0) ? diag : off;
      bdv.setUint16(bo, v & 0x3ffc, false); bo += 2;
    }
  }
  // 0x4010B000 linear Filmic highlight rolloff gain (0x80 = 1.0x)
  for (let i = 0; i < 4096; i++) {
    const g = i < 2800 ? 128 : Math.max(96, Math.round(128 - ((i - 2800) / 1295) * 28));
    b2y[bo++] = g;
  }
  // 0x4010C000 shared sRGB-like tone LUT
  for (let i = 0; i < 4096; i++) {
    b2y[bo++] = Math.min(255, Math.round(Math.pow(i / 4095, 1 / 2.2) * 255));
  }
  // 0x4010D000/E000/F000 independent per-channel R/G/B 12->8 gamma LUTs
  const gammas = [2.1, 2.2, 2.35];
  for (const g of gammas) {
    for (let i = 0; i < 4096; i++) {
      b2y[bo++] = Math.min(255, Math.round(Math.pow(i / 4095, 1 / g) * 255));
    }
  }

  // Build RESCON blocks (YC2RGB, 2-branch KAN BOOST, RGB2YC)
  const yc2rgb = makeMatrixLutBlock(
    [256, 0, 359, -180, 256, -88, -183, 136, 256, 454, 0, -228, 0, 0, 0, 256],
    (c, i) => (c === 3 ? 255 : i),
  );
  const rgb2yc = makeMatrixLutBlock(
    [77, 150, 29, 0, -43, -85, 128, 129, 128, -107, -21, 129, 0, 0, 0, 256],
    (c, i) => (c === 3 ? 255 : i),
  );
  const boost = new Uint8Array(4 * 1056);
  boost.set(makeMatrixLutBlock([264, -8, 0, 0, -4, 260, 0, 0, 0, -6, 262, 0, 0, 0, 0, 256], (c, i) => (c === 3 ? 255 : Math.min(255, Math.round(Math.pow(i / 255, 0.96) * 255)))), 0);
  boost.set(makeMatrixLutBlock([256, 0, 0, 0, 0, 256, 0, 0, 0, 0, 256, 0, 0, 0, 0, 256], (c, i) => (c === 3 ? 255 : i)), 1056);
  boost.set(makeMatrixLutBlock([128, 64, -64, 64, -32, 160, 32, 48, 32, -32, 160, 48, 0, 0, 0, 256], (c, i) => (c === 3 ? 255 : i)), 2112);
  boost.set(makeMatrixLutBlock([128, 0, 0, 64, 0, 128, 0, 64, 0, 0, 128, 64, 0, 0, 0, 256], (c, i) => (c === 3 ? 255 : i)), 3168);

  // Build 0x400A 580-byte bank 0 (Y) + bank 1 (Cb/Cr) payload
  const dct = new Uint8Array(580);
  const ddv = new DataView(dct.buffer);
  for (const base of [0, 290]) {
    for (let i = 0; i < 64; i++) {
      const u = i & 7, v = i >> 3;
      const gain = (u + v === 0) ? 256 : Math.max(96, 256 - (u + v) * 18);
      ddv.setUint16(base + i * 2, gain & 0x3ff, false);
      ddv.setUint16(base + 162 + i * 2, ((u + v > 4) ? (-4 & 0x3ff) : 0), false);
    }
  }

  const ops = [
    { op: 1,  fl: 0, p0: 0x7030, p1: 0, p2: 0, pay: null }, // YNR (0x40100700)
    { op: 2,  fl: 0, p0: 0x010c, p1: 0, p2: 0, pay: null }, // 5x5 EE (0x40100800..080E)
    { op: 12, fl: 0, p0: 0,  p1: 0,  p2: 0, pay: null },   // UP444
    { op: 13, fl: 0, p0: 0,  p1: 0,  p2: 0, pay: yc2rgb }, // 444_MAT
    { op: 15, fl: 0, p0: 0,  p1: 0,  p2: 0, pay: boost },  // BOOST_444
    { op: 13, fl: 0, p0: 0,  p1: 0,  p2: 0, pay: rgb2yc }, // 444_MAT
    { op: 14, fl: 0, p0: 0,  p1: 0,  p2: 0, pay: null },   // DN422
    { op: 5,  fl: 0, p0: 2,  p1: 0,  p2: 0, pay: null },   // RESCON_CHROMA
    { op: 4,  fl: 3, p0: 4,  p1: 1,  p2: 0, pay: dct },    // DCT400A (Y 4-pass + C 1-pass)
    { op: 16, fl: 0, p0: 45, p1: 60, p2: 0, pay: null },   // DEHAZE
    { op: 8,  fl: 0, p0: 24, p1: 0,  p2: 7, pay: null },   // GRAIN
    { op: 9,  fl: 0, p0: 85, p1: 0,  p2: 0, pay: null },   // VIGNETTE
    { op: 11, fl: 0, p0: 0,  p1: 0,  p2: 0, inlineOff: 261229, pay: null }, // QUARTZ_DATE
    { op: 17, fl: 0, p0: 4,  p1: 0,  p2: 0, pay: null },   // DESQUEEZE 2.00x
  ];

  const b2yOff = 64;
  const opsOff = b2yOff + B2Y_SZ;
  const payBase = opsOff + ops.length * 16;
  let payTotal = 0;
  for (const o of ops) if (o.pay) payTotal += o.pay.byteLength;

  const out = new Uint8Array(payBase + payTotal);
  const dv = new DataView(out.buffer);
  out.set([0x4b, 0x31, 0x30, 0x46], 0); // "K10F"
  dv.setUint16(4, 3, false);            // v3
  dv.setUint16(6, sharedGamma ? 0x000e : 0x000c, false); // [GMACTL_SHARED |] HN_B000 | MCAS_EN
  dv.setUint16(8, 380, false);          // wb_r
  dv.setUint16(10, 424, false);         // wb_b
  dv.setUint16(12, 256, false);         // exposure_q8
  dv.setUint16(14, 0, false);           // ob_pedestal
  dv.setUint16(16, ops.length, false);
  dv.setUint32(20, b2yOff, false);
  dv.setUint32(24, opsOff, false);
  out.set(b2y, b2yOff);

  let cur = payBase;
  for (let i = 0; i < ops.length; i++) {
    const o = ops[i];
    const eo = opsOff + i * 16;
    out[eo] = o.op;
    out[eo + 1] = o.fl;
    dv.setUint16(eo + 2, o.p0, false);
    dv.setUint16(eo + 4, o.p1, false);
    dv.setUint16(eo + 6, o.p2, false);
    if (o.pay) {
      dv.setUint32(eo + 8, cur, false);
      dv.setUint32(eo + 12, o.pay.byteLength, false);
      out.set(o.pay, cur);
      cur += o.pay.byteLength;
    } else {
      dv.setUint32(eo + 8, o.inlineOff || 0, false);
      dv.setUint32(eo + 12, 0, false);
    }
  }
  return out;
}

const rawBytes = makeSyntheticRaw12Be(W, H);
const wasmBytes = fs.readFileSync(wasmPath);
const { instance } = await WebAssembly.instantiate(wasmBytes);
const wasm = instance.exports;

for (const sharedGamma of [true, false]) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "k10d-parity-"));
  const rawFile = path.join(tmpDir, "raw.bin");
  const k10File = path.join(tmpDir, "test.k10");
  const natOut  = path.join(tmpDir, "native.out");

  const k10Bytes = makeFullTestK10(sharedGamma);
  fs.writeFileSync(rawFile, rawBytes);
  fs.writeFileSync(k10File, k10Bytes);

  execFileSync(nativeBin, [rawFile, String(W), String(H), k10File, natOut], { stdio: "inherit" });
  const nativeBuf = fs.readFileSync(natOut);

  wasm.prime_reset_defaults();
  const p = new Int32Array(wasm.memory.buffer, wasm.prime_get_params(), 21);
  p[1] = W; p[2] = H; p[3] = 0; p[4] = 0;

  const tmpOff = wasm.prime_get_rgba_buf();
  new Uint8Array(wasm.memory.buffer, tmpOff, rawBytes.byteLength).set(rawBytes);
  wasm.prime_unpack_bayer12_be(tmpOff, W, H, 0, 0, W, H, (W * 3) >> 1);
  new Uint8Array(wasm.memory.buffer, wasm.prime_get_k10_buf(), k10Bytes.byteLength).set(k10Bytes);

  const rc = wasm.prime_isp_exec_k10(k10Bytes.byteLength);
  if (rc !== 0) {
    console.error(`FAIL: WASM prime_isp_exec_k10 returned ${rc}`);
    process.exit(1);
  }

  const rgbaLen = W * H * 4;
  const histLen = 4 * 256 * 4;
  const wasmOut = Buffer.concat([
    Buffer.from(new Uint8Array(wasm.memory.buffer, wasm.prime_get_rgba_buf(), rgbaLen)),
    Buffer.from(new Uint8Array(wasm.memory.buffer, wasm.prime_get_hist_buf(), histLen)),
    Buffer.from(new Uint8Array(wasm.memory.buffer, wasm.prime_get_ev_hist_buf(), histLen)),
  ]);

  fs.rmSync(tmpDir, { recursive: true, force: true });

  const shaNat = crypto.createHash("sha256").update(nativeBuf).digest("hex");
  const shaWasm = crypto.createHash("sha256").update(wasmOut).digest("hex");

  if (!nativeBuf.equals(wasmOut)) {
    let firstDiff = -1, diffs = 0;
    for (let i = 0; i < Math.min(nativeBuf.length, wasmOut.length); i++) {
      if (nativeBuf[i] !== wasmOut[i]) {
        if (firstDiff < 0) firstDiff = i;
        diffs++;
      }
    }
    console.error(`FAIL (${sharedGamma ? "C000" : "D/E/F000"}): WASM != Native! bytes=${diffs} firstDiff=${firstDiff} native=${shaNat} wasm=${shaWasm}`);
    process.exit(1);
  }

  console.log(`PASS (${sharedGamma ? "shared C000" : "per-ch D/E/F000"}): 100% byte-identical WASM == Native (${wasmOut.length} bytes, SHA-256 ${shaWasm})`);
}

// Silicon hardware safety gate on web/presets_t3mujinpack.json:
// 1. Every RESCON 4x4 row satisfies |s| <= 504 (prevents 18-bit signed wraparound on Body #2 silicon)
// 2. Every 12-sector MCAS matrix matches silicon row auto-normalization (diag = 1024 - off1 - off2, & 0x3ffc)
const presetsPath = path.resolve(path.dirname(wasmPath), "presets_t3mujinpack.json");
if (fs.existsSync(presetsPath)) {
  const db = JSON.parse(fs.readFileSync(presetsPath, "utf8"));
  let maxAcc = 0, nKan = 0, nMcas = 0;
  for (const pr of db.presets || []) {
    if (Array.isArray(pr.kan4_mats_q8)) {
      nKan++;
      for (let ps = 0; ps < pr.kan4_mats_q8.length; ps++) {
        const ms = pr.kan4_mats_q8[ps];
        for (let r = 0; r < 4; r++) {
          let pos = 0, neg = 0;
          for (let c = 0; c < 4; c++) {
            const v = ms[r * 4 + c];
            if (v > 0) pos += v * 255; else neg += v * 255;
          }
          const hi = (pos + 128) >> 8, lo = (neg + 128) >> 8;
          const peak = Math.max(Math.abs(lo), Math.abs(hi));
          if (peak > maxAcc) maxAcc = peak;
          if (peak > 504) {
            console.error(`FAIL: ${pr.id} pass ${ps} row ${r} exceeds 18-bit RESCON bound: lo=${lo} hi=${hi}`);
            process.exit(1);
          }
        }
      }
    }
    if (Array.isArray(pr.mcas_q10)) {
      nMcas++;
      if (pr.mcas_q10.length !== 12) {
        console.error(`FAIL: ${pr.id} mcas_q10 must have 12 sectors`);
        process.exit(1);
      }
      for (let s = 0; s < 12; s++) {
        const r = pr.mcas_q10[s];
        for (const oi of [1, 2, 3, 5, 6, 7]) {
          if ((r[oi] & 3) !== 0) {
            console.error(`FAIL: ${pr.id} mcas sector ${s} idx ${oi}=${r[oi]} not multiple of 4 (& 0x3ffc)`);
            process.exit(1);
          }
        }
        if (r[0] !== 1024 - r[1] - r[2] || r[4] !== 1024 - r[3] - r[5] || r[8] !== 1024 - r[6] - r[7]) {
          console.error(`FAIL: ${pr.id} mcas sector ${s} violates silicon row-normalization`);
          process.exit(1);
        }
      }
    }
  }
  console.log(`PASS (presets silicon gate): ${nKan} KAN stocks (max RESCON acc=${maxAcc} <= 504), ${nMcas} silicon-normalized 12-sector MCAS stocks`);
}
