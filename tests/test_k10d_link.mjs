#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const jsPath = path.resolve("web/filmlab.js");
const src = fs.readFileSync(jsPath, "utf8");
const i0 = src.indexOf("const K10D_VID =");
const i1 = src.indexOf("const k10dLink = new K10DLink();");
assert(i0 > 0 && i1 > i0, "Could not locate K10DLink class in web/filmlab.js");
const snippet = src.slice(i0, i1) + "\nmodule.exports = { K10DLink };";

function loadClass(env) {
  const ctx = {
    window: env.window,
    navigator: env.navigator,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    ArrayBuffer,
    DataView,
    Promise,
    Error,
    setTimeout,
    clearTimeout,
    performance,
    Number,
    module: { exports: {} },
  };
  vm.runInNewContext(snippet, ctx);
  return ctx.module.exports.K10DLink;
}

// 1. Feature detection
{
  const K1 = loadClass({ window: { isSecureContext: false }, navigator: { serial: {} } });
  assert.equal(K1.detectSupport().ok, false);
  assert.match(K1.detectSupport().reason, /HTTPS/i);

  const K2 = loadClass({ window: { isSecureContext: true }, navigator: {} });
  assert.equal(K2.detectSupport().ok, false);
  assert.match(K2.detectSupport().reason, /WebSerial.*WebUSB/i);

  const K3 = loadClass({ window: { isSecureContext: true }, navigator: { userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/140", serial: {}, usb: {} } });
  assert.equal(K3.detectSupport().mode, "WebSerial");

  const K4 = loadClass({ window: { isSecureContext: true }, navigator: { userAgent: "Mozilla/5.0 (Linux; Android 15) Chrome/140", usb: {} } });
  assert.equal(K4.detectSupport().mode, "WebUSB");

  // Android Chrome exposes navigator.serial for Bluetooth RFCOMM only — must still pick WebUSB for wired K10D!
  const K5 = loadClass({ window: { isSecureContext: true }, navigator: { userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/140.0.0.0 Mobile Safari/537.36", serial: {}, usb: {} } });
  assert.equal(K5.detectSupport().mode, "WebUSB");
  assert.equal(K5.detectSupport().altMode, "WebSerial");
}

function makeSimCamera() {
  const enc = new TextEncoder();
  const rawPayload = new Uint8Array(262144);
  for (let i = 0; i < rawPayload.length; i++) rawPayload[i] = (i * 131 + (i >> 8) * 17) & 0xff;
  rawPayload.set(enc.encode("\r\nEND\r\n"), 1024);

  let rxBuf = Buffer.alloc(0);
  let putTarget = null;
  const txQueue = [];
  let txWaiter = null;
  const uploaded = {};

  function pushTx(buf) {
    const sizes = [7, 512, 4096, 13, 16384];
    let off = 0;
    let k = 0;
    while (off < buf.length) {
      const sz = sizes[k++ % sizes.length];
      txQueue.push(new Uint8Array(buf.subarray(off, Math.min(buf.length, off + sz))));
      off += sz;
    }
    if (txWaiter) {
      const r = txWaiter;
      txWaiter = null;
      r();
    }
  }

  function onHostWrite(u8) {
    rxBuf = Buffer.concat([rxBuf, Buffer.from(u8)]);
    while (rxBuf.length > 0) {
      if (putTarget) {
        const take = Math.min(putTarget.n - putTarget.buf.length, rxBuf.length);
        putTarget.buf = Buffer.concat([putTarget.buf, rxBuf.subarray(0, take)]);
        rxBuf = rxBuf.subarray(take);
        if (putTarget.buf.length === putTarget.n) {
          uploaded[putTarget.path] = new Uint8Array(putTarget.buf);
          pushTx(Buffer.from(`OK: wrote ${putTarget.n} B -> ${putTarget.path}\r\n`));
          putTarget = null;
        }
        continue;
      }
      const nl = rxBuf.indexOf(10);
      if (nl < 0) break;
      const line = rxBuf.subarray(0, nl).toString("utf8").replace(/\r$/, "");
      rxBuf = rxBuf.subarray(nl + 1);
      if (line === "!info") {
        pushTx(Buffer.from("PENTAX K10D PentH4X | body=DA465C14 | USB=CDC-ACM\r\n"));
      } else if (line === "!diag") {
        pushTx(Buffer.from("=== K10D DIAG ===\r\nTASKS: OK\r\n=== END DIAG ===\r\n"));
      } else if (line === "!ls C:\\DCIM\\100PENTX") {
        pushTx(Buffer.from("OK 3 C:\\DCIM\\100PENTX\r\n<DIR>   SUB\r\n 262144 IMGP8813.PEF\r\n 102400 IMGP8812.JPG\r\nEND\r\n"));
      } else if (line.startsWith("!pullrange ")) {
        const [, p, offS, lenS] = line.split(" ");
        const off = parseInt(offS, 10), len = parseInt(lenS, 10);
        const srcBuf = (p === "C:\\DCIM\\100PENTX\\IMGP8813.PEF") ? rawPayload : new Uint8Array(0);
        const avail = off < srcBuf.length ? srcBuf.length - off : 0;
        const take = Math.min(len, avail);
        pushTx(Buffer.concat([
          Buffer.from(`OK ${take}\r\n`),
          Buffer.from(srcBuf.subarray(off, off + take)),
          Buffer.from("\r\nEND\r\n"),
        ]));
      } else if (line === "!pull C:\\DCIM\\100PENTX\\IMGP8813.PEF") {
        pushTx(Buffer.concat([
          Buffer.from(`OK ${rawPayload.length}\r\n`),
          Buffer.from(rawPayload),
          Buffer.from("\r\nEND\r\n"),
        ]));
      } else if (line.startsWith("!put ")) {
        const [, p, nStr] = line.split(" ");
        const n = parseInt(nStr, 10);
        putTarget = { path: p, n, buf: Buffer.alloc(0) };
        pushTx(Buffer.from(`READY ${n}\r\n`));
      } else if (line === "!reload") {
        pushTx(Buffer.from("OK: UI reloaded\r\n"));
      } else if (line === "=cam.model()") {
        pushTx(Buffer.from("PENTAX K10D\r\n"));
      } else if (line.includes("lab_embed_raw_thumb")) {
        pushTx(Buffer.from("THM_EMBED 28416\r\n"));
      } else if (line.includes("lab_save_raw_thumb")) {
        pushTx(Buffer.from("THM_OK\r\n"));
      } else {
        pushTx(Buffer.from(`ERR: unknown ${line}\r\n`));
      }
    }
  }

  async function nextChunk() {
    while (!txQueue.length) await new Promise((r) => { txWaiter = r; });
    return txQueue.shift();
  }
  return { rawPayload, uploaded, onHostWrite, nextChunk };
}

async function runSuite(mode) {
  const sim = makeSimCamera();
  let env;
  if (mode === "WebSerial") {
    const port = {
      open: async () => {},
      close: async () => {},
      writable: { getWriter: () => ({ write: async (u8) => sim.onHostWrite(u8), releaseLock: () => {} }) },
      readable: {
        getReader: () => {
          let cancelled = false;
          return {
            read: async () => (cancelled ? { done: true } : { value: await sim.nextChunk(), done: false }),
            cancel: async () => { cancelled = true; },
            releaseLock: () => {},
          };
        },
      },
    };
    env = {
      window: { isSecureContext: true },
      navigator: { serial: { requestPort: async () => port, addEventListener: () => {}, removeEventListener: () => {} } },
    };
  } else {
    let closed = false;
    const dev = {
      opened: true,
      configuration: null,
      open: async () => {},
      selectConfiguration: async () => {},
      claimInterface: async (n) => { if (n === 0) throw new Error("IF0 busy"); },
      releaseInterface: async () => {},
      close: async () => { closed = true; },
      clearHalt: async () => {},
      transferOut: async (ep, u8) => { assert.equal(ep, 2); sim.onHostWrite(u8); return { status: "ok" }; },
      transferIn: async (ep) => {
        assert.equal(ep, 1);
        if (closed) return { status: "babble" };
        const chunk = await sim.nextChunk();
        return { status: "ok", data: new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength) };
      },
    };
    env = {
      window: { isSecureContext: true },
      navigator: { usb: { requestDevice: async () => dev, addEventListener: () => {}, removeEventListener: () => {} } },
    };
  }

  const K10DLink = loadClass(env);
  const link = new K10DLink();
  assert.equal(await link.connect(), mode);
  assert.match(await link.cmdSingle("!info"), /DA465C14/);

  const ls = await link.cmdLs("C:\\DCIM\\100PENTX");
  assert.equal(ls.length, 3);
  assert.equal(ls[0].name, "SUB");
  assert.equal(ls[0].isDir, true);
  assert.equal(ls[1].name, "IMGP8813.PEF");
  assert.equal(ls[1].size, 262144);

  let progCalls = 0;
  const pulled = await link.cmdPull("C:\\DCIM\\100PENTX\\IMGP8813.PEF", () => { progCalls++; });
  assert.equal(pulled.length, sim.rawPayload.length);
  assert(Buffer.from(pulled).equals(Buffer.from(sim.rawPayload)));
  assert(progCalls >= 3);

  const k10Data = new Uint8Array(20480);
  for (let i = 0; i < k10Data.length; i++) k10Data[i] = (i * 7 + 3) & 0xff;
  const putRes = await link.cmdPut("C:\\RECIPES\\VELVIA50.K10", k10Data, null, true);
  assert(putRes.done.startsWith("OK:"));
  assert.equal(putRes.reloadResp, "OK: UI reloaded");
  assert(Buffer.from(sim.uploaded["C:\\RECIPES\\VELVIA50.K10"]).equals(Buffer.from(k10Data)));

  assert.match(await link.cmdConsole("!diag"), /=== END DIAG ===/);
  assert.equal(await link.cmdConsole("=cam.model()"), "PENTAX K10D");
  const rng = await link.cmdPullRange("C:\\DCIM\\100PENTX\\IMGP8813.PEF", 1000, 4096);
  assert.equal(rng.length, 4096);
  assert(Buffer.from(rng).equals(Buffer.from(sim.rawPayload.subarray(1000, 5096))));
  const rngEof = await link.cmdPullRange("C:\\DCIM\\100PENTX\\IMGP8813.PEF", 999999, 64);
  assert.equal(rngEof.length, 0);
  assert.match(await link.cmdGenThumb("C:\\DCIM\\100PENTX\\IMGP8813.PEF", "C:\\PENTH4X\\THM\\IMGP8813.JPG"), /^THM_EMBED /);
  await link.disconnect();
}

await runSuite("WebSerial");
await runSuite("WebUSB");

// 3. Embedded TIFF preview/thumbnail locator (IFD1, Pentax AOC MakerNote 0x0003/0x0004, size preference, EOF IFD1)
{
  const fnMatch = src.match(/function findEmbeddedJpegInTiff[\s\S]*?^\s{4}\}/m);
  assert(fnMatch, "Could not locate findEmbeddedJpegInTiff in web/filmlab.js");
  const findEmbeddedJpegInTiff = new Function(fnMatch[0] + "; return findEmbeddedJpegInTiff;")();

  const wr16 = (dv, o, v) => dv.setUint16(o, v, false);
  const wr32 = (dv, o, v) => dv.setUint32(o, v, false);
  const wrEnt = (dv, o, tag, typ, cnt, val) => {
    wr16(dv, o, tag); wr16(dv, o + 2, typ); wr32(dv, o + 4, cnt);
    if (typ === 3 && cnt === 1) { wr16(dv, o + 8, val); wr16(dv, o + 10, 0); }
    else wr32(dv, o + 8, val);
  };

  // (a) K10D 1824x1216 688 KB IFD1 preview (exceeds old 512 KB cap, must be found!)
  {
    const buf = new Uint8Array(2048);
    const dv = new DataView(buf.buffer);
    wr16(dv, 0, 0x4d4d); wr16(dv, 2, 42); wr32(dv, 4, 8);
    wr16(dv, 8, 1); wrEnt(dv, 10, 0x0103, 3, 1, 1); wr32(dv, 22, 100);
    wr16(dv, 100, 3);
    wrEnt(dv, 102, 0x0103, 3, 1, 6);
    wrEnt(dv, 114, 0x0201, 4, 1, 1024);
    wrEnt(dv, 126, 0x0202, 4, 1, 688357);
    wr32(dv, 138, 0);
    const r = findEmbeddedJpegInTiff(buf, 0);
    assert.deepEqual(r, { off: 1024, len: 688357 });
  }

  // (b) Multi-preview TIFF: tiny 6 KB thumb + 28 KB 640x480 + 700 KB large -> picks 28 KB crisp thumb
  {
    const buf = new Uint8Array(2048);
    const dv = new DataView(buf.buffer);
    wr16(dv, 0, 0x4d4d); wr16(dv, 2, 42); wr32(dv, 4, 8);
    wr16(dv, 8, 2); wrEnt(dv, 10, 0x0201, 4, 1, 2000); wrEnt(dv, 22, 0x0202, 4, 1, 6000); wr32(dv, 34, 100);
    wr16(dv, 100, 2); wrEnt(dv, 102, 0x0201, 4, 1, 10000); wrEnt(dv, 114, 0x0202, 4, 1, 700000); wr32(dv, 126, 200);
    wr16(dv, 200, 2); wrEnt(dv, 202, 0x0201, 4, 1, 800000); wrEnt(dv, 214, 0x0202, 4, 1, 28416); wr32(dv, 226, 0);
    assert.deepEqual(findEmbeddedJpegInTiff(buf, 0), { off: 800000, len: 28416 });
  }

  // (c) Multi-preview TIFF with only large previews (1.8 MB + 688 KB) -> picks smaller 688 KB
  {
    const buf = new Uint8Array(2048);
    const dv = new DataView(buf.buffer);
    wr16(dv, 0, 0x4d4d); wr16(dv, 2, 42); wr32(dv, 4, 8);
    wr16(dv, 8, 2); wrEnt(dv, 10, 0x0201, 4, 1, 2000); wrEnt(dv, 22, 0x0202, 4, 1, 1800000); wr32(dv, 34, 100);
    wr16(dv, 100, 2); wrEnt(dv, 102, 0x0201, 4, 1, 2000000); wrEnt(dv, 114, 0x0202, 4, 1, 688357); wr32(dv, 126, 0);
    assert.deepEqual(findEmbeddedJpegInTiff(buf, 0), { off: 2000000, len: 688357 });
  }

  // (d) Stock Pentax AOC\0MM MakerNote: 0x0002=PreviewImageSize(WxH), 0x0003=Length, 0x0004=Start
  {
    const buf = new Uint8Array(2048);
    const dv = new DataView(buf.buffer);
    wr16(dv, 0, 0x4d4d); wr16(dv, 2, 42); wr32(dv, 4, 8);
    wr16(dv, 8, 1); wrEnt(dv, 10, 0x8769, 4, 1, 100); wr32(dv, 22, 0);
    // ExifIFD @ 100 with MakerNote (0x927C) @ 200
    wr16(dv, 100, 1); wrEnt(dv, 102, 0x927c, 7, 128, 200); wr32(dv, 114, 0);
    // AOC\0MM @ 200, IFD @ 206
    buf.set([0x41, 0x4f, 0x43, 0x00, 0x4d, 0x4d], 200);
    wr16(dv, 206, 3);
    wrEnt(dv, 208, 0x0002, 3, 2, (640 << 16) | 480); // PreviewImageSize = 640x480
    wrEnt(dv, 220, 0x0003, 4, 1, 32768);             // PreviewImageLength = 32768
    wrEnt(dv, 232, 0x0004, 4, 1, 4096);              // PreviewImageStart = 4096
    assert.deepEqual(findEmbeddedJpegInTiff(buf, 0), { off: 4096, len: 32768 });
  }

  // (e) EOF IFD1 beyond header window -> returns { needIfdAt, le }
  {
    const buf = new Uint8Array(256);
    const dv = new DataView(buf.buffer);
    wr16(dv, 0, 0x4d4d); wr16(dv, 2, 42); wr32(dv, 4, 8);
    wr16(dv, 8, 1); wrEnt(dv, 10, 0x0103, 3, 1, 1); wr32(dv, 22, 15493632);
    assert.deepEqual(findEmbeddedJpegInTiff(buf, 0), { needIfdAt: 15493632, le: false });
  }
}

console.log("PASS: K10D USB Camera Link (WebSerial + WebUSB + embedded TIFF thumbnail parser)");
