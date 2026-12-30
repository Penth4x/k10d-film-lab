#!/usr/bin/env node
/*
 * test_prime_xcheck.mjs — Cross-Target QEMU Hardware Kernel Hash Gate:
 * Runs third_party/qemu/hw/frn/prime/prime_xcheck.c compiled as native host binary
 * AND compiled as wasm32, verifying both produce identical per-kernel FNV-1a hashes
 * (B2Y, 0x400A DCT, RESCON matrix, RESCON resize, RESCON 3x3).
 */
import fs from "node:fs";
import { execFileSync } from "node:child_process";

const [nativeBin, wasmPath] = process.argv.slice(2);
if (!nativeBin || !wasmPath) {
  console.error("Usage: node tests/test_prime_xcheck.mjs <prime_xcheck_native> <prime_xcheck.wasm>");
  process.exit(2);
}

const nativeLine = execFileSync(nativeBin, { encoding: "utf8" }).trim();
const { instance } = await WebAssembly.instantiate(fs.readFileSync(wasmPath));
const parts = [4, 0, 1, 2, 3, 5];
const wasmLine = parts.map((p) => `${p}:${(instance.exports.run(7, p) >>> 0).toString(16).padStart(8, "0")}`).join(" ");

if (nativeLine !== wasmLine) {
  console.error(`FAIL: prime_xcheck mismatch!\n  native: ${nativeLine}\n  wasm:   ${wasmLine}`);
  process.exit(1);
}
console.log(`PASS: prime_xcheck native == wasm32 (${wasmLine})`);
