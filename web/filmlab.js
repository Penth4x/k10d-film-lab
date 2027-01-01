/* K10D Film Lab — Darktable Multi-Instance Darkroom Controller for prime_isp.wasm
 * Drives atomic Milbeaut M-4 PRIME hardware stages (B2Y, Filmic 0xC000+B000,
 * 0x400A 8x8 DCT, Dual-RESCON 4:4:4 KAN) + K10D firmware software FX kernels.
 */
(() => {
  "use strict";

  const K10_HDR_OB_PEDESTAL     = 1 << 0;
  const K10_HDR_GMACTL_SHARED   = 1 << 1;
  const K10_HDR_HN_B000         = 1 << 2;
  const K10_HDR_MCAS_EN         = 1 << 3;
  const K10_OP_YNR              = 1;
  const K10_OP_EE               = 2;
  const K10_OP_DCT400A          = 4;
  const K10_OP_RESCON_CHROMA    = 5;
  const K10_OP_GRAIN            = 8;
  const K10_OP_VIGNETTE         = 9;
  const K10_OP_MONO_LOCK        = 10;
  const K10_OP_QUARTZ_DATE      = 11;
  const K10_OP_RESCON_UP444     = 12;
  const K10_OP_RESCON_444_MAT   = 13;
  const K10_OP_RESCON_DN422     = 14;
  const K10_OP_RESCON_BOOST_444 = 15;
  const K10_OP_DEHAZE           = 16;
  const K10_OP_DESQUEEZE        = 17;

  let wasm = null;
  let db = null;
  let activePreset = null;
  let lastCompiledK10 = null; // Exact K10F v3 binary that WASM just executed!
  let lastK10Trace = [];
  let lastK10OpCount = 0;
  let currentCat = "ALL";
  let currentModGroup = "all";
  let splitWipe = true;
  let wipeFrac = 0.50;
  let draggingWipe = false;
  let histHoverZone = null;
  let filmicHoverZone = null;
  let filmicPower = true;

  let imgW = 968, imgH = 648, imgXPar = 0, imgYPar = 0;
  let imgName = "IMGP1072.DNG (Daylily)";
  let fullRawState = null;
  let zoom11 = false;
  let hiResActive = false;
  let hiResTimer = null;
  let baseWbR = 380, baseWbB = 424;
  let baseRgbaCache = null;
  const baseCacheMap = new Map();
  let activeRgbaCache = null;

  let nextUid = 1;
  let pipeInstances = [];

  const $ = (id) => document.getElementById(id);

  function buildSrgb4096() {
    const out = new Uint8Array(4096);
    for (let i = 0; i < 4096; i++) {
      const x = i / 4095.0;
      const y = x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(x, 1.0 / 2.4) - 0.055;
      out[i] = Math.max(0, Math.min(255, Math.round(y * 255)));
    }
    return out;
  }
  const SRGB_4096 = buildSrgb4096();

  function expandPerceptual129To4096(k129, gamma = 2.2) {
    const out = new Uint8Array(4096);
    const invG = 1.0 / gamma;
    const nMax = k129.length - 1;
    for (let i = 0; i < 4096; i++) {
      const pos = Math.pow(i / 4095.0, invG) * nMax;
      const i0 = Math.min(nMax - 1, Math.floor(pos));
      const f = pos - i0;
      out[i] = Math.max(0, Math.min(255, Math.round(k129[i0] * (1 - f) + k129[i0 + 1] * f)));
    }
    return out;
  }

  function expand33To256(k33) {
    const out = new Uint8Array(256);
    const nMax = k33.length - 1;
    for (let i = 0; i < 256; i++) {
      const pos = (i / 255.0) * nMax;
      const i0 = Math.min(nMax - 1, Math.floor(pos));
      const f = pos - i0;
      out[i] = Math.max(0, Math.min(255, Math.round(k33[i0] * (1 - f) + k33[i0 + 1] * f)));
    }
    return out;
  }

  function findPresetById(id) {
    return db.presets.find((p) => p.id === id) || db.presets[0];
  }

  /* ---- Multi-Instance Module Definitions (100% Real K10D Hardware + Firmware Kernels) ---- */
  const MOD_META = {
    haze:  { name: "haze removal",          tag: "DEHAZE", group: "base" },
    sharp: { name: "sharpen & denoise",     tag: "B2Y",    group: "base" },
    cbrgb: { name: "color balance rgb",     tag: "B2Y+RESCON", group: "tone" },
    film:  { name: "film emulation",        tag: "KAN HW", group: "tone" },
    paper: { name: "tone & darkroom paper", tag: "RESCON", group: "tone" },
    dct:   { name: "spectral grain (0x400a)", tag: "DCT",  group: "fx"   },
    grain: { name: "film grain",            tag: "FW SW",  group: "fx"   },
    lens:  { name: "vignette, desq & date", tag: "FW SW",  group: "fx"   },
  };

  function defaultParams(type) {
    if (type === "haze")  return { strength: 0, distance: 60 };
    if (type === "sharp") return { ee: 0, ynr: 0 };
    if (type === "cbrgb") return { vib: 0, chr: 0, sat: 0, bril: 0, shad: 0, mid: 0, high: 0, tint: 0 };
    if (type === "film")  return { presetId: "k10d_natural", engine: "hw", monoLock: false, bwFilter: 0 };
    if (type === "paper") return { paper: "none", resconC: 0 };
    if (type === "dct")   return { dctY: true, hp5: true, tauY: 16, passes: 4, dctC: false, tauC: 24 };
    if (type === "grain") return { amt: 0 };
    if (type === "lens")  return { vig: 0, desq: 0, quartz: false, date: "261225" };
    return {};
  }

  function createInstance(type, overrides = {}) {
    return {
      uid: nextUid++,
      type,
      on: overrides.on ?? false,
      collapsed: overrides.collapsed ?? true,
      p: { ...defaultParams(type), ...(overrides.p || {}) },
    };
  }

  function initDefaultStack() {
    pipeInstances = [
      createInstance("haze",  { on: false, collapsed: true }),
      createInstance("sharp", { on: false, collapsed: true }),
      createInstance("cbrgb", { on: false, collapsed: false }),
      createInstance("film",  { on: false, collapsed: true, p: { presetId: "k10d_natural", engine: "hw", monoLock: false, bwFilter: 0 } }),
      createInstance("paper", { on: false, collapsed: true }),
      createInstance("dct",   { on: false, collapsed: true }),
      createInstance("grain", { on: false, collapsed: true }),
      createInstance("lens",  { on: false, collapsed: true }),
    ];
  }

  function getPrimaryFilmInst() {
    return pipeInstances.find((x) => x.type === "film") || null;
  }

  /* ---- Darktable Filmic RGB Math (hardness = log(0.1845)/log(tGrey)) ---- */
  function evalFilmicLogSpline(t, tGrey, t1, t2, y1, y2, m) {
    if (t <= 0) return 0;
    if (t >= 1) return 1;
    if (t < t1) {
      const u = t / Math.max(t1, 1e-4);
      const p = Math.max(0.35, Math.min(4.0, (m * t1) / Math.max(y1, 1e-4)));
      return y1 * Math.pow(u, p);
    }
    if (t > t2) {
      const v = (1 - t) / Math.max(1 - t2, 1e-4);
      const q = Math.max(0.35, Math.min(4.0, (m * (1 - t2)) / Math.max(1 - y2, 1e-4)));
      return 1 - (1 - y2) * Math.pow(v, q);
    }
    return tGrey + m * (t - tGrey);
  }

  function evalFilmicSrgb(t, fp) {
    const sLog = evalFilmicLogSpline(t, fp.tGrey, fp.t1, fp.t2, fp.y1, fp.y2, fp.m);
    const yLin = Math.pow(Math.max(0, Math.min(1, sLog)), fp.hardness);
    return yLin <= 0.0031308 ? 12.92 * yLin : 1.055 * Math.pow(yLin, 1.0 / 2.4) - 0.055;
  }

  function computeFilmicParams() {
    const whiteEv  = parseInt($("slFilmicWhite").value, 10) / 10.0;
    const blackEv  = parseInt($("slFilmicBlack").value, 10) / 10.0;
    const contrast = parseInt($("slFilmicContrast").value, 10) / 100.0;
    const lat      = parseInt($("slFilmicLat").value, 10) / 100.0;
    const bal      = parseInt($("slFilmicBal").value, 10) / 100.0;
    const desat    = parseInt($("slFilmicDesat").value, 10) / 100.0;
    const dr       = Math.max(3.0, whiteEv - blackEv);
    const grey     = 0.1845;
    const tGrey    = Math.max(0.15, Math.min(0.88, -blackEv / dr));
    const hardness = Math.log(grey) / Math.log(tGrey);
    const halfLat  = lat * 0.5 * Math.min(tGrey, 1 - tGrey);
    const shift    = bal * 0.40 * (1 - lat);
    const t1       = Math.max(0.05, Math.min(tGrey - 0.03, tGrey - halfLat + shift));
    const t2       = Math.min(0.95, Math.max(tGrey + 0.03, tGrey + halfLat + shift));
    // DR-invariant display-linear slope at middle grey: contrast=1.0 is exact 1:1 regardless of DR!
    let m = contrast * (dr * Math.LN2 * tGrey) / hardness;
    const mMaxLo = (tGrey - 0.04) / Math.max(tGrey - t1, 0.02);
    const mMaxHi = (0.96 - tGrey) / Math.max(t2 - tGrey, 0.02);
    m = Math.max(0.20, Math.min(m, mMaxLo, mMaxHi));
    const y1 = tGrey - m * (tGrey - t1);
    const y2 = tGrey + m * (t2 - tGrey);
    const hnStart = Math.min(0.94, Math.max(t2, tGrey + 0.50 * (1.0 - tGrey)));
    return { whiteEv, blackEv, dr, grey, tGrey, hardness, t1, t2, y1, y2, m, desat, hnStart };
  }

  function buildFilmicTables() {
    const fp = computeFilmicParams();
    const lut = new Uint8Array(4096);
    const hn  = new Uint8Array(4096);
    const log2 = Math.log2;
    /* Strictly monotonic C1-smooth Reinhard 0x4010B000 scalar RGB highlight shoulder
     * matching on-camera k10d_lab_build_b000_lut (128 = 1.0x unity, <= 128 = rolloff):
     *   desat 0% -> exact unity (128); 53% -> knee=2600 (-0.65 EV); 100% -> knee=1585 (-1.37 EV). */
    const knee = fp.desat > 0.001 ? Math.max(1536, Math.round(3760 - fp.desat * 2175)) : 4096;
    const H = Math.max(1, 4095 - knee);
    const hnStart = fp.desat > 0.001
      ? Math.max(0.0, Math.min(1.0, (log2((knee / 4095.0) / fp.grey) - fp.blackEv) / fp.dr))
      : 1.0;
    for (let i = 0; i < 4096; i++) {
      if (i === 0) { lut[0] = 0; hn[0] = 128; continue; }
      const x = i / 4095.0;
      const ev = log2(x / fp.grey);
      const t = Math.max(0, Math.min(1, (ev - fp.blackEv) / fp.dr));
      const y = evalFilmicSrgb(t, fp);
      lut[i] = Math.max(0, Math.min(255, Math.round(y * 255)));
      if (fp.desat > 0.001 && i > knee) {
        const d = i - knee;
        const yOut = knee + (H * d) / (d + H);
        hn[i] = Math.max(1, Math.min(128, Math.round(128.0 * yOut / i)));
      } else {
        hn[i] = 128;
      }
    }
    return { lut, hn, fp, hnStart, knee };
  }

  function drawFilmicGraph(fp, hnStart) {
    const cv = $("filmicCanvas");
    if (!cv) return;
    const ctx = cv.getContext("2d");
    const W = cv.width, H = cv.height;
    const pad = 6;
    const iw = W - pad * 2, ih = H - pad * 2;
    ctx.fillStyle = "#151515";
    ctx.fillRect(0, 0, W, H);

    ctx.strokeStyle = "#242424";
    ctx.lineWidth = 1;
    for (let k = 1; k < 4; k++) {
      const gx = pad + (k / 4) * iw, gy = pad + (k / 4) * ih;
      ctx.beginPath(); ctx.moveTo(gx, pad); ctx.lineTo(gx, pad + ih); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(pad, gy); ctx.lineTo(pad + iw, gy); ctx.stroke();
    }

    if (wasm && wasm.prime_get_ev_hist_buf) {
      const evHist = new Uint32Array(wasm.memory.buffer, wasm.prime_get_ev_hist_buf(), 4 * 256);
      let clipLo = 0, clipHi = 0, totalPix = 0;
      for (let b = 0; b < 256; b++) {
        const ev = -12.0 + (b / 255.0) * 16.0;
        const yCnt = evHist[b];
        totalPix += yCnt;
        if (ev < fp.blackEv) clipLo += yCnt;
        else if (ev > fp.whiteEv) clipHi += yCnt;
      }
      const binSm = [new Float32Array(256), new Float32Array(256), new Float32Array(256), new Float32Array(256)];
      const tmp = new Float32Array(256);
      for (let ch = 0; ch < 4; ch++) {
        const dst = binSm[ch];
        for (let b = 0; b < 256; b++) dst[b] = evHist[ch * 256 + b];
        for (let pass = 0; pass < 2; pass++) {
          for (let b = 0; b < 256; b++) {
            tmp[b] = (dst[Math.max(0, b - 2)] + 4 * dst[Math.max(0, b - 1)] + 6 * dst[b] +
                      4 * dst[Math.min(255, b + 1)] + dst[Math.min(255, b + 2)]) * (1 / 16);
          }
          dst.set(tmp);
        }
      }
      const pxCurve = [new Float32Array(iw + 1), new Float32Array(iw + 1), new Float32Array(iw + 1), new Float32Array(iw + 1)];
      let maxH = 1;
      for (let ch = 0; ch < 4; ch++) {
        const src = binSm[ch], out = pxCurve[ch];
        for (let x = 0; x <= iw; x++) {
          const ev = fp.blackEv + (x / iw) * fp.dr;
          const bf = ((ev + 12.0) / 16.0) * 255.0;
          if (bf <= 0 || bf >= 255) { out[x] = 0; continue; }
          const i0 = Math.floor(bf), f = bf - i0;
          const v = src[i0] * (1 - f) + src[Math.min(255, i0 + 1)] * f;
          out[x] = v;
          if (ev < 2.32 && v > maxH) maxH = v;
        }
      }
      maxH *= 1.06;
      const hCols = ["rgba(215,215,215,0.22)", "rgba(225,80,80,0.34)", "rgba(78,190,118,0.30)", "rgba(82,148,230,0.34)"];
      const hStrokes = ["rgba(220,220,220,0.45)", "rgba(235,98,98,0.70)", "rgba(96,205,136,0.64)", "rgba(108,168,242,0.70)"];
      for (let ch = 0; ch < 4; ch++) {
        const out = pxCurve[ch];
        ctx.beginPath();
        ctx.moveTo(pad, pad + ih);
        for (let x = 0; x <= iw; x++) {
          const r = out[x] / maxH;
          const hNorm = r <= 1.0 ? Math.pow(r, 0.82) : (1.0 - 0.04 / (1.0 + (r - 1.0) * 2.0));
          ctx.lineTo(pad + x, pad + ih - hNorm * (ih * 0.92));
        }
        ctx.lineTo(pad + iw, pad + ih);
        ctx.closePath();
        ctx.fillStyle = hCols[ch]; ctx.fill();
        ctx.strokeStyle = hStrokes[ch]; ctx.lineWidth = 1.0; ctx.stroke();
      }
      if (totalPix > 0) {
        const loPct = (clipLo / totalPix) * 100, hiPct = (clipHi / totalPix) * 100;
        if (loPct > 0.2) { ctx.fillStyle = "rgba(96,165,250,0.88)"; ctx.fillRect(pad, pad + ih - Math.min(ih, loPct * 4), 2, Math.min(ih, loPct * 4)); }
        if (hiPct > 0.2) { ctx.fillStyle = "rgba(248,113,113,0.92)"; ctx.fillRect(pad + iw - 2, pad + ih - Math.min(ih, hiPct * 4), 2, Math.min(ih, hiPct * 4)); }
      }
    }

    if (filmicHoverZone) {
      ctx.fillStyle = "rgba(255,255,255,0.06)";
      if (filmicHoverZone === "black") ctx.fillRect(pad, pad, iw * 0.33, ih);
      else if (filmicHoverZone === "mid") ctx.fillRect(pad + iw * 0.33, pad, iw * 0.34, ih);
      else if (filmicHoverZone === "white") ctx.fillRect(pad + iw * 0.67, pad, iw * 0.33, ih);
    }

    const lx1 = pad + fp.t1 * iw, lx2 = pad + fp.t2 * iw;
    ctx.fillStyle = filmicPower ? "rgba(212,148,58,0.14)" : "rgba(120,120,120,0.08)";
    ctx.fillRect(lx1, pad, lx2 - lx1, ih);

    ctx.strokeStyle = "#363636";
    ctx.setLineDash([3, 3]);
    ctx.beginPath(); ctx.moveTo(pad, pad + ih); ctx.lineTo(pad + iw, pad); ctx.stroke();

    if (filmicPower && fp.desat > 0.01) {
      const knee = Math.max(1536, Math.round(3760 - fp.desat * 2175));
      const H = Math.max(1, 4095 - knee);
      ctx.strokeStyle = "rgba(103,176,214,0.85)";
      ctx.lineWidth = 1.25;
      ctx.setLineDash([2, 2]);
      ctx.beginPath();
      for (let px = 0; px <= iw; px += 2) {
        const t = px / iw;
        const ev = fp.blackEv + t * fp.dr;
        const yLin = fp.grey * Math.pow(2, ev) * 4095.0;
        let keep = 1.0;
        if (yLin > knee) {
          const d = yLin - knee;
          const yOut = knee + (H * d) / (d + H);
          keep = Math.max(0.05, Math.min(1.0, yOut / yLin));
        }
        const y = pad + (1 - keep) * ih;
        if (px === 0) ctx.moveTo(pad + px, y); else ctx.lineTo(pad + px, y);
      }
      ctx.stroke();
    }
    ctx.setLineDash([]);

    ctx.strokeStyle = filmicPower ? "#e6e6e6" : "#666666";
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    for (let px = 0; px <= iw; px++) {
      const t = px / iw;
      const cy = pad + (1 - evalFilmicSrgb(t, fp)) * ih;
      if (px === 0) ctx.moveTo(pad + px, cy); else ctx.lineTo(pad + px, cy);
    }
    ctx.stroke();

    for (const [tx, ty, col, rad] of [
      [fp.t1, evalFilmicSrgb(fp.t1, fp), "#b87c28", 2.5],
      [fp.t2, evalFilmicSrgb(fp.t2, fp), "#b87c28", 2.5],
      [fp.tGrey, evalFilmicSrgb(fp.tGrey, fp), "#f0c47a", 3.5],
    ]) {
      ctx.fillStyle = col;
      ctx.beginPath(); ctx.arc(pad + tx * iw, pad + (1 - ty) * ih, rad, 0, Math.PI * 2); ctx.fill();
    }
    $("filmicDrLbl").textContent = `DR ${fp.dr.toFixed(1)} EV`;
  }

  /* ---- Composable Color Balance RGB (supports N stacked instances!) ---- */
  function mat3Mul(A, B) {
    const out = new Array(9).fill(0);
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        out[r * 3 + c] = A[r * 3] * B[c] + A[r * 3 + 1] * B[3 + c] + A[r * 3 + 2] * B[6 + c];
      }
    }
    return out;
  }

  function satMat3(sat) {
    const lr = 0.2126, lg = 0.7152, lb = 0.0722;
    return [
      lr * (1 - sat) + sat, lg * (1 - sat),       lb * (1 - sat),
      lr * (1 - sat),       lg * (1 - sat) + sat, lb * (1 - sat),
      lr * (1 - sat),       lg * (1 - sat),       lb * (1 - sat) + sat,
    ];
  }

  /* Pack a 1056-byte RESCON 4:4:4 block: 4x256B channel LUTs + 16x int16 BE Q8 matrix. */
  function makeRescon4Block(l0, l1, l2, l3, mat16) {
    const out = new Uint8Array(1056);
    out.set(l0, 0);
    out.set(l1, 256);
    out.set(l2, 512);
    out.set(l3, 768);
    const dv = new DataView(out.buffer);
    for (let k = 0; k < 16; k++) dv.setInt16(1024 + k * 2, mat16[k], false);
    return out;
  }

  /* Build a real 1056-byte RESCON 4:4:4 pass for 4-way R/G/B Color Balance + Brilliance. */
  function buildColorBalanceResconPayload(cbInsts) {
    let any = false;
    for (const inst of cbInsts) {
      if (inst.p.shad || inst.p.mid || inst.p.high || inst.p.tint || inst.p.bril) { any = true; break; }
    }
    if (!any) return null;
    const luts = [new Uint8Array(256), new Uint8Array(256), new Uint8Array(256), new Uint8Array(256)];
    for (let i = 0; i < 256; i++) { luts[0][i] = i; luts[1][i] = i; luts[2][i] = i; luts[3][i] = 255; }
    for (let ch = 0; ch < 3; ch++) {
      const wSign = ch === 0 ? 1.0 : (ch === 2 ? -1.0 : 0.0);
      const tSign = ch === 1 ? 1.0 : -0.5;
      for (const inst of cbInsts) {
        const sh = (inst.p.shad || 0) / 100.0;
        const md = (inst.p.mid  || 0) / 100.0;
        const hi = (inst.p.high || 0) / 100.0;
        const gm = (inst.p.tint || 0) / 100.0;
        const bril = (inst.p.bril || 0) / 100.0;
        if (!sh && !md && !hi && !gm && !bril) continue;
        const next = new Uint8Array(256);
        for (let i = 0; i < 256; i++) {
          const u = luts[ch][i] / 255.0;
          const wS = (1 - u) * (1 - u) * Math.min(1, u * 6.0);
          const wM = 4 * u * (1 - u);
          const wH = u * u * Math.min(1, (1 - u) * 5.0);
          const dTint = (sh * wS + md * wM + hi * wH) * wSign * 0.42 + (gm * wM) * tSign * 0.35;
          const dBril = bril * 0.48 * u * (1 - u) * (1.25 - 0.35 * u);
          next[i] = Math.max(0, Math.min(255, Math.round((u + dTint + dBril) * 255)));
        }
        luts[ch] = next;
      }
    }
    const idMat = [256, 0, 0, 0, 0, 256, 0, 0, 0, 0, 256, 0, 0, 0, 0, 256];
    return makeRescon4Block(luts[0], luts[1], luts[2], luts[3], idMat);
  }

  /* ---- K10F v3 Single-Source-of-Truth Compiler (Exact bytes executed by WASM & K10D!) ---- */
  function buildDct400aPayload(p) {
    const out = new Uint8Array(580);
    const dv = new DataView(out.buffer);
    /* Silicon-verified 0x400A0000 (k10d_dctprobe_s47.bin): LUT_A (+0x100) is the 10-bit Q8
     * per-frequency gain (256=1.0x), while non-zero LUT_C (+0x200) adds a DC-like bias to F>=0.
     * Keep LUT_C=0 for clean zero-artifact spectral shaping and sculpt AC frequencies via LUT_A! */
    const writeBank = (baseOff, tau, radialHp5) => {
      const strength = Math.max(0, Math.min(1, tau / 64.0));
      for (let v = 0; v < 8; v++) {
        for (let u = 0; u < 8; u++) {
          const i = v * 8 + u;
          let gain = 256;
          if (u !== 0 || v !== 0) {
            const r = Math.hypot(u, v) / 9.9;
            let atten = 1.0 - strength * (0.25 + 0.70 * r);
            if (radialHp5) {
              const rad = Math.hypot(u, v);
              atten = rad <= 2.6 ? Math.min(1.0, atten * 1.08) : (rad <= 5.4 ? atten * 0.65 : atten * 0.85);
            }
            gain = Math.max(24, Math.min(256, Math.round(256 * atten)));
          }
          dv.setUint16(baseOff + i * 2, gain, false);
          dv.setUint16(baseOff + 162 + i * 2, 0, false);
        }
      }
      for (let k = 0; k < 17; k++) {
        dv.setUint16(baseOff + 128 + k * 2, 256, false);
      }
    };
    writeBank(0, p.tauY, p.hp5);
    writeBank(290, p.tauC, false);
    return out;
  }

  function buildResconPaperPayload(mode) {
    if (mode === "none") return null;
    const out = new Uint8Array(1056);
    const dv = new DataView(out.buffer);
    for (let ch = 0; ch < 3; ch++) for (let i = 0; i < 256; i++) out[ch * 256 + i] = i;
    for (let i = 0; i < 256; i++) out[768 + i] = 255;
    if (mode === "hp5" || mode === "selenium" || mode === "warm_fiber") {
      for (let i = 0; i < 256; i++) {
        const u = i / 255.0;
        const s = Math.max(0, Math.min(1, (u - 0.025) / 0.96));
        out[i] = Math.max(0, Math.min(255, Math.round((s * s * (3 - 2 * s) * 0.42 + s * 0.58) * 255)));
      }
    }
    if (mode === "selenium") {
      for (let i = 0; i < 256; i++) { out[256 + i] = Math.min(255, i + 4); out[512 + i] = Math.min(255, i + 3); }
    } else if (mode === "warm_fiber") {
      for (let i = 0; i < 256; i++) { out[256 + i] = Math.max(0, i - 7); out[512 + i] = Math.min(255, i + 6); }
    } else if (mode === "cyanotype") {
      for (let i = 0; i < 256; i++) { out[i] = Math.round(Math.pow(i / 255.0, 1.12) * 245); out[256 + i] = 152; out[512 + i] = 104; }
    }
    const idMat = [256, 0, 0, 0, 0, 256, 0, 0, 0, 0, 256, 0, 0, 0, 0, 256];
    for (let k = 0; k < 16; k++) dv.setInt16(1024 + k * 2, idMat[k], false);
    return out;
  }

  /* Fixed exact BT.601 4-channel RESCON 4:4:4 bridge payloads (1056 B each):
   *  - YC2RGB: (Y, Cb, Cr, 255) -> (R, G, B, 255)
   *  - RGB2YC: (R, G, B, any)   -> (Y, Cb, Cr, 255) using LUT3[0..255]=255 for exact +128 bias! */
  function buildRescon4chFixedBridge(mode) {
    const out = new Uint8Array(1056);
    const dv = new DataView(out.buffer);
    for (let c = 0; c < 3; c++) for (let i = 0; i < 256; i++) out[c * 256 + i] = i;
    for (let i = 0; i < 256; i++) out[768 + i] = 255; // ch3 always emits 255 for exact hardware bias!
    const m = mode === "yc2rgb"
      ? [
          256,    0,  359, -180,
          256,  -88, -183,  136,
          256,  454,    0, -228,
            0,    0,    0,  256,
        ]
      : [
           77,  150,   29,    0,
          -43,  -85,  128,  129,
          128, -107,  -21,  129,
            0,    0,    0,  256,
        ];
    for (let k = 0; k < 16; k++) dv.setInt16(1024 + k * 2, m[k], false);
    return out;
  }
  const RESCON4_YC2RGB = buildRescon4chFixedBridge("yc2rgb");
  const RESCON4_RGB2YC = buildRescon4chFixedBridge("rgb2yc");

  function clampResconRow18Bit(row, lut256) {
    /* Real Milbeaut M-4 RESCON has an 18-bit signed accumulator (s=(acc>>8) wraps signed 10-bit
     * [-512..+511] before clamping to [0..255]). Losslessly scale any row whose worst-case corner
     * exceeds +/-500 and stretch its 256-entry LUT domain so exported .K10s can never solarize. */
    const SAFE_LIM = 500;
    let hi = 128, lo = 128;
    for (let j = 0; j < 4; j++) {
      if (row[j] > 0) hi += row[j] * 255;
      else lo += row[j] * 255;
    }
    const peak = Math.max(Math.abs(lo >> 8), Math.abs(hi >> 8));
    if (peak <= SAFE_LIM) return { row, lut256 };
    let alpha = SAFE_LIM / peak;
    let nrow = row.map((v) => Math.round(v * alpha));
    while (true) {
      let h2 = 128, l2 = 128;
      for (let j = 0; j < 4; j++) {
        if (nrow[j] > 0) h2 += nrow[j] * 255;
        else l2 += nrow[j] * 255;
      }
      if (Math.max(Math.abs(l2 >> 8), Math.abs(h2 >> 8)) <= SAFE_LIM) break;
      alpha *= 0.99;
      nrow = row.map((v) => Math.round(v * alpha));
    }
    const nlut = new Uint8Array(256);
    for (let i = 0; i < 256; i++) {
      const src = Math.min(255, Math.max(0, Math.round(i / alpha)));
      nlut[i] = lut256[src];
    }
    return { row: nrow, lut256: nlut };
  }

  function buildRescon4chKanPayloads(pr) {
    if (!pr || !pr.kan4_luts_33 || !pr.kan4_mats_q8) return null;
    const passes = [];
    for (let p = 0; p < pr.kan4_luts_33.length; p++) {
      const out = new Uint8Array(1056);
      const dv = new DataView(out.buffer);
      const m = pr.kan4_mats_q8[p];
      for (let c = 0; c < 4; c++) {
        const l256 = expand33To256(pr.kan4_luts_33[p][c]);
        const safe = clampResconRow18Bit([m[c * 4], m[c * 4 + 1], m[c * 4 + 2], m[c * 4 + 3]], l256);
        out.set(safe.lut256, c * 256);
        for (let j = 0; j < 4; j++) dv.setInt16(1024 + (c * 4 + j) * 2, safe.row[j], false);
      }
      passes.push(out);
    }
    return passes;
  }

  function buildResconPresetPayload(pr, standalone = false) {
    const lut33 = standalone ? (pr && pr.srgb_rescon_lut_33) : (pr && pr.rescon_lut_33);
    const matQ8 = standalone ? (pr && pr.srgb_rescon_mat_q8) : (pr && pr.rescon_mat_q8);
    if (!lut33 || !matQ8) return null;
    const out = new Uint8Array(800);
    const dv = new DataView(out.buffer);
    for (let c = 0; c < 3; c++) out.set(expand33To256(lut33[c]), c * 256);
    for (let k = 0; k < 16; k++) dv.setInt16(768 + k * 2, matQ8[k], false);
    return out;
  }

  function drawDctMini(cv, active, tauY, radialHp5) {
    if (!cv) return;
    const ctx = cv.getContext("2d");
    const img = ctx.createImageData(8, 8);
    for (let v = 0; v < 8; v++) {
      for (let u = 0; u < 8; u++) {
        let m = 0;
        if (u > 0 || v > 0) {
          const r = Math.hypot(u, v);
          m = radialHp5 ? (r <= 2.6 ? 1.0 : (r <= 5.4 ? 0.36 : 0.82)) : 0.85;
        }
        const idx = (v * 8 + u) * 4;
        if (!active) {
          img.data[idx] = 36; img.data[idx + 1] = 36; img.data[idx + 2] = 36; img.data[idx + 3] = 255;
        } else if (u === 0 && v === 0) {
          img.data[idx] = 110; img.data[idx + 1] = 155; img.data[idx + 2] = 195; img.data[idx + 3] = 255;
        } else {
          const t = Math.min(1, (tauY * m) / 36.0);
          img.data[idx] = Math.round(45 + 195 * t);
          img.data[idx + 1] = Math.round(135 * (1 - Math.abs(t - 0.45)));
          img.data[idx + 2] = Math.round(150 * (1 - t));
          img.data[idx + 3] = 255;
        }
      }
    }
    ctx.putImageData(img, 0, 0);
  }

  /* Compile active Darktable stack into the EXACT big-endian K10F v3 binary that BOTH
   * prime_isp.wasm and K10D camera firmware execute. Zero side-channels, zero preview drift! */
  function compileK10Recipe(isBaseline = false) {
    const gamma = db.lut_gamma || 2.2;
    const wbR = parseInt($("slWbR").value, 10);
    const wbB = parseInt($("slWbB").value, 10);
    const exposureQ8 = Math.round(256 * Math.pow(2.0, parseInt($("slExp").value, 10) / 10.0));
    const obPed = 0;
    const useOb = false;

    const cbInsts = isBaseline ? [] : pipeInstances.filter((x) => x.type === "cbrgb" && x.on);
    const activeFilms = isBaseline ? [] : pipeInstances.filter((x) => x.type === "film" && x.on);
    const firstBurstFilm = activeFilms[0] || null;
    const burstPreset = firstBurstFilm ? findPresetById(firstBurstFilm.p.presetId) : null;
    const filmicOn = !isBaseline && filmicPower;

    // Color stocks using 4-channel RESCON 4:4:4 KAN keep B2Y Stock Natural (works identically with Filmic ON/OFF)
    const burstUsesKan4 = Boolean(burstPreset && burstPreset.kan4_luts_33);
    const b2ySrc = (burstPreset && !filmicOn && !burstUsesKan4) ? burstPreset : db.presets[0];
    const BW_TAGS = ["", "Y8", "O21", "R25", "G11", "B47"];
    const activeBwFilter = activeFilms.reduce((acc, x) => ((x.p.bwFilter | 0) > 0 ? (x.p.bwFilter | 0) : acc), 0);
    const basePrName = isBaseline ? "K10D Baseline"
      : (activeFilms.length ? findPresetById(activeFilms[0].p.presetId).name : (activePreset || db.presets[0]).name);
    const prName = (activeBwFilter >= 1 && activeBwFilter <= 5) ? `${basePrName} ${BW_TAGS[activeBwFilter]}` : basePrName;

    // 1. Build real 20,732-byte Milbeaut M-4 B2Y register block
    const B2Y_SZ = 18 + 18 + 216 + 4096 + 4096 + 12288;
    const b2yBlk = new Uint8Array(B2Y_SZ);
    const b2yDv = new DataView(b2yBlk.buffer);
    let bo = 0;

    // M1 (0x40100402): stock CCM composed with Color Balance RGB chroma/saturation/vibrance
    // OR Darkroom B&W Optical Contrast Filter Wheel (exact K10D firmware Q8 weights)
    const BW_FILTERS_Q8 = [
      null,
      [123, 113,  20], // 1: Yellow #8  (48R / 44G /  8B)
      [166,  77,  13], // 2: Orange #21 (65R / 30G /  5B)
      [200,  51,   5], // 3: Red #25    (78R / 20G /  2B)
      [ 46, 174,  36], // 4: Green #11  (18R / 68G / 14B)
      [ 20,  92, 144], // 5: Blue #47   ( 8R / 36G / 56B)
    ];
    if (activeBwFilter >= 1 && activeBwFilter <= 5) {
      const w = BW_FILTERS_Q8[activeBwFilter];
      for (let row = 0; row < 3; row++) {
        b2yDv.setUint16(bo, w[0] & 0x0fff, false); bo += 2;
        b2yDv.setUint16(bo, w[1] & 0x0fff, false); bo += 2;
        b2yDv.setUint16(bo, w[2] & 0x0fff, false); bo += 2;
      }
    } else {
      let m1Float = b2ySrc.m1_q8.map((v) => v / 256.0);
      for (const inst of cbInsts) {
        const satMult = Math.max(0.0, (1.0 + (inst.p.chr || 0) / 100.0) * (1.0 + (inst.p.sat || 0) / 100.0));
        if (Math.abs(satMult - 1.0) > 0.005) m1Float = mat3Mul(satMat3(satMult), m1Float);
      }
      for (let k = 0; k < 9; k++) {
        const q8 = Math.max(-2047, Math.min(2047, Math.round(m1Float[k] * 256.0)));
        b2yDv.setUint16(bo, q8 & 0x0fff, false); bo += 2;
      }
    }

    // M2 (0x40100B02 & 0x40100500): BT.601 / monochrome RGB->YCbCr matrix
    const m2Src = b2ySrc.m2_q8;
    for (let k = 0; k < 9; k++) {
      b2yDv.setUint16(bo, m2Src[k] & 0x01ff, false); bo += 2;
    }

    // 12-Sector MCAS (0x40100560..6DF, silicon Body #1+#2 verified): film hue-twist + skin-protected vibrance!
    // Sectors 3-5 cover red/orange/yellow skin tones (0 deg = +Cb blue, 90 deg = +Cr red, 120-150 deg = orange/skin)
    const sectorWeights = [1.0, 1.0, 0.9, 0.55, 0.35, 0.40, 0.75, 1.0, 1.0, 1.0, 1.0, 1.0];
    const baseMcas = (!isBaseline && burstPreset && burstPreset.mcas_q10) || b2ySrc.mcas_q10 || null;
    let mcasActive = !isBaseline && (Boolean(baseMcas) || cbInsts.some((x) => (x.p.vib || 0) !== 0));
    for (let s = 0; s < 12; s++) {
      let M = baseMcas ? baseMcas[s].map((v) => v / 1024.0) : [1, 0, 0, 0, 1, 0, 0, 0, 1];
      if (!isBaseline) {
        for (const inst of cbInsts) {
          const vib = inst.p.vib || 0;
          if (vib) {
            const mult = Math.max(0.2, 1.0 + (vib / 100.0) * sectorWeights[s]);
            M = mat3Mul(satMat3(mult), M);
          }
        }
      }
      for (let k = 0; k < 9; k++) {
        const q10 = Math.max(-8188, Math.min(8188, Math.round(M[k] * 1024.0)));
        b2yDv.setUint16(bo, q10 & 0x3ffc, false); bo += 2;
      }
    }

    // 0xB000 HN-LUT (4096 B), 0xC000 shared tone LUT (4096 B), 0xD000-F000 mirror (12288 B)
    let hnEn = false;
    if (filmicOn) {
      const { lut: filmicLut, hn, fp } = buildFilmicTables();
      b2yBlk.set(hn, bo); bo += 4096;
      hnEn = fp.desat > 0.001;
      b2yBlk.set(filmicLut, bo); bo += 4096;
      for (let ch = 0; ch < 3; ch++) { b2yBlk.set(filmicLut, bo); bo += 4096; }
    } else {
      b2yBlk.fill(128, bo, bo + 4096); bo += 4096;
      const knots = b2ySrc.luts_129 || b2ySrc.luts_65;
      const sharedLut = knots ? expandPerceptual129To4096(knots[1], gamma) : SRGB_4096;
      b2yBlk.set(sharedLut, bo); bo += 4096;
      for (let ch = 0; ch < 3; ch++) { b2yBlk.set(sharedLut, bo); bo += 4096; }
    }

    // 2. Build ordered post-B2Y op list (100% real K10D hardware + firmware kernels)
    const ops = [];
    const trace = [mcasActive ? "B2Y+MCAS12" : "B2Y"];
    if (cbInsts.length) trace.push(`CB-RGB×${cbInsts.length}`);
    if (filmicOn) {
      trace.push("Filmic-1D(0xC000+B000)");
    }

    if (!isBaseline) {
      const cbRescon = buildColorBalanceResconPayload(cbInsts);
      if (cbRescon) {
        ops.push({ opcode: K10_OP_RESCON_UP444,   flags: 0, p0: 0, p1: 0, p2: 0, payload: null });
        ops.push({ opcode: K10_OP_RESCON_444_MAT, flags: 0, p0: 0, p1: 0, p2: 0, payload: RESCON4_YC2RGB });
        ops.push({ opcode: K10_OP_RESCON_444_MAT, flags: 0, p0: 0, p1: 0, p2: 0, payload: cbRescon });
        ops.push({ opcode: K10_OP_RESCON_444_MAT, flags: 0, p0: 0, p1: 0, p2: 0, payload: RESCON4_RGB2YC });
        ops.push({ opcode: K10_OP_RESCON_DN422,   flags: 0, p0: 0, p1: 0, p2: 0, payload: null });
      }
      for (const inst of pipeInstances) {
        if (!inst.on) continue;
        if (inst.type === "film") {
          const pr = findPresetById(inst.p.presetId);
          const kanPasses = buildRescon4chKanPayloads(pr);
          if (kanPasses) {
            ops.push({ opcode: K10_OP_RESCON_UP444,   flags: 0, p0: 0, p1: 0, p2: 0, payload: null });
            ops.push({ opcode: K10_OP_RESCON_444_MAT, flags: 0, p0: 0, p1: 0, p2: 0, payload: RESCON4_YC2RGB });
            if (kanPasses.length >= 4 && (kanPasses.length % 2) === 0) {
              const packed = new Uint8Array(kanPasses.length * 1056);
              for (let k = 0; k < kanPasses.length; k++) packed.set(kanPasses[k], k * 1056);
              ops.push({ opcode: K10_OP_RESCON_BOOST_444, flags: 0, p0: 0, p1: 0, p2: 0, payload: packed });
              trace.push(`Dual-RESCON-W${kanPasses.length * 2}(${pr.name.split(" ")[0]})`);
            } else {
              for (const kp of kanPasses) {
                ops.push({ opcode: K10_OP_RESCON_444_MAT, flags: 0, p0: 0, p1: 0, p2: 0, payload: kp });
              }
              trace.push(`4ch-RESCON-KAN(${pr.name.split(" ")[0]})`);
            }
            ops.push({ opcode: K10_OP_RESCON_444_MAT, flags: 0, p0: 0, p1: 0, p2: 0, payload: RESCON4_RGB2YC });
            ops.push({ opcode: K10_OP_RESCON_DN422,   flags: 0, p0: 0, p1: 0, p2: 0, payload: null });
          }
          if (inst.p.monoLock) {
            ops.push({ opcode: K10_OP_MONO_LOCK, flags: 0, p0: 0, p1: 0, p2: 0, payload: null });
            trace.push("Mono");
          }
        } else if (inst.type === "paper") {
          if (inst.p.resconC > 0) {
            ops.push({ opcode: K10_OP_RESCON_CHROMA, flags: 0, p0: inst.p.resconC, p1: 0, p2: 0, payload: null });
            trace.push(`RESCON-C(L${inst.p.resconC})`);
          }
          const pp = buildResconPaperPayload(inst.p.paper);
          if (pp) {
            ops.push({ opcode: K10_OP_RESCON_UP444,   flags: 0, p0: 0, p1: 0, p2: 0, payload: null });
            ops.push({ opcode: K10_OP_RESCON_444_MAT, flags: 0, p0: 0, p1: 0, p2: 0, payload: pp });
            ops.push({ opcode: K10_OP_RESCON_DN422,   flags: 0, p0: 0, p1: 0, p2: 0, payload: null });
            trace.push(`Paper(${inst.p.paper})`);
          }
        } else if (inst.type === "haze") {
          if (inst.p.strength > 0) {
            ops.push({ opcode: K10_OP_DEHAZE, flags: 0, p0: inst.p.strength, p1: inst.p.distance || 60, p2: 0, payload: null });
            trace.push(`Dehaze(${inst.p.strength}%)`);
          }
        } else if (inst.type === "sharp") {
          if (inst.p.ynr > 0) {
            ops.push({ opcode: K10_OP_YNR, flags: 0, p0: 0x7000 | (inst.p.ynr & 0x7f), p1: 0, p2: 0, payload: null });
            trace.push(`YNR(${inst.p.ynr})`);
          }
          if (inst.p.ee > 0) {
            const g = Math.max(1, Math.min(16, inst.p.ee | 0));
            const r080e = 0x0100 | g;
            ops.push({ opcode: K10_OP_EE, flags: 0, p0: r080e, p1: 0, p2: 0, payload: null });
            trace.push(`EE5x5(${g}/16)`);
          }
        } else if (inst.type === "dct") {
          if (inst.p.dctY || inst.p.dctC) {
            const fl = (inst.p.dctY ? 1 : 0) | (inst.p.dctC ? 2 : 0);
            ops.push({
              opcode: K10_OP_DCT400A, flags: fl,
              p0: inst.p.passes, p1: Math.min(4, inst.p.passes), p2: 0,
              payload: buildDct400aPayload(inst.p),
            });
            trace.push(`0x400A(${inst.p.passes}p)`);
          }
        } else if (inst.type === "grain") {
          if (inst.p.amt > 0) {
            ops.push({ opcode: K10_OP_GRAIN, flags: 0, p0: inst.p.amt, p1: 0, p2: inst.uid & 0xffff, payload: null });
            trace.push(`Grain(${inst.p.amt})`);
          }
        } else if (inst.type === "lens") {
          if (inst.p.vig > 0) {
            ops.push({ opcode: K10_OP_VIGNETTE, flags: 0, p0: inst.p.vig, p1: 0, p2: 0, payload: null });
            trace.push(`Vig(${inst.p.vig})`);
          }
          if ((inst.p.desq | 0) > 0) {
            ops.push({ opcode: K10_OP_DESQUEEZE, flags: 0, p0: inst.p.desq | 0, p1: 0, p2: 0, payload: null });
            trace.push(`Desq(${["", "1.33x", "1.50x", "1.80x", "2.00x"][inst.p.desq | 0] || ""})`);
          }
          if (inst.p.quartz) {
            const ymd = parseInt(String(inst.p.date).replace(/\D/g, ""), 10) || 261225;
            ops.push({ opcode: K10_OP_QUARTZ_DATE, flags: 0, p0: 0, p1: 0, p2: 0, inlineOff: ymd, payload: null });
            trace.push("Quartz");
          }
        }
      }
    }

    // 3. Serialize single-source-of-truth K10F v3 binary
    const b2yOff = 64;
    const opsOff = b2yOff + B2Y_SZ;
    const payloadBase = opsOff + ops.length * 16;
    let payloadBytes = 0;
    for (const op of ops) if (op.payload) payloadBytes += op.payload.byteLength;

    const totalLen = payloadBase + payloadBytes;
    const out = new Uint8Array(totalLen);
    const dv = new DataView(out.buffer);

    let hdrFlags = K10_HDR_GMACTL_SHARED;
    if (useOb) hdrFlags |= K10_HDR_OB_PEDESTAL;
    if (hnEn) hdrFlags |= K10_HDR_HN_B000;
    if (mcasActive) hdrFlags |= K10_HDR_MCAS_EN;

    out[0] = 0x4b; out[1] = 0x31; out[2] = 0x30; out[3] = 0x46; // "K10F"
    dv.setUint16(4, 3, false);                // version 3 (bytecode op-list)
    dv.setUint16(6, hdrFlags, false);
    dv.setUint16(8, wbR, false);
    dv.setUint16(10, wbB, false);
    dv.setUint16(12, exposureQ8, false);
    dv.setUint16(14, obPed, false);
    dv.setUint16(16, ops.length, false);
    dv.setUint16(18, 0, false);
    dv.setUint32(20, b2yOff, false);
    dv.setUint32(24, opsOff, false);
    dv.setUint32(28, payloadBase, false);
    out.set(new TextEncoder().encode((prName || "RECIPE").slice(0, 31)), 32);

    out.set(b2yBlk, b2yOff);

    let curPay = payloadBase;
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      const eo = opsOff + i * 16;
      out[eo] = op.opcode;
      out[eo + 1] = op.flags || 0;
      dv.setUint16(eo + 2, op.p0 || 0, false);
      dv.setUint16(eo + 4, op.p1 || 0, false);
      dv.setUint16(eo + 6, op.p2 || 0, false);
      if (op.payload) {
        dv.setUint32(eo + 8, curPay, false);
        dv.setUint32(eo + 12, op.payload.byteLength, false);
        out.set(op.payload, curPay);
        curPay += op.payload.byteLength;
      } else {
        dv.setUint32(eo + 8, op.inlineOff || 0, false);
        dv.setUint32(eo + 12, 0, false);
      }
    }

    return { bytes: out, trace, opCount: ops.length };
  }

  function execK10Bytes(bytes) {
    const p = new Int32Array(wasm.memory.buffer, wasm.prime_get_params(), 21);
    p[1] = imgW; p[2] = imgH; p[3] = imgXPar; p[4] = imgYPar;
    new Uint8Array(wasm.memory.buffer, wasm.prime_get_k10_buf(), bytes.byteLength).set(bytes);
    const rc = wasm.prime_isp_exec_k10(bytes.byteLength);
    if (rc !== 0) throw new Error(`prime_isp_exec_k10 failed (rc=${rc})`);
    return new Uint8ClampedArray(new Uint8Array(wasm.memory.buffer, wasm.prime_get_rgba_buf(), imgW * imgH * 4));
  }

  function baseCacheKey() {
    return `${imgW}x${imgH}:${zoom11 ? 1 : 0}:${$("slExp").value}:${$("slWbR").value}:${$("slWbB").value}`;
  }

  function runStockBaseline() {
    const { bytes } = compileK10Recipe(true);
    baseRgbaCache = execK10Bytes(bytes);
    if (baseCacheMap.size >= 4) baseCacheMap.clear();
    baseCacheMap.set(baseCacheKey(), baseRgbaCache);
  }

  /* ---- Master Single-Source-of-Truth Pipeline Execution (Compiles .K10 -> Runs .K10!) ---- */
  function renderPipeline(rebuildBase = false, isRefine = false) {
    if (!wasm || !db) return;
    if (hiResTimer) { clearTimeout(hiResTimer); hiResTimer = null; }
    if (rebuildBase) baseCacheMap.clear();

    if (!isRefine && !zoom11 && fullRawState && fullRawState.w > 1100) {
      if (hiResActive || imgW > 1100) stageRawIntoWasm(false);
    }

    const bKey = baseCacheKey();
    if (rebuildBase || !baseCacheMap.has(bKey)) {
      runStockBaseline();
    } else {
      baseRgbaCache = baseCacheMap.get(bKey);
    }

    const t0 = performance.now();
    const compiled = compileK10Recipe(false);
    lastCompiledK10 = compiled.bytes;
    lastK10Trace = compiled.trace;
    lastK10OpCount = compiled.opCount;

    activeRgbaCache = execK10Bytes(compiled.bytes);
    const dt = performance.now() - t0;

    compositeViewport();
    drawHistogram();
    const fpNow = computeFilmicParams();
    drawFilmicGraph(fpNow, fpNow.hnStart);
    const activeFilms = pipeInstances.filter((x) => x.type === "film" && x.on);
    updateStatus(dt, compiled, activeFilms);

    if (!isRefine && !zoom11 && fullRawState && fullRawState.w > 1100) {
      hiResTimer = setTimeout(() => {
        hiResTimer = null;
        if (zoom11 || !fullRawState || fullRawState.w <= 1100) return;
        stageRawIntoWasm(true);
        renderPipeline(false, true);
      }, 180);
    }
  }

  function fitCanvasToViewport() {
    const cv = $("viewCanvas");
    const vp = cv && cv.closest(".viewport");
    if (!cv || !vp || !imgW || !imgH) return;
    const cs = getComputedStyle(vp);
    const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0) + 2;
    const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0) + 2;
    const vw = Math.max(120, vp.clientWidth - padX);
    const vh = Math.max(96, vp.clientHeight - padY);
    const scale = Math.min(vw / imgW, vh / imgH);
    cv.style.width  = Math.max(1, Math.round(imgW * scale)) + "px";
    cv.style.height = Math.max(1, Math.round(imgH * scale)) + "px";
  }

  function compositeViewport() {
    const cv = $("viewCanvas");
    if (cv.width !== imgW || cv.height !== imgH) { cv.width = imgW; cv.height = imgH; }
    fitCanvasToViewport();
    const ctx = cv.getContext("2d");
    const out = new Uint8ClampedArray(activeRgbaCache);
    if (splitWipe && baseRgbaCache && baseRgbaCache.length === out.length) {
      const splitX = Math.round(imgW * wipeFrac);
      for (let y = 0; y < imgH; y++) {
        const rowOff = y * imgW * 4;
        out.set(baseRgbaCache.subarray(rowOff, rowOff + splitX * 4), rowOff);
      }
      $("wipeLine").style.display = "block";
      $("wipeLine").style.left = (wipeFrac * 100).toFixed(2) + "%";
      $("tagLeft").style.display = "block";
    } else {
      $("wipeLine").style.display = "none";
      $("tagLeft").style.display = "none";
    }
    ctx.putImageData(new ImageData(out, imgW, imgH), 0, 0);
  }

  function drawHistogram() {
    const cv = $("histCanvas");
    const ctx = cv.getContext("2d");
    const W = cv.width, H = cv.height;
    ctx.fillStyle = "#131313";
    ctx.fillRect(0, 0, W, H);
    if (histHoverZone) {
      ctx.fillStyle = "rgba(255,255,255,0.07)";
      if (histHoverZone === "black") ctx.fillRect(0, 0, W * 0.25, H);
      else if (histHoverZone === "exp") ctx.fillRect(W * 0.25, 0, W * 0.50, H);
      else if (histHoverZone === "white") ctx.fillRect(W * 0.75, 0, W * 0.25, H);
    }
    ctx.strokeStyle = "#222222"; ctx.lineWidth = 1;
    for (let k = 1; k < 4; k++) { const x = Math.round((k / 4) * W) + 0.5; ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke(); }
    for (let k = 1; k < 3; k++) { const y = Math.round((k / 3) * H) + 0.5; ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke(); }

    const hist = new Uint32Array(wasm.memory.buffer, wasm.prime_get_hist_buf(), 4 * 256);
    let maxV = 1;
    for (let i = 4; i < 252; i++) maxV = Math.max(maxV, hist[i], hist[256 + i], hist[512 + i], hist[768 + i]);
    const cols = ["rgba(215,215,215,0.28)", "rgba(220,76,76,0.48)", "rgba(74,186,115,0.45)", "rgba(78,142,224,0.48)"];
    const strokes = ["rgba(225,225,225,0.55)", "rgba(235,95,95,0.8)", "rgba(95,205,135,0.75)", "rgba(105,165,240,0.8)"];
    for (let ch = 0; ch < 4; ch++) {
      ctx.beginPath(); ctx.moveTo(0, H);
      for (let i = 0; i < 256; i++) {
        ctx.lineTo((i / 255) * W, H - Math.min(1, hist[ch * 256 + i] / maxV) * (H - 5));
      }
      ctx.lineTo(W, H); ctx.closePath();
      ctx.fillStyle = cols[ch]; ctx.fill();
      ctx.strokeStyle = strokes[ch]; ctx.lineWidth = 1; ctx.stroke();
    }
  }

  function updateStatus(dtMs, compiled, activeFilms) {
    const { trace, bytes, opCount } = compiled;
    const msTxt = dtMs >= 0.1 ? ` · ${dtMs.toFixed(1)} ms` : "";
    const kbTxt = `${(bytes.byteLength / 1024).toFixed(1)} KB`;
    $("hdrMeta").textContent = `${imgName} · ${imgW}×${imgH}${msTxt} · K10F v3 (${kbTxt}, ${opCount} ops)`;
    const pr = activeFilms.length ? findPresetById(activeFilms[0].p.presetId) : (activePreset || db.presets[0]);

    const BW_TAGS = ["", "Y8", "O21", "R25", "G11", "B47"];
    const bwIdx = activeFilms.reduce((acc, x) => ((x.p.bwFilter | 0) > 0 ? (x.p.bwFilter | 0) : acc), 0);
    const baseTitle = activeFilms.length > 1
      ? activeFilms.map((x) => findPresetById(x.p.presetId).name).join(" + ")
      : pr.name;
    const title = (bwIdx >= 1 && bwIdx <= 5) ? `${baseTitle} [${BW_TAGS[bwIdx]}]` : baseTitle;
    $("tagRight").textContent = title || "custom";
    $("botStock").textContent = title || "Custom";
    const errVal = pr.rmse_hw ?? 0;
    $("botEngine").textContent = `K10F v3 · Milbeaut M-4 HW (B2Y + Dual-RESCON) · Δ ${errVal} / 255`;
    $("exportModeTag").textContent = `K10F v3 · ${kbTxt}`;
    const fnameBase = (bwIdx >= 1 && bwIdx <= 5) ? `${pr.name.replace(/[^A-Za-z0-9]/g, "").slice(0, 5)}${BW_TAGS[bwIdx]}` : pr.name;
    $("exportTarget").textContent = `C:\\RECIPES\\${fat83Name(fnameBase, "K10")}`;

    $("hwDump").innerHTML =
      `<b>K10F v3 binary (${kbTxt}, ${opCount} ops):</b> ${trace.join(" → ")}<br>` +
      `<b>0x40100140 WB:</b> R=0x${parseInt($("slWbR").value, 10).toString(16)} B=0x${parseInt($("slWbB").value, 10).toString(16)} · YCbCr 4:2:2<br>` +
      `<b>accuracy:</b> Milbeaut M-4 HW (B2Y + Dual-RESCON) Δ=${pr.rmse_hw ?? "-"} / 255<br>` +
      `<b>source:</b> ${pr.source || "Custom"}`;
  }

  /* ---- Dynamic Multi-Instance Stack Renderer ---- */
  function makeBauhausHTML(inst, key, label, min, max, val, fmtFn, defVal) {
    const pct = ((val - min) / Math.max(1e-6, max - min)) * 100;
    return (
      `<div class="bauhaus" data-inst="${inst.uid}" data-key="${key}" data-default="${defVal}">` +
        `<div class="bauhaus-fill" style="width:${pct.toFixed(1)}%"></div>` +
        `<span class="bauhaus-lbl">${label}</span>` +
        `<span class="bauhaus-val">${fmtFn(val)}</span>` +
        `<input type="range" min="${min}" max="${max}" value="${val}" step="1" data-inst="${inst.uid}" data-key="${key}" />` +
      `</div>`
    );
  }

  function formatInstVal(type, key, v) {
    if (key === "vib" || key === "chr" || key === "sat" || key === "bril") return `${v > 0 ? "+" : ""}${v}%`;
    if (key === "strength" || key === "distance") return `${v}%`;
    if (key === "shad" || key === "mid" || key === "high" || key === "tint") return `${v > 0 ? "+" : ""}${v}`;
    if (key === "ee") return v ? `+${v}` : "off";
    if (key === "ynr") return v ? `${v}` : "off";
    if (key === "resconC") return v ? `L${v}` : "off";
    return String(v);
  }

  function buildInstanceBodyHTML(inst) {
    const p = inst.p;
    if (inst.type === "haze") {
      return (
        makeBauhausHTML(inst, "strength", "strength", 0, 100, p.strength || 0, (v) => formatInstVal("haze", "strength", v), 0) +
        makeBauhausHTML(inst, "distance", "distance", 10, 100, p.distance || 60, (v) => formatInstVal("haze", "distance", v), 60)
      );
    }
    if (inst.type === "sharp") {
      return (
        makeBauhausHTML(inst, "ee", "5x5 edge sharpen", 0, 16, p.ee || 0, (v) => formatInstVal("sharp", "ee", v), 0) +
        makeBauhausHTML(inst, "ynr", "luma denoise (YNR)", 0, 127, p.ynr || 0, (v) => formatInstVal("sharp", "ynr", v), 0)
      );
    }
    if (inst.type === "cbrgb") {
      return (
        `<div style="display:flex;gap:4px;margin-bottom:2px;">` +
          `<button type="button" class="auto-pill" style="flex:1;padding:3px 6px;" data-act="cbrgb_colorful" data-uid="${inst.uid}">basic colorful (+15% / +8% bril)</button>` +
        `</div>` +
        makeBauhausHTML(inst, "vib",  "global vibrance",   -50, 80, p.vib  || 0, (v) => formatInstVal("cbrgb", "vib",  v), 0) +
        makeBauhausHTML(inst, "chr",  "global chroma",     -60, 60, p.chr  || 0, (v) => formatInstVal("cbrgb", "chr",  v), 0) +
        makeBauhausHTML(inst, "sat",  "global saturation", -50, 80, p.sat  || 0, (v) => formatInstVal("cbrgb", "sat",  v), 0) +
        makeBauhausHTML(inst, "bril", "global brilliance", -50, 50, p.bril || 0, (v) => formatInstVal("cbrgb", "bril", v), 0) +
        makeBauhausHTML(inst, "shad", "shadows warmth",    -30, 30, p.shad || 0, (v) => formatInstVal("cbrgb", "shad", v), 0) +
        makeBauhausHTML(inst, "mid",  "midtones warmth",   -30, 30, p.mid  || 0, (v) => formatInstVal("cbrgb", "mid",  v), 0) +
        makeBauhausHTML(inst, "high", "highlights warmth", -30, 30, p.high || 0, (v) => formatInstVal("cbrgb", "high", v), 0) +
        makeBauhausHTML(inst, "tint", "green ↔ magenta",   -30, 30, p.tint || 0, (v) => formatInstVal("cbrgb", "tint", v), 0)
      );
    }
    if (inst.type === "film") {
      const allOpts = db.presets.map((pr) =>
        `<option value="${pr.id}"${pr.id === p.presetId ? " selected" : ""}>${pr.name}</option>`
      ).join("");
      return (
        `<div class="dt-field"><label>film stock</label><select data-inst="${inst.uid}" data-key="presetId">${allOpts}</select></div>` +
        `<div class="dt-field"><label>B&W optical filter</label><select data-inst="${inst.uid}" data-key="bwFilter">` +
          `<option value="0"${(p.bwFilter | 0) === 0 ? " selected" : ""}>Off (Color / Stock default)</option>` +
          `<option value="1"${(p.bwFilter | 0) === 1 ? " selected" : ""}>Yellow #8 (48R / 44G / 8B)</option>` +
          `<option value="2"${(p.bwFilter | 0) === 2 ? " selected" : ""}>Orange #21 (65R / 30G / 5B)</option>` +
          `<option value="3"${(p.bwFilter | 0) === 3 ? " selected" : ""}>Red #25 Black Sky (78R / 20G / 2B)</option>` +
          `<option value="4"${(p.bwFilter | 0) === 4 ? " selected" : ""}>Green #11 Foliage (18R / 68G / 14B)</option>` +
          `<option value="5"${(p.bwFilter | 0) === 5 ? " selected" : ""}>Blue #47 Ortho (8R / 36G / 56B)</option>` +
        `</select></div>` +
        `<label class="dt-check"><input type="checkbox" data-inst="${inst.uid}" data-key="monoLock"${p.monoLock ? " checked" : ""} /> monochrome channel lock (Cb=Cr=128)</label>`
      );
    }
    if (inst.type === "paper") {
      const opts = [["none", "none (neutral)"], ["hp5", "pushed HP5+ S-curve"], ["selenium", "selenium-toned silver"],
                    ["warm_fiber", "warm fiber paper"], ["cyanotype", "prussian cyanotype"]]
        .map(([v, l]) => `<option value="${v}"${p.paper === v ? " selected" : ""}>${l}</option>`).join("");
      return (
        `<div class="dt-field"><label>paper print</label><select data-inst="${inst.uid}" data-key="paper">${opts}</select></div>` +
        makeBauhausHTML(inst, "resconC", "chroma smooth", 0, 4, p.resconC, (v) => formatInstVal("paper", "resconC", v), 0)
      );
    }
    if (inst.type === "dct") {
      return (
        `<label class="dt-check"><input type="checkbox" data-inst="${inst.uid}" data-key="dctY"${p.dctY ? " checked" : ""} /> luma 8x8 DCT grain shaper</label>` +
        `<label class="dt-check"><input type="checkbox" data-inst="${inst.uid}" data-key="hp5"${p.hp5 ? " checked" : ""} /> isotropic radial HP5 mask (preserve 2px grain)</label>` +
        makeBauhausHTML(inst, "tauY", "luma threshold", 2, 40, p.tauY, String, 16) +
        `<div class="dt-field"><label>cycle-spin</label><select data-inst="${inst.uid}" data-key="passes">` +
          `<option value="1"${p.passes === 1 ? " selected" : ""}>1-pass (fastest)</option>` +
          `<option value="4"${p.passes === 4 ? " selected" : ""}>4-pass (recommended)</option>` +
          `<option value="16"${p.passes === 16 ? " selected" : ""}>16-pass (max quality)</option>` +
        `</select></div>` +
        `<label class="dt-check"><input type="checkbox" data-inst="${inst.uid}" data-key="dctC"${p.dctC ? " checked" : ""} /> chroma flat DCT crush</label>` +
        makeBauhausHTML(inst, "tauC", "chroma threshold", 4, 50, p.tauC, String, 24) +
        `<div class="dct-row"><canvas class="dct-mini-cv" width="8" height="8" data-dctcv="${inst.uid}"></canvas>` +
        `<div class="dct-caption">Live 8x8 <b>LUT_C</b> frequency mask.</div></div>`
      );
    }
    if (inst.type === "grain") {
      return makeBauhausHTML(inst, "amt", "strength", 0, 64, p.amt, String, 12);
    }
    if (inst.type === "lens") {
      return (
        makeBauhausHTML(inst, "vig", "vignette (r² optical)", 0, 200, p.vig, String, 0) +
        `<div class="dt-field"><label>anamorphic desq</label><select data-inst="${inst.uid}" data-key="desq">` +
          `<option value="0"${(p.desq | 0) === 0 ? " selected" : ""}>1.00x (Off)</option>` +
          `<option value="1"${(p.desq | 0) === 1 ? " selected" : ""}>1.33x Anamorphic</option>` +
          `<option value="2"${(p.desq | 0) === 2 ? " selected" : ""}>1.50x Anamorphic</option>` +
          `<option value="3"${(p.desq | 0) === 3 ? " selected" : ""}>1.80x Anamorphic</option>` +
          `<option value="4"${(p.desq | 0) === 4 ? " selected" : ""}>2.00x Cinema Scope</option>` +
        `</select></div>` +
        `<label class="dt-check"><input type="checkbox" data-inst="${inst.uid}" data-key="quartz"${p.quartz ? " checked" : ""} /> 90s quartz date back LED imprint</label>` +
        `<div class="dt-field"><label>date (YYMMDD)</label><input type="text" maxlength="6" value="${p.date}" data-inst="${inst.uid}" data-key="date" /></div>`
      );
    }
    return "";
  }

  function renderDynStack() {
    const host = $("dynStack");
    const counts = {};
    for (const inst of pipeInstances) counts[inst.type] = (counts[inst.type] || 0) + 1;
    const seen = {};

    host.innerHTML = "";
    pipeInstances.forEach((inst, idx) => {
      const meta = MOD_META[inst.type];
      seen[inst.type] = (seen[inst.type] || 0) + 1;
      const numBadge = counts[inst.type] > 1 ? `<span class="mod-inst-num">#${seen[inst.type]}</span>` : "";
      const tagTxt = inst.type === "film" ? "HW B2Y" : meta.tag;

      const card = document.createElement("div");
      card.className = "dt-mod" + (inst.collapsed ? " collapsed" : "") + (!inst.on ? " bypassed" : "");
      card.dataset.group = meta.group;
      card.dataset.uid = String(inst.uid);

      const canDel = counts[inst.type] > 1;
      card.innerHTML =
        `<div class="dt-mod-hdr">` +
          `<div class="mod-hdr-l">` +
            `<button class="pwr-btn${inst.on ? " on" : ""}" data-act="pwr" data-uid="${inst.uid}" title="Toggle module">⏻</button>` +
            `<span class="mod-name">${meta.name}${numBadge}</span>` +
          `</div>` +
          `<div class="mod-hdr-r">` +
            `<span class="mod-tag">${tagTxt}</span>` +
            `<button class="icon-btn" data-act="up" data-uid="${inst.uid}" title="Move earlier in pipeline"${idx === 0 ? " disabled style='opacity:0.3'" : ""}>↑</button>` +
            `<button class="icon-btn" data-act="dn" data-uid="${inst.uid}" title="Move later in pipeline"${idx === pipeInstances.length - 1 ? " disabled style='opacity:0.3'" : ""}>↓</button>` +
            `<button class="icon-btn" data-act="dup" data-uid="${inst.uid}" title="New instance (duplicate)">⧉</button>` +
            `<button class="icon-btn" data-act="rst" data-uid="${inst.uid}" title="Reset instance">↺</button>` +
            (canDel ? `<button class="icon-btn del" data-act="del" data-uid="${inst.uid}" title="Remove instance">×</button>` : "") +
            `<span class="chev">${inst.collapsed ? "▸" : "▾"}</span>` +
          `</div>` +
        `</div>` +
        `<div class="dt-mod-body">${buildInstanceBodyHTML(inst)}</div>`;

      host.appendChild(card);

      if (inst.type === "dct") {
        drawDctMini(card.querySelector(`[data-dctcv="${inst.uid}"]`), inst.on && inst.p.dctY, inst.p.tauY, inst.p.hp5);
      }
    });

    applyModGroupFilter();
  }

  function bindDynStackEvents() {
    const host = $("dynStack");

    host.addEventListener("click", (e) => {
      const actBtn = e.target.closest("[data-act]");
      if (actBtn) {
        e.stopPropagation();
        const uid = parseInt(actBtn.dataset.uid, 10);
        const idx = pipeInstances.findIndex((x) => x.uid === uid);
        if (idx < 0) return;
        const inst = pipeInstances[idx];
        const act = actBtn.dataset.act;
        if (act === "pwr") {
          inst.on = !inst.on;
          if (inst.on) {
            if (inst.type === "haze"  && inst.p.strength === 0) inst.p.strength = 35;
            if (inst.type === "sharp" && inst.p.ee === 0 && inst.p.ynr === 0) inst.p.ee = 8;
            if (inst.type === "grain" && inst.p.amt === 0) inst.p.amt = 14;
            if (inst.type === "lens"  && inst.p.vig === 0 && !(inst.p.desq | 0) && !inst.p.quartz) inst.p.vig = 90;
            inst.collapsed = false;
          }
        } else if (act === "cbrgb_colorful") {
          inst.on = true;
          inst.p.vib = 15; inst.p.chr = 15; inst.p.sat = 15; inst.p.bril = 8;
          inst.collapsed = false;
        } else if (act === "up" && idx > 0) {
          [pipeInstances[idx - 1], pipeInstances[idx]] = [pipeInstances[idx], pipeInstances[idx - 1]];
        } else if (act === "dn" && idx < pipeInstances.length - 1) {
          [pipeInstances[idx + 1], pipeInstances[idx]] = [pipeInstances[idx], pipeInstances[idx + 1]];
        } else if (act === "dup") {
          const clone = createInstance(inst.type, { on: true, collapsed: false, p: { ...inst.p } });
          if (clone.type === "grain" && clone.p.amt === 0) clone.p.amt = 10;
          pipeInstances.splice(idx + 1, 0, clone);
        } else if (act === "rst") {
          inst.p = defaultParams(inst.type);
          inst.on = false;
        } else if (act === "del") {
          pipeInstances.splice(idx, 1);
        }
        renderDynStack();
        renderPresetList();
        renderPipeline(false);
        return;
      }

      const hdr = e.target.closest(".dt-mod-hdr");
      if (hdr) {
        const card = hdr.closest(".dt-mod");
        const uid = parseInt(card.dataset.uid, 10);
        const inst = pipeInstances.find((x) => x.uid === uid);
        if (inst) {
          inst.collapsed = !inst.collapsed;
          card.classList.toggle("collapsed", inst.collapsed);
          const ch = hdr.querySelector(".chev");
          if (ch) ch.textContent = inst.collapsed ? "▸" : "▾";
        }
      }
    });

    host.addEventListener("input", (e) => {
      const el = e.target;
      if (el && el.dataset && el.dataset.touchGuard === "1") {
        if (el.dataset.origVal !== undefined) el.value = el.dataset.origVal;
        return;
      }
      if (!el.dataset.inst || !el.dataset.key) return;
      const uid = parseInt(el.dataset.inst, 10);
      const inst = pipeInstances.find((x) => x.uid === uid);
      if (!inst) return;
      const key = el.dataset.key;
      if (el.type === "checkbox") inst.p[key] = el.checked;
      else if (el.type === "range") inst.p[key] = parseInt(el.value, 10);
      else if (el.tagName === "SELECT") {
        inst.p[key] = (key === "passes" || key === "size" || key === "tint" || key === "bwFilter" || key === "desq") ? parseInt(el.value, 10) : el.value;
      } else {
        inst.p[key] = el.value;
      }

      if (!inst.on) {
        inst.on = true;
        const card = el.closest(".dt-mod");
        if (card) {
          card.classList.remove("bypassed");
          const pb = card.querySelector(".pwr-btn"); if (pb) pb.classList.add("on");
        }
      }
      if (el.type === "range") {
        const box = el.closest(".bauhaus");
        if (box) {
          const min = parseFloat(el.min), max = parseFloat(el.max), v = parseFloat(el.value);
          box.querySelector(".bauhaus-fill").style.width = `${(((v - min) / Math.max(1e-6, max - min)) * 100).toFixed(1)}%`;
          box.querySelector(".bauhaus-val").textContent = formatInstVal(inst.type, key, v);
        }
      }
      if (inst.type === "dct") {
        drawDctMini(host.querySelector(`[data-dctcv="${inst.uid}"]`), inst.on && inst.p.dctY, inst.p.tauY, inst.p.hp5);
      }
      if (inst.type === "film" && key === "presetId") {
        if (inst === getPrimaryFilmInst()) activePreset = findPresetById(inst.p.presetId);
        renderPresetList();
      }
      renderPipeline(false);
    });

    host.addEventListener("dblclick", (e) => {
      const box = e.target.closest(".bauhaus");
      if (!box || box.dataset.default === undefined) return;
      const inp = box.querySelector("input[type=range]");
      if (inp) { inp.value = box.dataset.default; inp.dispatchEvent(new Event("input", { bubbles: true })); }
    });
  }

  /* ---- Preset Application & Fixed Module Helpers ---- */
  function applyPreset(preset) {
    activePreset = preset;
    const stg = preset.stages || {};
    filmicPower = (preset.id === "k10d_natural");
    syncFilmicPowerUI();
    const filmicCard = $("pwrFilmic") && $("pwrFilmic").closest(".dt-mod");
    if (filmicCard && !filmicPower) {
      filmicCard.classList.add("collapsed");
      const ch = filmicCard.querySelector(".chev");
      if (ch) ch.textContent = "▸";
    }

    const pf = getPrimaryFilmInst();
    if (pf) {
      pf.p.presetId = preset.id;
      pf.p.monoLock = Boolean(stg.mono_lock);
      pf.p.bwFilter = stg.bw_filter ? parseInt(stg.bw_filter, 10) : 0;
      pf.on = (preset.id !== "k10d_natural");
    }
    const dctI = pipeInstances.find((x) => x.type === "dct");
    if (dctI) {
      dctI.on = Boolean(stg.dct_y || stg.dct_c);
      dctI.p.dctY = Boolean(stg.dct_y);
      dctI.p.hp5 = stg.dct_y_hp5 !== false;
      dctI.p.tauY = stg.dct_y_tau || 16;
      dctI.p.passes = stg.dct_y_passes || 4;
      dctI.p.dctC = Boolean(stg.dct_c);
    }
    const papI = pipeInstances.find((x) => x.type === "paper");
    if (papI) {
      papI.p.resconC = stg.rescon_c !== undefined ? stg.rescon_c : (preset.is_bw ? 0 : 1);
      papI.p.paper = stg.rescon_y_lut ? "hp5" : "none";
      papI.on = (papI.p.resconC > 0 || Boolean(stg.rescon_y_lut));
    }
    const grI = pipeInstances.find((x) => x.type === "grain");
    if (grI) {
      grI.p.amt = stg.grain || 0;
      grI.on = grI.p.amt > 0;
    }
    const lnI = pipeInstances.find((x) => x.type === "lens");
    if (lnI) {
      lnI.p.vig = stg.vignette || 0;
      lnI.p.quartz = Boolean(stg.quartz_date);
      lnI.on = (lnI.p.vig > 0 || lnI.p.quartz);
    }

    syncFixedLabels();
    renderDynStack();
    renderPresetList();
    renderPipeline(false);
  }

  function syncBauhaus(sliderId, fillId, valId, fmtFn) {
    const el = $(sliderId);
    const min = parseFloat(el.min), max = parseFloat(el.max), v = parseFloat(el.value);
    $(fillId).style.width = `${(((v - min) / Math.max(1e-6, max - min)) * 100).toFixed(1)}%`;
    $(valId).textContent = fmtFn(v);
  }

  function syncFixedLabels() {
    syncBauhaus("slExp", "fExp", "vExp", (v) => `${v >= 0 ? "+" : ""}${(v / 10).toFixed(1)} EV`);
    syncBauhaus("slWbR", "fWbR", "vWbR", (v) => (v / 256).toFixed(2));
    syncBauhaus("slWbB", "fWbB", "vWbB", (v) => (v / 256).toFixed(2));
    syncBauhaus("slFilmicWhite", "fFilmicWhite", "vFilmicWhite", (v) => `+${(v / 10).toFixed(1)} EV`);
    syncBauhaus("slFilmicBlack", "fFilmicBlack", "vFilmicBlack", (v) => `${(v / 10).toFixed(1)} EV`);
    syncBauhaus("slFilmicContrast", "fFilmicContrast", "vFilmicContrast", (v) => (v / 100).toFixed(2));
    syncBauhaus("slFilmicLat", "fFilmicLat", "vFilmicLat", (v) => `${v}%`);
    syncBauhaus("slFilmicBal", "fFilmicBal", "vFilmicBal", (v) => `${v > 0 ? "+" : ""}${v}%`);
    syncBauhaus("slFilmicDesat", "fFilmicDesat", "vFilmicDesat", (v) => `${v}%`);
  }

  function syncFilmicPowerUI() {
    const btn = $("pwrFilmic");
    const card = btn.closest(".dt-mod");
    btn.classList.toggle("on", filmicPower);
    card.classList.toggle("bypassed", !filmicPower);
    applyModGroupFilter();
  }

  function applyModGroupFilter() {
    const allCards = document.querySelectorAll("#modStack .dt-mod");
    for (const card of allCards) {
      const grp = card.dataset.group;
      const isBypassed = card.classList.contains("bypassed");
      let show = true;
      if (currentModGroup === "active") show = !isBypassed && card.dataset.mod !== "hw";
      else if (currentModGroup !== "all") show = (grp === currentModGroup);
      card.classList.toggle("hidden-by-filter", !show);
    }
  }

  function renderPresetList() {
    const q = $("presetSearch").value.trim().toLowerCase();
    const list = $("presetList");
    list.innerHTML = "";
    const pf = getPrimaryFilmInst();
    let shown = 0;
    for (const pr of db.presets) {
      if (currentCat !== "ALL" && pr.category !== currentCat) continue;
      if (q && !pr.name.toLowerCase().includes(q) && !pr.category.toLowerCase().includes(q)) continue;
      shown++;
      const row = document.createElement("div");
      row.className = "preset-row" + (activePreset && activePreset.id === pr.id ? " active" : "");
      const dotCls = pr.category === "K10D Signature" ? "sig"
                   : (pr.is_bw ? "bw" : (pr.category === "Color Slide" ? "slide" : "neg"));
      const rmse = pr.rmse_hw ?? 0;
      const errBadge = pr.category === "K10D Signature" && rmse === 0 ? "K10D"
                     : `HW ${rmse.toFixed(1)}`;
      row.title = `Milbeaut M-4 HW (B2Y + Dual-RESCON): Δ ${pr.rmse_hw}`;
      row.innerHTML =
        `<div style="display:flex;align-items:center;gap:7px;min-width:0;">` +
          `<span class="cat-dot ${dotCls}"></span>` +
          `<span class="preset-name">${pr.name}</span>` +
        `</div>` +
        `<div class="preset-right"><span>${errBadge}</span></div>`;
      row.onclick = () => applyPreset(pr);
      list.appendChild(row);
    }
    $("styleCount").textContent = `${shown} styles`;
  }

  /* ---- Full-Frame DNG/.raw Loader ---- */
  function stageRawIntoWasm(hiRes = false) {
    if (!fullRawState) return;
    const { u16, w: fw, h: fh, name } = fullRawState;
    const dst = new Uint16Array(wasm.memory.buffer, wasm.prime_get_raw_buf(), fw * fh);
    if (zoom11) {
      hiResActive = false;
      if (fw <= 1100) {
        imgW = Math.max(64, (fw >> 1) & ~1);
        imgH = Math.max(64, (fh >> 1) & ~1);
        const cx = ((fw - imgW) >> 1) & ~1, cy = ((fh - imgH) >> 1) & ~1;
        for (let y = 0; y < imgH; y++) dst.set(u16.subarray((cy + y) * fw + cx, (cy + y) * fw + cx + imgW), y * imgW);
        imgXPar = 0; imgYPar = 0;
        imgName = `${name} (2× crop)`;
        $("btnZoom11").textContent = "2×"; $("btnZoom11").classList.add("active");
      } else {
        imgW = Math.min(fw & ~1, 1024); imgH = Math.min(fh & ~1, 684);
        const cx = ((fw - imgW) >> 1) & ~1, cy = ((fh - imgH) >> 1) & ~1;
        for (let y = 0; y < imgH; y++) dst.set(u16.subarray((cy + y) * fw + cx, (cy + y) * fw + cx + imgW), y * imgW);
        imgXPar = 0; imgYPar = 0;
        imgName = `${name} (1:1)`;
        $("btnZoom11").textContent = "1:1"; $("btnZoom11").classList.add("active");
      }
      return;
    }

    const maxW = hiRes ? 2000 : 1000;
    const step = fw <= maxW ? 1 : Math.ceil(fw / maxW);
    hiResActive = hiRes && (fw > 1100);
    if (step <= 1) {
      imgW = fw & ~1; imgH = fh & ~1;
      for (let y = 0; y < imgH; y++) dst.set(u16.subarray(y * fw, y * fw + imgW), y * imgW);
    } else {
      const qw = Math.floor((fw >> 1) / step), qh = Math.floor((fh >> 1) / step);
      imgW = qw * 2; imgH = qh * 2;
      const invN = 1.0 / (step * step);
      for (let qy = 0; qy < qh; qy++) {
        const sy0 = qy * step * 2, dy0 = qy * 2 * imgW, dy1 = (qy * 2 + 1) * imgW;
        for (let qx = 0; qx < qw; qx++) {
          const sx0 = qx * step * 2;
          let sR = 0, sGr = 0, sGb = 0, sB = 0;
          for (let ky = 0; ky < step; ky++) {
            const r0 = (sy0 + ky * 2) * fw + sx0, r1 = (sy0 + ky * 2 + 1) * fw + sx0;
            for (let kx = 0; kx < step; kx++) {
              const o = kx * 2;
              sR += u16[r0 + o]; sGr += u16[r0 + o + 1]; sGb += u16[r1 + o]; sB += u16[r1 + o + 1];
            }
          }
          dst[dy0 + qx * 2] = Math.round(sR * invN); dst[dy0 + qx * 2 + 1] = Math.round(sGr * invN);
          dst[dy1 + qx * 2] = Math.round(sGb * invN); dst[dy1 + qx * 2 + 1] = Math.round(sB * invN);
        }
      }
    }
    imgXPar = 0; imgYPar = 0;
    imgName = `${name} (full frame)`;
    $("btnZoom11").textContent = "fit"; $("btnZoom11").classList.remove("active");
  }

  function loadFullRawIntoWasm() {
    if (!fullRawState) return;
    if (hiResTimer) { clearTimeout(hiResTimer); hiResTimer = null; }
    stageRawIntoWasm(false);
    renderPipeline(true);
  }

  /* Decode Pentax PEF lossless 13-category Huffman-DPCM compressed RAW (Compression=65535).
   * Matches Milbeaut M-4 0x40090000 hardware codec and Pentax MakerNote tag 0x0220 bit-for-bit. */
  function decodePentaxPef(bytes, stripOff, stripBytes, fullW, fullH, huffInfo, cx0, cy0, fw, fh) {
    /* Stock K10D ROM default 13-category table (prime_huff_sched_load_tables @ 0x10503d5c) */
    const DEF_CODES = [0xf00, 0xc00, 0x800, 0x000, 0x400, 0xa00, 0xe00, 0xf80, 0xfc0, 0xfe0, 0xff0, 0xff8, 0xffc];
    const DEF_LENS  = [5, 3, 3, 2, 2, 3, 4, 6, 7, 8, 9, 10, 10];
    let codes = DEF_CODES, lens = DEF_LENS, dep = 13, initPred = 0;
    if (huffInfo && huffInfo.dep >= 12 && huffInfo.dep <= 15 && huffInfo.codes.length === huffInfo.dep) {
      codes = huffInfo.codes; lens = huffInfo.lens; dep = huffInfo.dep; initPred = huffInfo.initPred || 0;
    }
    /* Fast 12-bit prefix lookup table (handles up to 12-bit Huffman codes in O(1)) */
    const lutCat = new Int8Array(4096).fill(-1);
    const lutLen = new Uint8Array(4096);
    for (let c = 0; c < dep; c++) {
      const len = lens[c];
      if (!len || len > 12) continue;
      const base = (codes[c] & 0xfff) & (~((1 << (12 - len)) - 1) & 0xfff);
      const span = 1 << (12 - len);
      for (let k = 0; k < span; k++) { lutCat[base + k] = c; lutLen[base + k] = len; }
    }
    const maxVal = (1 << Math.min(14, dep - 1)) - 1;
    const u16 = new Uint16Array(fw * fh);
    const end = Math.min(bytes.length, stripOff + (stripBytes || (bytes.length - stripOff)));
    let ip = stripOff, acc = 0, nb = 0;
    const vp00 = [initPred, initPred], vp10 = [initPred, initPred];
    const hp = [initPred, initPred];
    for (let y = 0; y < fullH; y++) {
      const vp = (y & 1) ? vp10 : vp00;
      const storeRow = (y >= cy0 && y < cy0 + fh);
      const dRow = storeRow ? (y - cy0) * fw : 0;
      for (let x = 0; x < fullW; x++) {
        while (nb < 16 && ip < end) { acc = ((acc << 8) | bytes[ip++]) >>> 0; nb += 8; }
        const top12 = nb >= 12 ? ((acc >>> (nb - 12)) & 0xfff) : ((acc << (12 - nb)) & 0xfff);
        let cat = lutCat[top12], clen = lutLen[top12];
        if (cat < 0) {
          /* Slow fallback for >12-bit codes */
          cat = 0; clen = 0;
          for (let c = 0; c < dep; c++) {
            const l = lens[c];
            if (!l || l > nb) continue;
            const bits = (acc >>> (nb - l)) & ((1 << l) - 1);
            const want = codes[c] >>> Math.max(0, 12 - l);
            if (bits === want) { cat = c; clen = l; break; }
          }
        }
        nb -= clen;
        let d = 0;
        if (cat > 0) {
          while (nb < cat && ip < end) { acc = ((acc << 8) | bytes[ip++]) >>> 0; nb += 8; }
          const db = nb >= cat ? ((acc >>> (nb - cat)) & ((1 << cat) - 1)) : 0;
          if (nb >= cat) nb -= cat;
          d = (db & (1 << (cat - 1))) ? db : (db - (1 << cat) + 1);
        }
        const pred = x < 2 ? vp[x] : hp[x & 1];
        let v = pred + d;
        if (v < 0) v = 0; else if (v > maxVal) v = maxVal;
        if (x < 2) vp[x] = v;
        hp[x & 1] = v;
        if (storeRow && x >= cx0 && x < cx0 + fw) u16[dRow + (x - cx0)] = v;
      }
    }
    return u16;
  }

  function loadDngOrRaw(buf, fileName) {
    const dv = new DataView(buf), bytes = new Uint8Array(buf);
    if (buf.byteLength === 3936 * 2624 * 2) {
      const src = new Uint16Array(buf), fw = 3872, fh = 2592, u16 = new Uint16Array(fw * fh);
      for (let y = 0; y < fh; y++) u16.set(src.subarray((16 + y) * 3936 + 32, (16 + y) * 3936 + 32 + fw), y * fw);
      fullRawState = { u16, w: fw, h: fh, name: fileName }; zoom11 = false;
      loadFullRawIntoWasm(); return;
    }
    const le = (dv.getUint16(0, false) === 0x4949);
    const be = (dv.getUint16(0, false) === 0x4d4d);
    if ((!le && !be) || dv.getUint16(2, le) !== 42) {
      alert("Unsupported file format. Drop a Pentax K10D .DNG, .PEF, or 16-bit .raw dump.");
      return;
    }
    let rawInfo = { w: 0, h: 0, bps: 12, stripOff: 0, stripBytes: 0, comp: 1, wbR: 380, wbB: 424, wbSet: false,
                    cropX: 0, cropY: 0, cropW: 0, cropH: 0, pefHuff: null };
    function readTagVals(typ, cnt, e, val, isLe = le, baseShift = 0) {
      const sz = typ === 3 ? 2 : (typ === 4 ? 4 : (typ === 5 ? 8 : 1));
      const base = (cnt * sz <= 4) ? (e + 8) : (baseShift + val);
      const out = [];
      for (let k = 0; k < cnt; k++) {
        if (base + (k + 1) * sz > buf.byteLength) break;
        if (typ === 3) out.push(dv.getUint16(base + k * 2, isLe));
        else if (typ === 4) out.push(dv.getUint32(base + k * 4, isLe));
        else if (typ === 5) out.push(dv.getUint32(base + k * 8, isLe) / Math.max(1, dv.getUint32(base + k * 8 + 4, isLe)));
      }
      return out;
    }
    function parsePentaxMakerNote(mo, mlen) {
      if (!mo || mo + 12 > buf.byteLength) return;
      let ifdOff = 0, mLe = le, baseShift = 0;
      if (bytes[mo] === 0x41 && bytes[mo + 1] === 0x4f && bytes[mo + 2] === 0x43 && bytes[mo + 3] === 0x00) {
        /* Pentax "AOC\0MM" / "AOC\0II" — offsets are TIFF-file-relative */
        mLe = (bytes[mo + 4] === 0x49 && bytes[mo + 5] === 0x49);
        ifdOff = mo + 6;
        baseShift = 0;
      } else if (bytes[mo] === 0x50 && bytes[mo + 1] === 0x45 && bytes[mo + 2] === 0x4e && bytes[mo + 3] === 0x54) {
        /* "PENTAX \0MM" — offsets are MakerNote-relative */
        mLe = (bytes[mo + 8] === 0x49 && bytes[mo + 9] === 0x49);
        ifdOff = mo + 10;
        baseShift = mo;
      } else {
        return;
      }
      if (ifdOff + 2 > buf.byteLength) return;
      const n = dv.getUint16(ifdOff, mLe);
      for (let i = 0; i < n; i++) {
        const e = ifdOff + 2 + i * 12; if (e + 12 > buf.byteLength) break;
        const tag = dv.getUint16(e, mLe), typ = dv.getUint16(e + 2, mLe), cnt = dv.getUint32(e + 4, mLe);
        const val = (typ === 3 && cnt === 1) ? dv.getUint16(e + 8, mLe) : dv.getUint32(e + 8, mLe);
        if (tag === 0x0201 && !rawInfo.wbSet && cnt >= 4) {
          /* Pentax MakerNote WhiteBalance RGGB (stock K10D writes wb << 5, G = 8192) */
          const wv = readTagVals(typ, 4, e, val, mLe, baseShift);
          if (wv.length >= 4 && wv[1] > 0 && wv[2] > 0) {
            rawInfo.wbR = Math.max(180, Math.min(640, Math.round((wv[0] * 256) / wv[1])));
            rawInfo.wbB = Math.max(180, Math.min(640, Math.round((wv[3] * 256) / wv[2])));
            rawInfo.wbSet = true;
          }
        } else if (tag === 0x0220 && cnt >= 40) {
          /* Pentax PEF HuffmanTable: u16 prefix, 12B hdr (incl init @ +2), dep*u16 codes, dep*u8 lens */
          const off = baseShift + val;
          if (off + 14 <= buf.byteLength) {
            const dep = (dv.getUint16(off, mLe) + 12) & 15;
            if (dep >= 12 && dep <= 15 && off + 14 + dep * 3 <= buf.byteLength) {
              const initPred = dv.getUint16(off + 2, mLe) & 0x03ff;
              const codes = [], lens = [];
              for (let c = 0; c < dep; c++) codes.push(dv.getUint16(off + 14 + c * 2, mLe));
              for (let c = 0; c < dep; c++) lens.push(bytes[off + 14 + dep * 2 + c]);
              rawInfo.pefHuff = { dep, initPred, codes, lens };
            }
          }
        }
      }
    }
    const visited = new Set();
    function parseIfd(off) {
      if (!off || off + 2 > buf.byteLength || visited.has(off)) return;
      visited.add(off);
      const n = dv.getUint16(off, le);
      let info = { w: 0, h: 0, bps: 0, stripOff: 0, stripBytes: 0, comp: 1, subIfds: [], cropX: 0, cropY: 0, cropW: 0, cropH: 0 };
      for (let i = 0; i < n; i++) {
        const e = off + 2 + i * 12; if (e + 12 > buf.byteLength) break;
        const tag = dv.getUint16(e, le), typ = dv.getUint16(e + 2, le), cnt = dv.getUint32(e + 4, le);
        const val = (typ === 3 && cnt === 1) ? dv.getUint16(e + 8, le) : dv.getUint32(e + 8, le);
        if (tag === 256) info.w = val; else if (tag === 257) info.h = val; else if (tag === 258) info.bps = val;
        else if (tag === 259) info.comp = val;
        else if (tag === 273) info.stripOff = (cnt === 1) ? val : dv.getUint32(val, le);
        else if (tag === 279) info.stripBytes = (cnt === 1) ? val : dv.getUint32(val, le);
        else if (tag === 34665) info.subIfds.push(val); /* ExifIFD -> MakerNote */
        else if (tag === 37500) parsePentaxMakerNote(val, cnt); /* MakerNote (0x927C) */
        else if (tag === 50719 && cnt >= 2) { const v = readTagVals(typ, 2, e, val); info.cropX = Math.round(v[0]); info.cropY = Math.round(v[1]); }
        else if (tag === 50720 && cnt >= 2) { const v = readTagVals(typ, 2, e, val); info.cropW = Math.round(v[0]); info.cropH = Math.round(v[1]); }
        else if (tag === 330) { if (cnt === 1) info.subIfds.push(val); else for (let k = 0; k < cnt; k++) info.subIfds.push(dv.getUint32(val + k * 4, le)); }
        else if (tag === 50728 && typ === 5 && cnt >= 3) {
          const r0 = dv.getUint32(val, le) / Math.max(1, dv.getUint32(val + 4, le));
          const r1 = dv.getUint32(val + 8, le) / Math.max(1, dv.getUint32(val + 12, le));
          const r2 = dv.getUint32(val + 16, le) / Math.max(1, dv.getUint32(val + 20, le));
          if (r0 > 0.1 && r1 > 0.1 && r2 > 0.1) {
            rawInfo.wbR = Math.max(180, Math.min(640, Math.round((r1 / r0) * 256)));
            rawInfo.wbB = Math.max(180, Math.min(640, Math.round((r1 / r2) * 256)));
            rawInfo.wbSet = true;
          }
        }
      }
      const isRawComp = (info.comp === 1 || info.comp === 65535);
      if (info.w > rawInfo.w && info.stripOff > 0 && isRawComp && (info.bps === 12 || info.bps === 16 || info.comp === 65535)) {
        rawInfo.w = info.w; rawInfo.h = info.h; rawInfo.bps = info.bps || 12; rawInfo.comp = info.comp;
        rawInfo.stripOff = info.stripOff; rawInfo.stripBytes = info.stripBytes;
        rawInfo.cropX = info.cropX; rawInfo.cropY = info.cropY; rawInfo.cropW = info.cropW; rawInfo.cropH = info.cropH;
      }
      for (const s of info.subIfds) parseIfd(s);
      const nextPos = off + 2 + n * 12;
      if (nextPos + 4 <= buf.byteLength) {
        const nxt = dv.getUint32(nextPos, le);
        if (nxt) parseIfd(nxt);
      }
    }
    parseIfd(dv.getUint32(4, le));
    if (!rawInfo.w || !rawInfo.stripOff) { alert("Could not locate 12-bit/16-bit Bayer or Pentax PEF RAW strip in this file."); return; }
    // Respect DNG DefaultCropOrigin / DefaultCropSize, or strip K10D 3936x2624 optical-black border (32,16 -> 3872x2592)
    let cx0 = (rawInfo.cropX & ~1);
    let cy0 = (rawInfo.cropY & ~1);
    let fw = ((rawInfo.cropW > 0 ? Math.min(rawInfo.cropW, rawInfo.w - cx0) : rawInfo.w) & ~1);
    let fh = ((rawInfo.cropH > 0 ? Math.min(rawInfo.cropH, rawInfo.h - cy0) : rawInfo.h) & ~1);
    if (rawInfo.cropW === 0 && rawInfo.w === 3936 && rawInfo.h === 2624) {
      cx0 = 32; cy0 = 16; fw = 3872; fh = 2592;
    }
    let u16;
    if (rawInfo.comp === 65535) {
      u16 = decodePentaxPef(bytes, rawInfo.stripOff, rawInfo.stripBytes, rawInfo.w, rawInfo.h, rawInfo.pefHuff, cx0, cy0, fw, fh);
    } else if (rawInfo.bps === 12) {
      u16 = new Uint16Array(fw * fh);
      const stride = (rawInfo.w * 3) >> 1;
      for (let y = 0; y < fh; y++) {
        const sRow = rawInfo.stripOff + (cy0 + y) * stride, dRow = y * fw;
        for (let x = 0; x < fw; x += 2) {
          const sx = cx0 + x;
          const o = sRow + (sx >> 1) * 3, b0 = bytes[o], b1 = bytes[o + 1], b2 = bytes[o + 2];
          u16[dRow + x] = (b0 << 4) | (b1 >> 4); u16[dRow + x + 1] = ((b1 & 0x0f) << 8) | b2;
        }
      }
    } else {
      u16 = new Uint16Array(fw * fh);
      for (let y = 0; y < fh; y++) for (let x = 0; x < fw; x++) u16[y * fw + x] = dv.getUint16(rawInfo.stripOff + ((cy0 + y) * rawInfo.w + (cx0 + x)) * 2, le) & 0x0fff;
    }
    baseWbR = rawInfo.wbR; baseWbB = rawInfo.wbB;
    $("slWbR").value = rawInfo.wbR; $("slWbB").value = rawInfo.wbB;
    syncFixedLabels();
    fullRawState = { u16, w: fw, h: fh, name: fileName }; zoom11 = false;
    loadFullRawIntoWasm();
  }

  /* ---- Export (.K10 binary and .LUA recipe) ---- */
  function downloadBlob(blob, filename) {
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = filename; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
  function fat83Name(name, ext) {
    return `${(name || "RECIPE").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8) || "RECIPE"}.${ext}`;
  }

  /* Build the exact K10F v3 byte buffer that WASM just executed + FAT 8.3 filename */
  function buildK10Export() {
    if (!lastCompiledK10) renderPipeline(false);
    const activeFilms = pipeInstances.filter((x) => x.type === "film" && x.on);
    const pr = activeFilms.length ? findPresetById(activeFilms[0].p.presetId) : (activePreset || db.presets[0]);
    const BW_TAGS = ["", "Y8", "O21", "R25", "G11", "B47"];
    const bwIdx = activeFilms.reduce((acc, x) => ((x.p.bwFilter | 0) > 0 ? (x.p.bwFilter | 0) : acc), 0);
    const fnameBase = (bwIdx >= 1 && bwIdx <= 5) ? `${pr.name.replace(/[^A-Za-z0-9]/g, "").slice(0, 5)}${BW_TAGS[bwIdx]}` : pr.name;
    return { bytes: lastCompiledK10, filename: fat83Name(fnameBase, "K10") };
  }

  function exportK10Binary() {
    const { bytes, filename } = buildK10Export();
    downloadBlob(new Blob([bytes], { type: "application/octet-stream" }), filename);
  }

  /* Run any dropped .K10 binary directly through prime_isp_exec_k10 for round-trip parity verification */
  function runExternalK10(buf, fileName) {
    const bytes = new Uint8Array(buf);
    if (bytes.length < 64 || bytes[0] !== 0x4b || bytes[1] !== 0x31 || bytes[2] !== 0x30 || bytes[3] !== 0x46) {
      alert("Not a valid K10F v3 binary recipe.");
      return;
    }
    const t0 = performance.now();
    activeRgbaCache = execK10Bytes(bytes, 0);
    lastCompiledK10 = bytes;
    const dt = performance.now() - t0;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const opCount = dv.getUint16(16, false);
    const nameRaw = new TextDecoder().decode(bytes.subarray(32, 64)).replace(/\0.*$/, "") || fileName;
    compositeViewport();
    drawHistogram();
    $("tagRight").textContent = `${nameRaw} (.K10)`;
    $("botStock").textContent = `${nameRaw} (direct .K10)`;
    $("botEngine").textContent = `K10F v3 · ${(bytes.byteLength / 1024).toFixed(1)} KB · ${opCount} ops · ${dt.toFixed(1)} ms`;
  }

  /* Expose debug/parity handle for automated verification */
  window.__K10_FILMLAB__ = {
    getLastK10: () => lastCompiledK10,
    execRawK10: (u8) => execK10Bytes(u8),
    getActiveRgba: () => activeRgbaCache,
  };

  function buildLuaExport() {
    const activeFilms = pipeInstances.filter((x) => x.type === "film" && x.on);
    const pr = activeFilms.length ? findPresetById(activeFilms[0].p.presetId) : (activePreset || db.presets[0]);
    const activeSteps = pipeInstances.filter((x) => x.on).map((inst) => {
      const kv = Object.entries(inst.p).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join(", ");
      return `    { type = ${JSON.stringify(inst.type)}, ${kv} },`;
    });
    const filename = fat83Name(pr.name, "LUA");
    const text = [
      `-- K10D Film Lab Multi-Instance Recipe — C:\\RECIPES\\${filename}`,
      `return {`,
      `  name = ${JSON.stringify(pr.name)},`,
      `  exposure = { ev = ${(parseInt($("slExp").value, 10) / 10).toFixed(1)}, wb_r = ${$("slWbR").value}, wb_b = ${$("slWbB").value} },`,
      `  filmic = { en = ${filmicPower}, white_ev = ${(parseInt($("slFilmicWhite").value, 10) / 10).toFixed(1)}, black_ev = ${(parseInt($("slFilmicBlack").value, 10) / 10).toFixed(1)}, contrast = ${(parseInt($("slFilmicContrast").value, 10) / 100).toFixed(2)}, latitude = ${$("slFilmicLat").value}, balance = ${$("slFilmicBal").value}, desat_0xb000 = ${$("slFilmicDesat").value}, chroma = "no" },`,
      `  pipeline = {`,
      ...activeSteps,
      `  },`,
      `}`,
    ].join("\n") + "\n";
    return { text, filename };
  }

  function exportLuaRecipe() {
    const { text, filename } = buildLuaExport();
    downloadBlob(new Blob([text], { type: "text/plain" }), filename);
  }

  /* ---- Pentax K10D USB Camera Link (WebSerial on Desktop + WebUSB on Android Chromium) ---- */
  const K10D_VID = 0x0a17, K10D_PID = 0x006e;
  const K10D_USB_IF_COMM = 0, K10D_USB_IF_DATA = 1, K10D_EP_IN = 1, K10D_EP_OUT = 2;

  class K10DLink {
    constructor() {
      this.mode = null;      // "WebSerial" | "WebUSB"
      this.port = null;      // SerialPort
      this.reader = null;
      this.writer = null;
      this.usbDev = null;    // USBDevice
      this.connected = false;
      this.bodyId = "";
      this.chunks = [];
      this.headOff = 0;
      this.queued = 0;
      this.waiters = [];
      this.lockTail = Promise.resolve();
      this.onDisconnect = null;
      this._enc = new TextEncoder();
      this._dec = new TextDecoder("utf-8", { fatal: false });
      this._boundUsbDisc = (ev) => { if (ev.device && ev.device === this.usbDev) this._handleDrop(); };
      this._boundSerDisc = (ev) => { if (ev.target && ev.target === this.port) this._handleDrop(); };
    }

    static detectSupport() {
      if (!window.isSecureContext) {
        return { ok: false, reason: "USB camera link requires HTTPS (or localhost)." };
      }
      const ua = (typeof navigator !== "undefined" && navigator.userAgent) ? navigator.userAgent : "";
      const isAndroid = /\bAndroid\b/i.test(ua);
      const hasSerial = !!(navigator && navigator.serial);
      const hasUsb = !!(navigator && navigator.usb);
      // On Android Chrome, navigator.serial is exposed for Bluetooth RFCOMM only (not wired USB CDC),
      // so Android must prefer WebUSB whenever navigator.usb is available.
      if (isAndroid && hasUsb) return { ok: true, mode: "WebUSB", altMode: hasSerial ? "WebSerial" : null };
      if (hasSerial) return { ok: true, mode: "WebSerial", altMode: hasUsb ? "WebUSB" : null };
      if (hasUsb) return { ok: true, mode: "WebUSB", altMode: null };
      return {
        ok: false,
        reason: "This browser has neither WebSerial (desktop Chromium / Firefox 151+) nor WebUSB (Android Chromium). Safari and iOS do not support USB camera connections.",
      };
    }

    _pushChunk(u8) {
      if (!u8 || !u8.byteLength) return;
      this.chunks.push(u8);
      this.queued += u8.byteLength;
      while (this.waiters.length) this.waiters.shift().resolve();
    }

    _failWaiters(err) {
      while (this.waiters.length) this.waiters.shift().reject(err);
    }

    _handleDrop() {
      if (!this.connected) return;
      this.connected = false;
      this._failWaiters(new Error("Camera disconnected"));
      this._cleanupHandles();
      if (this.onDisconnect) this.onDisconnect();
    }

    async _cleanupHandles() {
      const r = this.reader, w = this.writer, p = this.port, u = this.usbDev;
      this.reader = this.writer = this.port = this.usbDev = null;
      this.mode = null; this.bodyId = "";
      this.chunks = []; this.headOff = 0; this.queued = 0;
      try { if (navigator.usb) navigator.usb.removeEventListener("disconnect", this._boundUsbDisc); } catch (_) {}
      try { if (navigator.serial) navigator.serial.removeEventListener("disconnect", this._boundSerDisc); } catch (_) {}
      try { if (r) { await r.cancel(); r.releaseLock(); } } catch (_) {}
      try { if (w) { w.releaseLock(); } } catch (_) {}
      try { if (p) { await p.close(); } } catch (_) {}
      try {
        if (u && u.opened) {
          try { await u.releaseInterface(K10D_USB_IF_DATA); } catch (_) {}
          try { await u.releaseInterface(K10D_USB_IF_COMM); } catch (_) {}
          await u.close();
        }
      } catch (_) {}
    }

    async connect(preferredMode = null) {
      const sup = K10DLink.detectSupport();
      if (!sup.ok) throw new Error(sup.reason);
      await this.disconnect();
      this.chunks = []; this.headOff = 0; this.queued = 0;

      const useMode = preferredMode || sup.mode;
      if (useMode === "WebSerial" && navigator.serial) {
        const port = await navigator.serial.requestPort({
          filters: [{ usbVendorId: K10D_VID, usbProductId: K10D_PID }],
        });
        await port.open({ baudRate: 115200, bufferSize: 65536 });
        this.mode = "WebSerial";
        this.port = port;
        this.writer = port.writable.getWriter();
        this.reader = port.readable.getReader();
        this.connected = true;
        navigator.serial.addEventListener("disconnect", this._boundSerDisc);
        this._pumpSerial();
      } else {
        const dev = await navigator.usb.requestDevice({
          filters: [{ vendorId: K10D_VID, productId: K10D_PID }],
        });
        await dev.open();
        if (dev.configuration === null) await dev.selectConfiguration(1);
        /* Claim CDC-Data interface 1 (EP1 IN 0x81, EP2 OUT 0x02); best-effort CDC-Comm IF0 setup */
        try {
          await dev.claimInterface(K10D_USB_IF_COMM);
          const lineCoding = new Uint8Array([0x00, 0xc2, 0x01, 0x00, 0x00, 0x00, 0x08]); /* 115200 8N1 */
          await dev.controlTransferOut({ requestType: "class", recipient: "interface", request: 0x20, value: 0, index: 0 }, lineCoding);
          await dev.controlTransferOut({ requestType: "class", recipient: "interface", request: 0x22, value: 3, index: 0 });
        } catch (_) { /* Android or firmware works on IF1 even without IF0 control transfers */ }
        await dev.claimInterface(K10D_USB_IF_DATA);
        this.mode = "WebUSB";
        this.usbDev = dev;
        this.connected = true;
        navigator.usb.addEventListener("disconnect", this._boundUsbDisc);
        this._pumpUsb();
      }
      return this.mode;
    }

    async disconnect() {
      this.connected = false;
      this._failWaiters(new Error("Disconnected"));
      await this._cleanupHandles();
    }

    async _pumpSerial() {
      const reader = this.reader;
      try {
        while (this.connected && reader === this.reader) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value && value.byteLength) this._pushChunk(value);
        }
      } catch (_) { /* drop */ }
      if (reader === this.reader) this._handleDrop();
    }

    async _pumpUsb() {
      const dev = this.usbDev;
      try {
        while (this.connected && dev === this.usbDev) {
          const res = await dev.transferIn(K10D_EP_IN, 16384);
          if (res.status === "stall") { await dev.clearHalt("in", K10D_EP_IN); continue; }
          if (res.status !== "ok") break;
          if (res.data && res.data.byteLength) {
            this._pushChunk(new Uint8Array(res.data.buffer, res.data.byteOffset, res.data.byteLength).slice());
          }
        }
      } catch (_) { /* drop */ }
      if (dev === this.usbDev) this._handleDrop();
    }

    _waitData(timeoutMs) {
      if (!this.connected) return Promise.reject(new Error("Not connected"));
      return new Promise((resolve, reject) => {
        const w = { resolve: null, reject: null };
        const timer = setTimeout(() => {
          const idx = this.waiters.indexOf(w);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(new Error("Camera timeout"));
        }, timeoutMs);
        w.resolve = () => { clearTimeout(timer); resolve(); };
        w.reject = (e) => { clearTimeout(timer); reject(e); };
        this.waiters.push(w);
      });
    }

    drain() {
      this.chunks = []; this.headOff = 0; this.queued = 0;
    }

    async writeRaw(bytes) {
      if (!this.connected) throw new Error("Not connected");
      const u8 = (bytes instanceof Uint8Array) ? bytes : new Uint8Array(bytes);
      if (this.mode === "WebSerial") {
        const CHUNK = 16384;
        for (let off = 0; off < u8.byteLength; off += CHUNK) {
          await this.writer.write(u8.subarray(off, Math.min(u8.byteLength, off + CHUNK)));
        }
      } else {
        const CHUNK = 16384;
        for (let off = 0; off < u8.byteLength; off += CHUNK) {
          const res = await this.usbDev.transferOut(K10D_EP_OUT, u8.subarray(off, Math.min(u8.byteLength, off + CHUNK)));
          if (res.status !== "ok") throw new Error(`USB write failed (${res.status})`);
        }
      }
    }

    async writeLine(line) {
      await this.writeRaw(this._enc.encode(line + "\n"));
    }

    async readLine(timeoutMs = 10000) {
      const lineBytes = [];
      for (;;) {
        while (this.chunks.length) {
          const c = this.chunks[0];
          const nl = c.indexOf(10, this.headOff);
          if (nl >= 0) {
            const slice = c.subarray(this.headOff, nl + 1);
            lineBytes.push(slice);
            this.queued -= slice.byteLength;
            this.headOff = nl + 1;
            if (this.headOff >= c.byteLength) { this.chunks.shift(); this.headOff = 0; }
            const total = lineBytes.reduce((a, b) => a + b.byteLength, 0);
            const merged = new Uint8Array(total);
            let p = 0;
            for (const s of lineBytes) { merged.set(s, p); p += s.byteLength; }
            return this._dec.decode(merged).replace(/\r?\n$/, "");
          }
          const rest = this.headOff ? c.subarray(this.headOff) : c;
          lineBytes.push(rest);
          this.queued -= rest.byteLength;
          this.chunks.shift();
          this.headOff = 0;
        }
        await this._waitData(timeoutMs);
      }
    }

    async readExact(nbytes, onProgress, timeoutMs = 15000) {
      const out = new Uint8Array(nbytes);
      let got = 0;
      const t0 = performance.now();
      let lastReport = 0;
      while (got < nbytes) {
        if (!this.chunks.length) await this._waitData(timeoutMs);
        while (this.chunks.length && got < nbytes) {
          const c = this.chunks[0];
          const avail = c.byteLength - this.headOff;
          const take = Math.min(avail, nbytes - got);
          out.set(c.subarray(this.headOff, this.headOff + take), got);
          got += take;
          this.queued -= take;
          this.headOff += take;
          if (this.headOff >= c.byteLength) { this.chunks.shift(); this.headOff = 0; }
        }
        if (onProgress && (got === nbytes || got - lastReport >= 65536)) {
          lastReport = got;
          const dt = Math.max(0.001, (performance.now() - t0) / 1000);
          onProgress(got, nbytes, (got / 1024) / dt);
        }
      }
      return out;
    }

    withLock(fn) {
      const p = this.lockTail.then(fn, fn);
      this.lockTail = p.then(() => {}, () => {});
      return p;
    }

    cmdSingle(line, timeoutMs = 10000) {
      return this.withLock(async () => {
        this.drain();
        await this.writeLine(line);
        return await this.readLine(timeoutMs);
      });
    }

    cmdLs(dir) {
      return this.withLock(async () => {
        this.drain();
        await this.writeLine(`!ls ${dir}`);
        const hdr = await this.readLine(10000);
        if (!hdr.startsWith("OK ")) throw new Error(hdr || "ERR: !ls failed");
        const entries = [];
        for (;;) {
          const ln = await this.readLine(10000);
          if (ln === "END") break;
          const mDir = /^<DIR>\s+(.+)$/.exec(ln);
          if (mDir) { entries.push({ name: mDir[1].trim(), size: 0, isDir: true }); continue; }
          const mFile = /^\s*(\d+)\s+(.+)$/.exec(ln);
          if (mFile) entries.push({ name: mFile[2].trim(), size: parseInt(mFile[1], 10) || 0, isDir: false });
        }
        return entries;
      });
    }

    cmdPull(sdPath, onProgress) {
      return this.withLock(async () => {
        this.drain();
        await this.writeLine(`!pull ${sdPath}`);
        const hdr = await this.readLine(15000);
        if (!hdr.startsWith("OK ")) throw new Error(hdr || "ERR: !pull failed");
        const nbytes = parseInt(hdr.split(/\s+/)[1], 10);
        if (!Number.isFinite(nbytes) || nbytes <= 0) throw new Error(`Invalid !pull size: ${hdr}`);
        const data = await this.readExact(nbytes, onProgress, 15000);
        await this.readLine(5000); // trailing \r\n
        const end = (await this.readLine(5000)).trim();
        if (end !== "END") throw new Error(`Expected END after !pull, got: ${end}`);
        return data;
      });
    }

    cmdPut(sdPath, bytes, onProgress, reloadAfter = true) {
      return this.withLock(async () => {
        this.drain();
        const u8 = (bytes instanceof Uint8Array) ? bytes : new Uint8Array(bytes);
        await this.writeLine(`!put ${sdPath} ${u8.byteLength}`);
        const ready = await this.readLine(10000);
        if (!ready.startsWith("READY ")) throw new Error(ready || "ERR: !put rejected");
        const CHUNK = 16384;
        const t0 = performance.now();
        for (let off = 0; off < u8.byteLength; off += CHUNK) {
          const end = Math.min(u8.byteLength, off + CHUNK);
          await this.writeRaw(u8.subarray(off, end));
          if (onProgress) {
            const dt = Math.max(0.001, (performance.now() - t0) / 1000);
            onProgress(end, u8.byteLength, (end / 1024) / dt);
          }
        }
        const done = await this.readLine(15000);
        if (!done.startsWith("OK:")) throw new Error(done || "ERR: !put write failed");
        let reloadResp = "";
        if (reloadAfter) {
          await this.writeLine("!reload");
          reloadResp = await this.readLine(10000);
        }
        return { done, reloadResp };
      });
    }

    cmdPullRange(sdPath, offset, length) {
      return this.withLock(async () => {
        this.drain();
        await this.writeLine(`!pullrange ${sdPath} ${offset} ${length}`);
        const hdr = await this.readLine(10000);
        if (!hdr.startsWith("OK ")) throw new Error(hdr || "ERR: !pullrange failed");
        const nbytes = parseInt(hdr.split(/\s+/)[1], 10);
        if (!Number.isFinite(nbytes) || nbytes < 0) throw new Error(`Invalid !pullrange size: ${hdr}`);
        const data = nbytes > 0 ? await this.readExact(nbytes, null, 15000) : new Uint8Array(0);
        await this.readLine(5000); // trailing \r\n
        const end = (await this.readLine(5000)).trim();
        if (end !== "END") throw new Error(`Expected END after !pullrange, got: ${end}`);
        return data;
      });
    }

    cmdGenThumb(rawSdPath, thmSdPath) {
      const esc = (s) => s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
      const lua = `local rok=cam.prime_load_raw('${esc(rawSdPath)}'); if not rok then print('THM_ERR'); return end; if cam.lab_embed_raw_thumb then local ok,n=cam.lab_embed_raw_thumb('${esc(rawSdPath)}'); print(ok and ('THM_EMBED '..tostring(n or 0)) or 'THM_ERR') else if cam.mkdir then cam.mkdir('C:\\\\PENTH4X'); cam.mkdir('C:\\\\PENTH4X\\\\THM') end; local ok=cam.lab_save_raw_thumb('${esc(thmSdPath)}'); print(ok and 'THM_OK' or 'THM_ERR') end`;
      return this.cmdSingle(lua, 15000);
    }

    cmdConsole(line) {
      return this.withLock(async () => {
        this.drain();
        const trimmed = line.trim();
        await this.writeLine(trimmed);
        if (trimmed === "!diag") {
          const out = [];
          for (;;) {
            const ln = await this.readLine(10000);
            out.push(ln);
            if (ln === "=== END DIAG ===") break;
          }
          return out.join("\n");
        }
        if (trimmed === "!ls" || trimmed.startsWith("!ls ")) {
          const hdr = await this.readLine(10000);
          if (!hdr.startsWith("OK ")) return hdr;
          const out = [hdr];
          for (;;) {
            const ln = await this.readLine(10000);
            out.push(ln);
            if (ln === "END") break;
          }
          return out.join("\n");
        }
        if (trimmed === "!help") {
          const out = [await this.readLine(10000)];
          for (;;) {
            try { out.push(await this.readLine(200)); } catch (_) { break; }
          }
          return out.join("\n");
        }
        return await this.readLine(15000);
      });
    }
  }

  const k10dLink = new K10DLink();
  window.__K10_FILMLAB__.link = k10dLink;

  function wireK10dLinkUI() {
    const modal = $("k10dModal");
    const notice = $("k10dNotice");
    const badge = $("k10dBadge");
    const dot = $("k10dDot"), dlgDot = $("k10dDlgDot"), btnLbl = $("k10dBtnLbl");
    const btnConn = $("btnK10dConnect"), btnDisc = $("btnK10dDisconnect");
    const dirIn = $("k10dDirInput"), fileList = $("k10dFileList"), btnRawOnly = $("btnK10dRawOnly");
    const btnGenThumbs = $("btnK10dGenThumbs");
    const selInfo = $("k10dSelInfo"), btnOpenSel = $("btnK10dOpenSel"), btnDlSel = $("btnK10dDownloadSel");
    const progWrap = $("k10dProgWrap"), progLbl = $("k10dProgLbl"), progStats = $("k10dProgStats"), progFill = $("k10dProgFill");
    const conLog = $("k10dConsoleLog"), conIn = $("k10dConsoleIn");
    const sendStatus = $("k10dSendStatus");

    let rawOnly = true;
    let lastDirEntries = [];
    let selectedFile = null; // { fullPath, name, size, card }
    let cachedThmSet = new Set(); // uppercase filenames in C:\PENTH4X\THM (e.g. "IMGP8813.JPG")
    let pullRangeSupported = true;
    const thumbUrlCache = new Map(); // fullPath -> objectURL
    const noEmbeddedThumbSet = new Set(); // RAWs verified via !pullrange to have no embedded thumb yet
    let thumbGen = 0; // bump to abort any in-flight thumbnail loop immediately
    let thumbObs = null;
    const thumbQueue = [];
    let thumbWorkerActive = false;
    const cmdHist = [];
    let histPos = 0;

    function revokeThumbCache() {
      for (const u of thumbUrlCache.values()) { try { URL.revokeObjectURL(u); } catch (_) {} }
      thumbUrlCache.clear();
      cachedThmSet.clear();
      noEmbeddedThumbSet.clear();
      pullRangeSupported = true;
    }

    /* Parse TIFF (MM/II) IFD0/IFD1/SubIFD/Pentax MakerNote for an embedded JPEG preview.
     * Returns { off, len } if found inside or referenced by hdr, { needIfdAt } if IFD1 is beyond hdr, or null. */
    function findEmbeddedJpegInTiff(u8, baseOff = 0) {
      if (!u8 || u8.byteLength < 16) return null;
      const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
      const sig = dv.getUint16(0, false);
      const le = sig === 0x4949;
      if (!le && sig !== 0x4d4d) return null;
      if (dv.getUint16(2, le) !== 42) return null;
      let best = null;
      let needIfdAt = 0;
      const consider = (off, len) => {
        if (off > 0 && len >= 256 && len <= 2097152) {
          // Prefer crisp contact-sheet thumbs (<= 131072 B: pick largest in range so 640x480 beats tiny 160x120);
          // if all previews exceed 131072 B (e.g. 688 KB 1824x1216 IFD1 previews), pick the smallest to save USB time.
          if (!best) {
            best = { off: baseOff + off, len };
          } else if (len <= 131072) {
            if (best.len > 131072 || len > best.len) best = { off: baseOff + off, len };
          } else if (best.len > 131072 && len < best.len) {
            best = { off: baseOff + off, len };
          }
        }
      };
      const scanIfd = (ifdOff, depth) => {
        if (depth > 3 || ifdOff < 8 || ifdOff + 2 > u8.byteLength) return 0;
        const cnt = dv.getUint16(ifdOff, le);
        if (ifdOff + 2 + cnt * 12 + 4 > u8.byteLength) return 0;
        let jOff = 0, jLen = 0, sOff = 0, sLen = 0, comp = 0, exifOff = 0;
        const subIfds = [];
        for (let i = 0; i < cnt; i++) {
          const e = ifdOff + 2 + i * 12;
          const tag = dv.getUint16(e, le), typ = dv.getUint16(e + 2, le), n = dv.getUint32(e + 4, le);
          const v32 = (typ === 3 && n === 1) ? dv.getUint16(e + 8, le) : dv.getUint32(e + 8, le);
          if (tag === 0x0103) comp = v32;
          else if (tag === 0x0201) jOff = v32;
          else if (tag === 0x0202) jLen = v32;
          else if (tag === 0x0111 && n === 1) sOff = v32;
          else if (tag === 0x0117 && n === 1) sLen = v32;
          else if (tag === 0x8769) exifOff = v32;
          else if (tag === 0x014a) {
            if (n === 1) subIfds.push(v32);
            else if (v32 + n * 4 <= u8.byteLength) {
              for (let k = 0; k < Math.min(n, 4); k++) subIfds.push(dv.getUint32(v32 + k * 4, le));
            }
          }
        }
        if (jOff && jLen) consider(jOff, jLen);
        if ((comp === 6 || comp === 7) && sOff && sLen) consider(sOff, sLen);
        for (const so of subIfds) scanIfd(so, depth + 1);
        // Check Pentax MakerNote inside ExifIFD for PreviewImageLength(0x0003) / PreviewImageStart(0x0004)
        // (0x0002 is PreviewImageSize WxH, NOT byte length — verified against K10D stock exif_makernote_visitor.c)
        if (exifOff >= 8 && exifOff + 2 <= u8.byteLength) {
          const ec = dv.getUint16(exifOff, le);
          if (exifOff + 2 + ec * 12 <= u8.byteLength) {
            for (let i = 0; i < ec; i++) {
              const e = exifOff + 2 + i * 12;
              if (dv.getUint16(e, le) === 0x927c) {
                const mo = dv.getUint32(e + 8, le), mlen = dv.getUint32(e + 4, le);
                if (mo > 0 && mo + 12 <= u8.byteLength) {
                  let mIfd = 0, mLe = le, mBase = 0;
                  if (u8[mo] === 0x41 && u8[mo + 1] === 0x4f && u8[mo + 2] === 0x43 && u8[mo + 3] === 0) {
                    mLe = (u8[mo + 4] === 0x49 && u8[mo + 5] === 0x49); mIfd = mo + 6; mBase = 0;
                  } else if (u8[mo] === 0x50 && u8[mo + 1] === 0x45 && u8[mo + 2] === 0x4e && u8[mo + 3] === 0x54) {
                    mLe = (u8[mo + 8] === 0x49 && u8[mo + 9] === 0x49); mIfd = mo + 10; mBase = mo;
                  }
                  if (mIfd && mIfd + 2 <= u8.byteLength && mlen >= 16) {
                    const mc = dv.getUint16(mIfd, mLe);
                    let pOff = 0, pLen = 0;
                    for (let j = 0; j < mc && mIfd + 2 + (j + 1) * 12 <= u8.byteLength; j++) {
                      const me = mIfd + 2 + j * 12;
                      const mt = dv.getUint16(me, mLe), mv = dv.getUint32(me + 8, mLe);
                      if (mt === 0x0003) pLen = mv;
                      else if (mt === 0x0004) pOff = mBase + mv;
                    }
                    if (pOff && pLen) consider(pOff, pLen);
                  }
                }
              }
            }
          }
        }
        return dv.getUint32(ifdOff + 2 + cnt * 12, le);
      };
      let cur = dv.getUint32(4, le);
      for (let step = 0; step < 4 && cur > 0; step++) {
        if (cur + 2 > u8.byteLength) { if (!best && !needIfdAt) needIfdAt = cur; break; }
        cur = scanIfd(cur, 0);
      }
      if (best) return best;
      if (needIfdAt) return { needIfdAt, le };
      return null;
    }

    async function pullEmbeddedThumb(sdPath, fileName) {
      if (!pullRangeSupported) return null;
      const ext = (fileName.split(".").pop() || "").toLowerCase();
      const hdrLen = (ext === "jpg" || ext === "jpeg") ? 65536 : 16384;
      let hdr;
      try {
        hdr = await k10dLink.cmdPullRange(sdPath, 0, hdrLen);
      } catch (e) {
        if (e && /unexpected symbol|syntax|unknown command/i.test(e.message || "")) pullRangeSupported = false;
        return null;
      }
      if (!hdr || hdr.byteLength < 16) return null;
      if (ext === "jpg" || ext === "jpeg") {
        // Parse EXIF APP1 (FF E1 "Exif\0\0") for IFD1 embedded JPEG thumbnail
        if (hdr[0] === 0xff && hdr[1] === 0xd8) {
          let pos = 2;
          while (pos + 4 < hdr.byteLength && hdr[pos] === 0xff) {
            const mk = hdr[pos + 1];
            if (mk === 0xda || mk === 0xd9) break;
            const segLen = (hdr[pos + 2] << 8) | hdr[pos + 3];
            if (mk === 0xe1 && pos + 10 < hdr.byteLength &&
                hdr[pos + 4] === 0x45 && hdr[pos + 5] === 0x78 && hdr[pos + 6] === 0x69 && hdr[pos + 7] === 0x66) {
              const tiffStart = pos + 10;
              const tiffEnd = Math.min(hdr.byteLength, pos + 2 + segLen);
              const found = findEmbeddedJpegInTiff(hdr.subarray(tiffStart, tiffEnd), tiffStart);
              if (found && found.off && found.len) {
                if (found.off + found.len <= hdr.byteLength) {
                  const sl = hdr.subarray(found.off, found.off + found.len);
                  if (sl[0] === 0xff && sl[1] === 0xd8) return sl;
                } else {
                  const jb = await k10dLink.cmdPullRange(sdPath, found.off, found.len);
                  if (jb && jb.byteLength >= 128 && jb[0] === 0xff && jb[1] === 0xd8) return jb;
                }
              }
            }
            pos += 2 + Math.max(2, segLen);
          }
        }
        return null;
      }
      // TIFF-based RAW (.DNG / .PEF): check IFD0/IFD1/SubIFD/MakerNote
      let found = findEmbeddedJpegInTiff(hdr, 0);
      if (found && found.needIfdAt) {
        // EOF IFD1 (non-PentH4X TIFF): fetch 256 B of IFD1 and read tags 0x0201 / 0x0202
        const ifdBytes = await k10dLink.cmdPullRange(sdPath, found.needIfdAt, 256);
        if (ifdBytes && ifdBytes.byteLength >= 26) {
          const idv = new DataView(ifdBytes.buffer, ifdBytes.byteOffset, ifdBytes.byteLength);
          const le = found.le;
          const cnt = idv.getUint16(0, le);
          let jOff = 0, jLen = 0;
          for (let i = 0; i < cnt && 2 + (i + 1) * 12 <= ifdBytes.byteLength; i++) {
            const e = 2 + i * 12, tag = idv.getUint16(e, le), v = idv.getUint32(e + 8, le);
            if (tag === 0x0201) jOff = v; else if (tag === 0x0202) jLen = v;
          }
          found = (jOff > 0 && jLen >= 256 && jLen <= 2097152) ? { off: jOff, len: jLen } : null;
        } else {
          found = null;
        }
      }
      if (!found || !found.off || !found.len) return null;
      if (found.off + found.len <= hdr.byteLength) {
        const sl = hdr.subarray(found.off, found.off + found.len);
        return (sl[0] === 0xff && sl[1] === 0xd8) ? sl : null;
      }
      const jb = await k10dLink.cmdPullRange(sdPath, found.off, found.len);
      return (jb && jb.byteLength >= 128 && jb[0] === 0xff && jb[1] === 0xd8) ? jb : null;
    }

    function cancelThumbWork() {
      thumbGen++;
      thumbQueue.length = 0;
      if (thumbObs) { thumbObs.disconnect(); thumbObs = null; }
    }

    function thmNameFor(fileName) {
      const m = /^(.+)\.[^.]+$/.exec(fileName || "");
      return m ? `${m[1].toUpperCase()}.JPG` : "";
    }

    function findThumbSource(curDir, item) {
      const ext = (item.name.split(".").pop() || "").toLowerCase();
      if (ext === "jpg" || ext === "jpeg") {
        // Pull small JPEGs directly (avoid pulling multi-MB full JPEGs just for a contact sheet)
        return item.size > 0 && item.size <= 350000 ? `${curDir}\\${item.name}` : null;
      }
      if (ext === "dng" || ext === "pef") {
        const tn = thmNameFor(item.name);
        if (tn && cachedThmSet.has(tn)) return `C:\\PENTH4X\\THM\\${tn}`;
      }
      return null;
    }

    async function pumpThumbQueue(gen) {
      if (thumbWorkerActive) return;
      thumbWorkerActive = true;
      try {
        while (thumbQueue.length && gen === thumbGen && k10dLink.connected && modal.classList.contains("open")) {
          const job = thumbQueue.shift();
          if (!job || !job.img.isConnected) continue;
          const cached = thumbUrlCache.get(job.key);
          if (cached) {
            job.img.src = cached;
            job.img.classList.add("loaded");
            if (job.ph) job.ph.style.display = "none";
            continue;
          }
          try {
            let bytes = null;
            let pullPath = job.thmPath;
            if (pullPath) {
              bytes = await k10dLink.cmdPull(pullPath, null);
            } else if (job.tryEmbedded && pullRangeSupported && !noEmbeddedThumbSet.has(job.key)) {
              bytes = await pullEmbeddedThumb(job.key, job.name);
              if (gen !== thumbGen || !k10dLink.connected) break;
              if (!bytes && job.isRaw && pullRangeSupported) {
                noEmbeddedThumbSet.add(job.key);
                updateGenThumbsBtn();
              }
            }
            if (!bytes && job.allowGen && job.isRaw) {
              const tn = thmNameFor(job.name);
              const targetThm = tn ? `C:\\PENTH4X\\THM\\${tn}` : "";
              if (job.ph) job.ph.textContent = "embedding...";
              const resp = await k10dLink.cmdGenThumb(job.key, targetThm);
              if (gen !== thumbGen || !k10dLink.connected) break;
              if (resp && resp.includes("THM_EMBED")) {
                noEmbeddedThumbSet.delete(job.key);
                bytes = await pullEmbeddedThumb(job.key, job.name);
              } else if (resp && resp.includes("THM_OK") && targetThm) {
                cachedThmSet.add(tn);
                bytes = await k10dLink.cmdPull(targetThm, null);
              } else {
                if (job.ph) job.ph.textContent = "no preview";
                continue;
              }
            }
            if (!bytes || gen !== thumbGen) {
              if (job.ph && job.ph.isConnected && !job.img.classList.contains("loaded")) {
                job.ph.textContent = job.isRaw ? `${job.extLabel} · no thumb` : job.extLabel;
              }
              continue;
            }
            const url = URL.createObjectURL(new Blob([bytes], { type: "image/jpeg" }));
            thumbUrlCache.set(job.key, url);
            if (job.img.isConnected) {
              job.img.src = url;
              job.img.classList.add("loaded");
              if (job.ph) job.ph.style.display = "none";
            }
            updateGenThumbsBtn();
          } catch (_) {
            if (job.ph && job.ph.isConnected && !job.img.classList.contains("loaded")) {
              job.ph.textContent = job.extLabel;
            }
          }
        }
      } finally {
        thumbWorkerActive = false;
      }
    }

    function enqueueThumb(job, gen) {
      if (gen !== thumbGen || !k10dLink.connected) return;
      if (thumbUrlCache.has(job.key)) {
        job.img.src = thumbUrlCache.get(job.key);
        job.img.classList.add("loaded");
        if (job.ph) job.ph.style.display = "none";
        return;
      }
      thumbQueue.push(job);
      pumpThumbQueue(gen);
    }

    function showNotice(msg, isErr = false) {
      if (!msg) { notice.classList.remove("show", "err"); notice.textContent = ""; return; }
      notice.textContent = msg;
      notice.classList.toggle("err", !!isErr);
      notice.classList.add("show");
    }

    function setSendStatus(msg, cls = "") {
      sendStatus.textContent = msg || "";
      sendStatus.className = "k10d-send-status" + (cls ? " " + cls : "");
    }

    function syncConnUI(busy = false) {
      const on = k10dLink.connected;
      dot.className = "k10d-dot" + (busy ? " busy" : (on ? " on" : ""));
      dlgDot.className = dot.className;
      btnConn.style.display = on ? "none" : "";
      btnDisc.style.display = on ? "" : "none";
      if (on) {
        const tag = k10dLink.bodyId ? `${k10dLink.mode} · ${k10dLink.bodyId}` : k10dLink.mode;
        badge.textContent = tag;
        btnLbl.textContent = k10dLink.bodyId ? `K10D ${k10dLink.bodyId}` : `K10D (${k10dLink.mode})`;
      } else {
        badge.textContent = "disconnected";
        btnLbl.textContent = "connect K10D";
      }
    }

    function appendConsole(text) {
      conLog.textContent += (conLog.textContent ? "\n" : "") + text;
      conLog.scrollTop = conLog.scrollHeight;
    }

    function formatBytes(n) {
      if (n >= 1048576) return `${(n / 1048576).toFixed(2)} MB`;
      if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
      return `${n} B`;
    }

    function setSelection(sel) {
      if (selectedFile && selectedFile.card) selectedFile.card.classList.remove("selected");
      selectedFile = sel || null;
      if (selectedFile && selectedFile.card) selectedFile.card.classList.add("selected");
      if (selectedFile) {
        const ln = selectedFile.name.toLowerCase();
        const canOpen = ln.endsWith(".dng") || ln.endsWith(".pef") || ln.endsWith(".raw") || ln.endsWith(".k10");
        selInfo.innerHTML = `<strong>${selectedFile.name}</strong> · ${formatBytes(selectedFile.size)}`;
        btnOpenSel.disabled = !canOpen;
        btnDlSel.disabled = false;
      } else {
        selInfo.textContent = k10dLink.connected ? "Tap a shot to select it (double-click to open)" : "Not connected";
        btnOpenSel.disabled = true;
        btnDlSel.disabled = true;
      }
    }

    function updateGenThumbsBtn() {
      const curDir = (dirIn.value || "C:\\").replace(/[\\/]+$/, "") || "C:";
      let missing = 0;
      for (const it of lastDirEntries) {
        if (it.isDir) continue;
        const ext = (it.name.split(".").pop() || "").toUpperCase();
        if (ext !== "DNG" && ext !== "PEF") continue;
        const fullPath = `${curDir}\\${it.name}`;
        if (thumbUrlCache.has(fullPath)) continue;
        if (findThumbSource(curDir, it)) continue;
        if (noEmbeddedThumbSet.has(fullPath) || !pullRangeSupported || (it.size > 0 && it.size <= 15495000)) missing++;
      }
      btnGenThumbs.style.display = missing > 0 ? "" : "none";
      if (missing > 0) btnGenThumbs.textContent = `embed thumbs (${missing})`;
    }

    function renderFileList(generateMissing = false) {
      cancelThumbWork();
      setSelection(null);
      const myGen = thumbGen;
      fileList.innerHTML = "";
      if (!k10dLink.connected) {
        const d = document.createElement("div");
        d.className = "k10d-file-empty";
        d.textContent = "Connect a Pentax K10D running PentH4X custom firmware (USB 0x0A17:0x006E) to browse and pull RAW shots straight into Film Lab.";
        fileList.appendChild(d);
        return;
      }
      const curDir = (dirIn.value || "C:\\").replace(/[\\/]+$/, "") || "C:";
      const dirs = lastDirEntries.filter((e) => e.isDir).sort((a, b) => a.name.localeCompare(b.name));
      const files = lastDirEntries.filter((e) => {
        if (e.isDir) return false;
        if (!rawOnly) return true;
        const ln = e.name.toLowerCase();
        return ln.endsWith(".dng") || ln.endsWith(".pef") || ln.endsWith(".raw");
      }).sort((a, b) => b.name.localeCompare(a.name));

      if (curDir.length > 2 || dirs.length) {
        const dirBar = document.createElement("div");
        dirBar.className = "k10d-dirs";
        if (curDir.length > 2) {
          const up = document.createElement("div");
          up.className = "k10d-dir-pill";
          up.textContent = "↩ ..";
          up.onclick = () => {
            const idx = curDir.lastIndexOf("\\");
            dirIn.value = idx > 2 ? curDir.slice(0, idx) : "C:\\";
            refreshDir();
          };
          dirBar.appendChild(up);
        }
        for (const it of dirs) {
          const pill = document.createElement("div");
          pill.className = "k10d-dir-pill";
          pill.textContent = `📁 ${it.name}`;
          pill.onclick = () => { dirIn.value = `${curDir}\\${it.name}`; refreshDir(); };
          dirBar.appendChild(pill);
        }
        fileList.appendChild(dirBar);
      }

      if (!files.length) {
        const d = document.createElement("div");
        d.className = "k10d-file-empty";
        d.textContent = rawOnly ? `No .DNG / .PEF files in ${curDir} (toggle "RAW only" to see all files).` : `Folder ${curDir} is empty.`;
        fileList.appendChild(d);
        return;
      }

      const grid = document.createElement("div");
      grid.className = "k10d-grid";
      const jobMap = new WeakMap();
      if (typeof IntersectionObserver !== "undefined") {
        thumbObs = new IntersectionObserver((entries) => {
          for (const ent of entries) {
            if (!ent.isIntersecting) continue;
            const job = jobMap.get(ent.target);
            if (job) {
              thumbObs.unobserve(ent.target);
              enqueueThumb(job, myGen);
            }
          }
        }, { root: fileList, rootMargin: "120px" });
      }

      for (const it of files) {
        const fullPath = `${curDir}\\${it.name}`;
        const ext = (it.name.split(".").pop() || "").toUpperCase();
        const isRaw = (ext === "DNG" || ext === "PEF");
        const isJpg = (ext === "JPG" || ext === "JPEG");
        const thmPath = findThumbSource(curDir, it);
        const tryEmbedded = !thmPath && pullRangeSupported && (isRaw || isJpg) && !noEmbeddedThumbSet.has(fullPath);

        const card = document.createElement("div");
        card.className = "k10d-card";
        card.title = `${fullPath} (${formatBytes(it.size)})`;

        const tbox = document.createElement("div");
        tbox.className = "k10d-thumb-box";
        const img = document.createElement("img");
        img.alt = it.name;
        const ph = document.createElement("span");
        ph.className = "k10d-thumb-ph";
        ph.textContent = (thmPath || tryEmbedded || thumbUrlCache.has(fullPath)) ? "loading..." : (isRaw ? `${ext} · no thumb` : ext);
        const badgeEl = document.createElement("span");
        badgeEl.className = "k10d-thumb-ext" + (isRaw ? " raw" : "");
        badgeEl.textContent = ext || "FILE";
        tbox.appendChild(img);
        tbox.appendChild(ph);
        tbox.appendChild(badgeEl);

        const meta = document.createElement("div");
        meta.className = "k10d-card-meta";
        const nm = document.createElement("span");
        nm.className = "k10d-card-name";
        nm.textContent = it.name;
        const sz = document.createElement("span");
        sz.className = "k10d-card-sz";
        sz.textContent = formatBytes(it.size);
        meta.appendChild(nm);
        meta.appendChild(sz);

        card.appendChild(tbox);
        card.appendChild(meta);
        card.onclick = () => setSelection({ fullPath, name: it.name, size: it.size, card });
        card.ondblclick = () => {
          setSelection({ fullPath, name: it.name, size: it.size, card });
          pullAndOpen(fullPath, it.name, false);
        };
        grid.appendChild(card);

        if (thumbUrlCache.has(fullPath)) {
          img.src = thumbUrlCache.get(fullPath);
          img.classList.add("loaded");
          ph.style.display = "none";
        } else if (thmPath || tryEmbedded || (generateMissing && isRaw)) {
          const job = { key: fullPath, name: it.name, thmPath, tryEmbedded, isRaw, allowGen: generateMissing && isRaw, img, ph, extLabel: ext };
          if (thumbObs) { jobMap.set(card, job); thumbObs.observe(card); }
          else enqueueThumb(job, myGen);
        }
      }
      fileList.appendChild(grid);
      updateGenThumbsBtn();
    }

    async function refreshDir() {
      if (!k10dLink.connected) return;
      cancelThumbWork();
      const dir = (dirIn.value || "C:\\DCIM\\100PENTX").trim();
      showNotice("");
      syncConnUI(true);
      try {
        lastDirEntries = await k10dLink.cmdLs(dir);
        // Also index cached PentH4X RAW thumbnails in C:\PENTH4X\THM (~5 ms, 1 round-trip)
        cachedThmSet.clear();
        try {
          const thms = await k10dLink.cmdLs("C:\\PENTH4X\\THM");
          for (const t of thms) {
            if (!t.isDir && t.size > 0) cachedThmSet.add(t.name.toUpperCase());
          }
        } catch (_) { /* THM folder may not exist yet */ }
        renderFileList(false);
      } catch (e) {
        showNotice(`!ls ${dir} failed: ${e.message}`, true);
      } finally {
        syncConnUI(false);
      }
    }

    async function pullAndOpen(sdPath, fileName, saveOnly = false) {
      cancelThumbWork();
      const ln = fileName.toLowerCase();
      if (!saveOnly && !ln.endsWith(".dng") && !ln.endsWith(".pef") && !ln.endsWith(".raw") && !ln.endsWith(".k10")) {
        showNotice(`Film Lab opens .DNG, .PEF, .RAW, or .K10 files (use "save file" to download ${fileName}).`, false);
        return;
      }
      showNotice("");
      progWrap.classList.add("show");
      progLbl.textContent = `${saveOnly ? "Downloading" : "Pulling"} ${fileName}...`;
      progStats.textContent = "0%";
      progFill.style.width = "0%";
      syncConnUI(true);
      try {
        const bytes = await k10dLink.cmdPull(sdPath, (got, total, kbps) => {
          const pct = Math.min(100, (got * 100) / total);
          progFill.style.width = `${pct.toFixed(1)}%`;
          progStats.textContent = `${formatBytes(got)} / ${formatBytes(total)} · ${(kbps / 1024).toFixed(2)} MB/s`;
        });
        if (saveOnly) {
          progLbl.textContent = `Saved ${fileName}`;
          downloadBlob(new Blob([bytes], { type: "application/octet-stream" }), fileName);
        } else {
          progLbl.textContent = `Loaded ${fileName}`;
          const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
          if (ln.endsWith(".k10")) runExternalK10(buf, fileName);
          else loadDngOrRaw(buf, fileName);
          modal.classList.remove("open");
        }
      } catch (e) {
        showNotice(`!pull ${sdPath} failed: ${e.message}`, true);
      } finally {
        syncConnUI(false);
        setTimeout(() => progWrap.classList.remove("show"), 1200);
      }
    }

    async function doConnect() {
      showNotice("");
      const sup = K10DLink.detectSupport();
      if (!sup.ok) { showNotice(sup.reason, true); return false; }
      try {
        const mode = await k10dLink.connect();
        syncConnUI(true);
        let infoLine = "";
        try {
          infoLine = await k10dLink.cmdSingle("!info", 5000);
          const m = /body=([0-9A-Fa-f]+)/.exec(infoLine);
          if (m) k10dLink.bodyId = m[1];
        } catch (_) {}
        appendConsole(`[connected via ${mode}] ${infoLine || "K10D PentH4X"}`);
        syncConnUI(false);
        await refreshDir();
        return true;
      } catch (e) {
        if (e && e.name === "NotFoundError") {
          showNotice("No K10D selected. Make sure the camera is powered on in PentH4X CDC-ACM mode (0x0A17:0x006E).", false);
        } else {
          showNotice(`Connection failed: ${e.message || e}`, true);
        }
        syncConnUI(false);
        return false;
      }
    }

    async function sendRecipeToCamera(kind) {
      if (!k10dLink.connected) {
        const ok = await doConnect();
        if (!ok) { modal.classList.add("open"); return; }
      }
      const isK10 = (kind === "k10");
      const exp = isK10 ? buildK10Export() : buildLuaExport();
      const bytes = isK10 ? exp.bytes : new TextEncoder().encode(exp.text);
      const sdPath = `C:\\RECIPES\\${exp.filename}`;
      setSendStatus(`sending ${exp.filename}...`);
      syncConnUI(true);
      try {
        const { done, reloadResp } = await k10dLink.cmdPut(sdPath, bytes, (sent, tot) => {
          setSendStatus(`sending ${exp.filename} (${Math.round((sent * 100) / tot)}%)`);
        }, true);
        setSendStatus(`sent ${sdPath} + !reload`, "ok");
        appendConsole(`> !put ${sdPath} ${bytes.byteLength}\n${done}\n> !reload\n${reloadResp}`);
      } catch (e) {
        setSendStatus(`send failed: ${e.message}`, "err");
        showNotice(`Failed to send ${sdPath}: ${e.message}`, true);
      } finally {
        syncConnUI(false);
      }
    }

    async function runConsoleCommand(raw) {
      const cmd = (raw || "").trim();
      if (!cmd) return;
      if (!k10dLink.connected) { showNotice("Connect the K10D first.", true); return; }
      cmdHist.push(cmd); histPos = cmdHist.length;
      appendConsole(`k10d> ${cmd}`);
      syncConnUI(true);
      try {
        const out = await k10dLink.cmdConsole(cmd);
        appendConsole(out);
      } catch (e) {
        appendConsole(`ERR: ${e.message}`);
      } finally {
        syncConnUI(false);
      }
    }

    k10dLink.onDisconnect = () => {
      cancelThumbWork();
      revokeThumbCache();
      syncConnUI(false);
      renderFileList(false);
      appendConsole("[camera disconnected]");
    };

    $("btnK10dLink").onclick = () => {
      modal.classList.add("open");
      const sup = K10DLink.detectSupport();
      if (!sup.ok) showNotice(sup.reason, true);
      else if (k10dLink.connected && !lastDirEntries.length) refreshDir();
      else if (k10dLink.connected) renderFileList(false);
    };
    $("btnK10dClose").onclick = () => { cancelThumbWork(); modal.classList.remove("open"); };
    modal.addEventListener("click", (e) => { if (e.target === modal) { cancelThumbWork(); modal.classList.remove("open"); } });
    btnConn.onclick = doConnect;
    btnDisc.onclick = async () => { cancelThumbWork(); revokeThumbCache(); await k10dLink.disconnect(); syncConnUI(false); renderFileList(false); };
    $("btnK10dRefresh").onclick = refreshDir;
    btnGenThumbs.onclick = () => renderFileList(true);
    btnOpenSel.onclick = () => { if (selectedFile) pullAndOpen(selectedFile.fullPath, selectedFile.name, false); };
    btnDlSel.onclick = () => { if (selectedFile) pullAndOpen(selectedFile.fullPath, selectedFile.name, true); };
    dirIn.addEventListener("keydown", (e) => { if (e.key === "Enter") refreshDir(); });
    btnRawOnly.onclick = () => { rawOnly = !rawOnly; btnRawOnly.classList.toggle("active", rawOnly); renderFileList(false); };

    $("k10dTabs").addEventListener("click", (e) => {
      const tab = e.target.dataset && e.target.dataset.ktab;
      if (!tab) return;
      for (const el of $("k10dTabs").children) el.classList.toggle("active", el.dataset.ktab === tab);
      $("k10dPaneImport").classList.toggle("active", tab === "import");
      $("k10dPaneConsole").classList.toggle("active", tab === "console");
      if (tab === "console") conIn.focus();
    });

    $("btnK10dSendCmd").onclick = () => { const v = conIn.value; conIn.value = ""; runConsoleCommand(v); };
    conIn.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { const v = conIn.value; conIn.value = ""; runConsoleCommand(v); }
      else if (e.key === "ArrowUp" && histPos > 0) { e.preventDefault(); conIn.value = cmdHist[--histPos]; }
      else if (e.key === "ArrowDown") { e.preventDefault(); histPos = Math.min(cmdHist.length, histPos + 1); conIn.value = cmdHist[histPos] || ""; }
    });
    $("k10dChips").addEventListener("click", (e) => {
      if (e.target.id === "btnK10dClearLog") { conLog.textContent = ""; return; }
      const c = e.target.dataset && e.target.dataset.cmd;
      if (c) runConsoleCommand(c);
    });

    $("btnSendK10").onclick = () => sendRecipeToCamera("k10");
    $("btnSendLua").onclick = () => sendRecipeToCamera("lua");
    syncConnUI(false);
  }

  /* ---- Interactive Histograms & Fixed Module Wiring ---- */
  function wireInteractiveHistograms() {
    const box = $("scopeBox"), hint = $("histZoneHint");
    let hDrag = null;
    const getHistZone = (e) => {
      const r = box.getBoundingClientRect(), frac = (e.clientX - r.left) / Math.max(1, r.width);
      return frac < 0.25 ? "black" : (frac > 0.75 ? "white" : "exp");
    };
    const updateHistHint = (zone) => {
      if (zone === "black") hint.textContent = `black point: ${(parseInt($("slFilmicBlack").value, 10) / 10).toFixed(1)} EV`;
      else if (zone === "white") hint.textContent = `white point: +${(parseInt($("slFilmicWhite").value, 10) / 10).toFixed(1)} EV`;
      else hint.textContent = `exposure: ${(parseInt($("slExp").value, 10) / 10).toFixed(1)} EV`;
    };
    box.addEventListener("pointermove", (e) => {
      if (hDrag) {
        const dx = e.clientX - hDrag.x0, dy = e.clientY - hDrag.y0;
        if (!hDrag.active) {
          if (hDrag.touch) {
            if (Math.abs(dy) > 6 && Math.abs(dy) >= Math.abs(dx)) { hDrag = null; box.classList.remove("dragging"); return; }
            if (Math.abs(dx) <= 10 || Math.abs(dx) <= Math.abs(dy) * 1.4) return;
            hDrag.active = true;
            box.classList.add("dragging");
            try { box.setPointerCapture(e.pointerId); } catch (_) {}
          } else {
            if (Math.hypot(dx, dy) < 3) return;
            hDrag.active = true;
          }
        }
        if (hDrag.zone === "black") {
          $("slFilmicBlack").value = String(Math.max(-120, Math.min(-20, Math.round(hDrag.v0 + dx * 0.35))));
          if (!filmicPower) { filmicPower = true; syncFilmicPowerUI(); }
          syncFixedLabels(); updateHistHint("black"); renderPipeline(false);
        } else if (hDrag.zone === "white") {
          $("slFilmicWhite").value = String(Math.max(10, Math.min(80, Math.round(hDrag.v0 - dx * 0.28))));
          if (!filmicPower) { filmicPower = true; syncFilmicPowerUI(); }
          syncFixedLabels(); updateHistHint("white"); renderPipeline(false);
        } else {
          $("slExp").value = String(Math.max(-20, Math.min(20, Math.round(hDrag.v0 + dx * 0.18))));
          syncFixedLabels(); updateHistHint("exp"); renderPipeline(true);
        }
        return;
      }
      const z = getHistZone(e);
      if (histHoverZone !== z) { histHoverZone = z; drawHistogram(); }
      updateHistHint(z);
    });
    box.addEventListener("pointerdown", (e) => {
      const z = getHistZone(e); histHoverZone = z;
      const isTouch = e.pointerType === "touch";
      const v0 = z === "black" ? parseInt($("slFilmicBlack").value, 10) : (z === "white" ? parseInt($("slFilmicWhite").value, 10) : parseInt($("slExp").value, 10));
      hDrag = { zone: z, touch: isTouch, active: false, x0: e.clientX, y0: e.clientY, v0 };
      if (!isTouch) { box.classList.add("dragging"); try { box.setPointerCapture(e.pointerId); } catch (_) {} }
      updateHistHint(z); drawHistogram();
    });
    box.addEventListener("pointerup", () => { hDrag = null; box.classList.remove("dragging"); });
    box.addEventListener("pointercancel", () => { hDrag = null; box.classList.remove("dragging"); });
    box.addEventListener("pointerleave", () => { if (!hDrag) { histHoverZone = null; drawHistogram(); } });
    box.addEventListener("dblclick", (e) => {
      const z = getHistZone(e);
      if (z === "black") $("slFilmicBlack").value = "-72";
      else if (z === "white") $("slFilmicWhite").value = "28";
      else $("slExp").value = "0";
      syncFixedLabels(); updateHistHint(z); renderPipeline(z === "exp");
    });

    const fc = $("filmicCanvas");
    let fDrag = null;
    const getFZone = (e) => {
      const r = fc.getBoundingClientRect(), frac = (e.clientX - r.left) / Math.max(1, r.width);
      return frac < 0.33 ? "black" : (frac > 0.67 ? "white" : "mid");
    };
    const redrawF = () => { const fp = computeFilmicParams(); drawFilmicGraph(fp, fp.hnStart); };
    fc.addEventListener("pointermove", (e) => {
      if (fDrag) {
        const dx = e.clientX - fDrag.x0, dy = e.clientY - fDrag.y0;
        if (!fDrag.active) {
          if (fDrag.touch) {
            if (Math.abs(dy) > 6 && Math.abs(dy) >= Math.abs(dx)) { fDrag = null; return; }
            if (Math.abs(dx) <= 10 || Math.abs(dx) <= Math.abs(dy) * 1.4) return;
            fDrag.active = true;
            try { fc.setPointerCapture(e.pointerId); } catch (_) {}
          } else {
            if (Math.hypot(dx, dy) < 3) return;
            fDrag.active = true;
          }
        }
        if (!filmicPower) { filmicPower = true; syncFilmicPowerUI(); }
        if (fDrag.zone === "black") $("slFilmicBlack").value = String(Math.max(-120, Math.min(-20, Math.round(fDrag.b0 + dx * 0.35))));
        else if (fDrag.zone === "white") $("slFilmicWhite").value = String(Math.max(10, Math.min(80, Math.round(fDrag.w0 - dx * 0.28))));
        else {
          $("slFilmicContrast").value = String(Math.max(80, Math.min(220, Math.round(fDrag.c0 - dy * 0.65))));
          $("slFilmicBal").value = String(Math.max(-50, Math.min(50, Math.round(fDrag.bal0 + dx * 0.35))));
        }
        syncFixedLabels(); renderPipeline(false); return;
      }
      const z = getFZone(e);
      if (filmicHoverZone !== z) { filmicHoverZone = z; fc.style.cursor = z === "mid" ? "move" : "ew-resize"; redrawF(); }
    });
    fc.addEventListener("pointerdown", (e) => {
      const z = getFZone(e); filmicHoverZone = z;
      const isTouch = e.pointerType === "touch";
      fDrag = { zone: z, touch: isTouch, active: false, x0: e.clientX, y0: e.clientY, b0: parseInt($("slFilmicBlack").value, 10), w0: parseInt($("slFilmicWhite").value, 10), c0: parseInt($("slFilmicContrast").value, 10), bal0: parseInt($("slFilmicBal").value, 10) };
      if (!isTouch) { try { fc.setPointerCapture(e.pointerId); } catch (_) {} }
      redrawF();
    });
    fc.addEventListener("pointerup", () => { fDrag = null; });
    fc.addEventListener("pointercancel", () => { fDrag = null; });
    fc.addEventListener("pointerleave", () => { if (!fDrag) { filmicHoverZone = null; redrawF(); } });
    fc.addEventListener("dblclick", () => { $("btnFilmicAuto").click(); });

    /* Guard all .bauhaus range sliders inside #modStack against accidental activation during vertical touch scrolling */
    const modStack = $("modStack");
    let tSl = null;
    const guardTimers = new WeakMap();
    const clearTouchGuard = (inp) => {
      const tm = guardTimers.get(inp);
      if (tm) { clearTimeout(tm); guardTimers.delete(inp); }
      delete inp.dataset.touchGuard;
      delete inp.dataset.origVal;
    };
    const swallowGuardedEvent = (e) => {
      const el = e.target;
      if (el && el.dataset && el.dataset.touchGuard === "1") {
        if (el.dataset.origVal !== undefined) el.value = el.dataset.origVal;
        e.stopImmediatePropagation();
      }
    };
    modStack.addEventListener("input", swallowGuardedEvent, true);
    modStack.addEventListener("change", swallowGuardedEvent, true);
    const setRangeFromClientX = (inp, clientX) => {
      const r = inp.getBoundingClientRect();
      const frac = Math.max(0, Math.min(1, (clientX - r.left) / Math.max(1, r.width)));
      const mn = parseFloat(inp.min), mx = parseFloat(inp.max), st = parseFloat(inp.step) || 1;
      const raw = mn + frac * (mx - mn);
      const val = Math.max(mn, Math.min(mx, Math.round((raw - mn) / st) * st + mn));
      if (String(val) !== inp.value) {
        inp.value = String(val);
        inp.dispatchEvent(new Event("input", { bubbles: true }));
      }
    };
    modStack.addEventListener("pointerdown", (e) => {
      if (e.pointerType !== "touch") return;
      const inp = e.target && e.target.tagName === "INPUT" && e.target.type === "range" ? e.target : null;
      if (!inp || !inp.closest(".bauhaus")) return;
      const prevTimer = guardTimers.get(inp);
      if (prevTimer) { clearTimeout(prevTimer); guardTimers.delete(inp); }
      const origVal = inp.dataset.touchGuard === "1" && inp.dataset.origVal !== undefined ? inp.dataset.origVal : inp.value;
      inp.dataset.touchGuard = "1";
      inp.dataset.origVal = origVal;
      tSl = { inp, id: e.pointerId, origVal, x0: e.clientX, y0: e.clientY, locked: false, scrolled: false };
    }, true);
    document.addEventListener("pointermove", (e) => {
      if (!tSl || e.pointerId !== tSl.id) return;
      const dx = e.clientX - tSl.x0, dy = e.clientY - tSl.y0;
      if (tSl.scrolled) { tSl.inp.value = tSl.origVal; return; }
      if (!tSl.locked) {
        if (Math.abs(dy) > 6 && Math.abs(dy) >= Math.abs(dx)) {
          tSl.scrolled = true;
          tSl.inp.value = tSl.origVal;
          return;
        }
        if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) * 1.4) {
          tSl.locked = true;
          clearTouchGuard(tSl.inp);
          try { tSl.inp.setPointerCapture(e.pointerId); } catch (_) {}
          setRangeFromClientX(tSl.inp, e.clientX);
        }
        return;
      }
      setRangeFromClientX(tSl.inp, e.clientX);
    }, { passive: true });
    document.addEventListener("touchmove", (e) => {
      if (tSl && tSl.locked) e.preventDefault();
    }, { passive: false });
    const endTouchSlider = (e) => {
      if (!tSl || (e.pointerId !== undefined && e.pointerId !== tSl.id)) return;
      const { inp, origVal, locked } = tSl;
      tSl = null;
      if (!locked) {
        inp.value = origVal;
        const tm = setTimeout(() => {
          inp.value = origVal;
          clearTouchGuard(inp);
        }, 160);
        guardTimers.set(inp, tm);
      } else {
        clearTouchGuard(inp);
      }
    };
    document.addEventListener("pointerup", endTouchSlider, true);
    document.addEventListener("pointercancel", endTouchSlider, true);
  }

  function wireFixedModules() {
    for (const hdr of document.querySelectorAll("#modStack > .dt-mod > .dt-mod-hdr")) {
      hdr.addEventListener("click", (e) => {
        if (e.target.closest(".pwr-btn") || e.target.closest(".mod-reset")) return;
        const card = hdr.closest(".dt-mod");
        card.classList.toggle("collapsed");
        const ch = hdr.querySelector(".chev");
        if (ch) ch.textContent = card.classList.contains("collapsed") ? "▸" : "▾";
      });
    }
    $("pwrFilmic").addEventListener("click", (e) => {
      e.stopPropagation();
      filmicPower = !filmicPower;
      if (filmicPower) {
        const card = $("pwrFilmic").closest(".dt-mod");
        if (card && card.classList.contains("collapsed")) {
          card.classList.remove("collapsed");
          const ch = card.querySelector(".chev");
          if (ch) ch.textContent = "▾";
        }
      }
      syncFilmicPowerUI();
      renderPipeline(false);
    });
    for (const btn of document.querySelectorAll("#modStack > .dt-mod .mod-reset")) {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const m = btn.dataset.reset;
        if (m === "exposure") { $("slExp").value = 0; }
        else if (m === "wb") { $("slWbR").value = baseWbR; $("slWbB").value = baseWbB; }
        else if (m === "filmic") {
          $("slFilmicWhite").value = 28; $("slFilmicBlack").value = -72; $("slFilmicContrast").value = 112;
          $("slFilmicLat").value = 25; $("slFilmicBal").value = 0; $("slFilmicDesat").value = 25;
        }
        syncFixedLabels();
        renderPipeline(m === "exposure" || m === "wb");
      });
    }
    for (const box of document.querySelectorAll("#modStack > .dt-mod .bauhaus")) {
      box.addEventListener("dblclick", () => {
        const inp = box.querySelector("input[type=range]");
        if (inp && box.dataset.default !== undefined) { inp.value = box.dataset.default; inp.dispatchEvent(new Event("input")); }
      });
    }
    $("modTabs").addEventListener("click", (e) => {
      if (!e.target.dataset.group) return;
      currentModGroup = e.target.dataset.group;
      for (const t of $("modTabs").children) t.classList.toggle("active", t === e.target);
      applyModGroupFilter();
    });
  }

  function decodeBase64Bytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  async function decodeSampleRaw(sampleBuf, fallbackW, fallbackH) {
    /* Lossless same-color horizontal DPCM + split-byte zlib ("K10D" + u16 BE w + u16 BE h) */
    if (sampleBuf.length > 8 && sampleBuf[0] === 0x4b && sampleBuf[1] === 0x31 &&
        sampleBuf[2] === 0x30 && sampleBuf[3] === 0x44) {
      const dv = new DataView(sampleBuf.buffer, sampleBuf.byteOffset, sampleBuf.byteLength);
      const w = dv.getUint16(4, false), h = dv.getUint16(6, false);
      const ds = new DecompressionStream("deflate");
      const rawBytes = new Uint8Array(await new Response(new Blob([sampleBuf.subarray(8)]).stream().pipeThrough(ds)).arrayBuffer());
      const n = w * h;
      const u16 = new Uint16Array(n);
      for (let y = 0; y < h; y++) {
        const ro = y * w;
        for (let x = 0; x < w; x++) {
          const i = ro + x;
          const zz = rawBytes[i] | (rawBytes[n + i] << 8);
          const diff = (zz >>> 1) ^ -(zz & 1);
          u16[i] = x < 2 ? diff : (u16[i - 2] + diff);
        }
      }
      return { u16, w, h };
    }
    const tmpOff = wasm.prime_get_rgba_buf();
    new Uint8Array(wasm.memory.buffer, tmpOff, sampleBuf.length).set(sampleBuf);
    wasm.prime_unpack_bayer12_be(tmpOff, fallbackW, fallbackH, 0, 0, fallbackW, fallbackH, (fallbackW * 3) >> 1);
    const u16 = new Uint16Array(new Uint16Array(wasm.memory.buffer, wasm.prime_get_raw_buf(), fallbackW * fallbackH));
    return { u16, w: fallbackW, h: fallbackH };
  }

  async function init() {
    let wasmBytes, sampleBuf;
    if (window.__K10_INLINE__) {
      wasmBytes = decodeBase64Bytes(window.__K10_INLINE__.wasmB64);
      sampleBuf = decodeBase64Bytes(window.__K10_INLINE__.sampleB64);
      db = window.__K10_INLINE__.presets;
    } else {
      const [wasmResp, presetsResp, sampleResp] = await Promise.all([
        fetch("prime_isp.wasm"),
        fetch("presets_t3mujinpack.json"),
        fetch("sample_k10d_raw.bin"),
      ]);
      wasmBytes = new Uint8Array(await wasmResp.arrayBuffer());
      db = await presetsResp.json();
      sampleBuf = new Uint8Array(await sampleResp.arrayBuffer());
    }
    const { instance } = await WebAssembly.instantiate(wasmBytes);
    wasm = instance.exports;
    wasm.prime_reset_defaults();

    const sr = db.sample_raw;
    const decSample = await decodeSampleRaw(sampleBuf, sr.width, sr.height);
    fullRawState = { u16: decSample.u16, w: decSample.w, h: decSample.h, name: sr.name || "sample_k10d_raw.bin", isSample: true };
    imgName = fullRawState.name;
    zoom11 = false;
    stageRawIntoWasm(false);
    baseWbR = sr.wb_r; baseWbB = sr.wb_b;
    $("slWbR").value = sr.wb_r; $("slWbB").value = sr.wb_b;

    initDefaultStack();
    wireFixedModules();
    bindDynStackEvents();
    wireInteractiveHistograms();

    const fixedIds = [
      "slExp", "slWbR", "slWbB",
      "slFilmicWhite", "slFilmicBlack", "slFilmicContrast", "slFilmicLat", "slFilmicBal", "slFilmicDesat",
    ];
    for (const id of fixedIds) {
      $(id).addEventListener("input", (e) => {
        const el = e.target;
        if (el && el.dataset && el.dataset.touchGuard === "1") {
          if (el.dataset.origVal !== undefined) el.value = el.dataset.origVal;
          return;
        }
        if (id.startsWith("slFilmic")) {
          if (!filmicPower) { filmicPower = true; syncFilmicPowerUI(); }
        }
        syncFixedLabels();
        renderPipeline(id === "slExp" || id === "slWbR" || id === "slWbB");
      });
    }

    $("presetSearch").addEventListener("input", renderPresetList);
    $("catTabs").addEventListener("click", (e) => {
      if (!e.target.dataset.cat) return;
      currentCat = e.target.dataset.cat;
      for (const t of $("catTabs").children) t.classList.toggle("active", t === e.target);
      renderPresetList();
    });
    $("btnWipe").onclick = () => { splitWipe = !splitWipe; $("btnWipe").classList.toggle("active", splitWipe); compositeViewport(); };
    $("btnZoom11").onclick = () => { if (!fullRawState) return; zoom11 = !zoom11; loadFullRawIntoWasm(); };
    $("btnFilmicAuto").onclick = () => {
      if (!wasm || !wasm.prime_get_ev_hist_buf) return;
      const evHist = new Uint32Array(wasm.memory.buffer, wasm.prime_get_ev_hist_buf(), 4 * 256);
      let tot = 0; for (let b = 0; b < 256; b++) tot += evHist[b]; if (!tot) return;
      // Black point from luminance 0.5% percentile with generous -1.8 EV shadow cushion (never crushes blacks!)
      let accY = 0, bLo = 0;
      for (let b = 0; b < 256; b++) { accY += evHist[b]; if (accY < tot * 0.005) bLo = b; }
      // White point from peak R/G/B channel 99.8% percentile with +0.4 EV headroom (never clips saturated reds!)
      let bHi = 0;
      for (let ch = 1; ch <= 3; ch++) {
        let accC = 0, cHi = 0;
        for (let b = 0; b < 256; b++) { accC += evHist[ch * 256 + b]; if (accC <= tot * 0.998) cHi = b; }
        if (cHi > bHi) bHi = cHi;
      }
      const evLo = -12.0 + (bLo / 255.0) * 16.0;
      const evHi = -12.0 + (bHi / 255.0) * 16.0;
      $("slFilmicBlack").value = String(Math.max(-95, Math.min(-55, Math.round((evLo - 1.8) * 10))));
      $("slFilmicWhite").value = String(Math.max(25, Math.min(55, Math.round((evHi + 0.4) * 10))));
      filmicPower = true; syncFilmicPowerUI(); syncFixedLabels(); renderPipeline(false);
    };
    $("btnResetAll").onclick = () => {
      $("slExp").value = 0; $("slWbR").value = baseWbR; $("slWbB").value = baseWbB;
      initDefaultStack();
      applyPreset(db.presets[0]);
    };
    $("btnExportK10").onclick = exportK10Binary;
    $("btnExportLua").onclick = exportLuaRecipe;
    wireK10dLinkUI();
    $("btnSavePng").onclick = () => {
      const prev = splitWipe; splitWipe = false; compositeViewport();
      $("viewCanvas").toBlob((b) => downloadBlob(b, fat83Name((activePreset || db.presets[0]).name, "png")));
      splitWipe = prev; compositeViewport();
    };
    $("dngInput").onchange = (e) => { const f = e.target.files[0]; if (f) f.arrayBuffer().then((b) => loadDngOrRaw(b, f.name)); };

    const dz = $("dropZone"), ov = $("dropOverlay");
    dz.addEventListener("dragover", (e) => { e.preventDefault(); ov.classList.add("show"); });
    dz.addEventListener("dragleave", () => ov.classList.remove("show"));
    dz.addEventListener("drop", (e) => {
      e.preventDefault(); ov.classList.remove("show");
      const f = e.dataTransfer.files[0]; if (!f) return;
      const ln = f.name.toLowerCase();
      if (ln.endsWith(".dng") || ln.endsWith(".pef") || ln.endsWith(".raw")) f.arrayBuffer().then((b) => loadDngOrRaw(b, f.name));
      else if (ln.endsWith(".k10")) f.arrayBuffer().then((b) => runExternalK10(b, f.name));
    });

    const stage = $("canvasStage");
    const updateWipe = (ev) => {
      if (!splitWipe) return;
      const r = stage.getBoundingClientRect();
      wipeFrac = Math.max(0.02, Math.min(0.98, (ev.clientX - r.left) / r.width));
      compositeViewport();
    };
    stage.addEventListener("pointerdown", (e) => { draggingWipe = true; stage.setPointerCapture(e.pointerId); updateWipe(e); });
    stage.addEventListener("pointermove", (e) => { if (draggingWipe) updateWipe(e); });
    stage.addEventListener("pointerup",   () => { draggingWipe = false; });
    stage.addEventListener("pointercancel", () => { draggingWipe = false; });
    window.addEventListener("resize", fitCanvasToViewport);

    // Mobile bottom-dock tab bar hook (switching handled inline in index.html so it works immediately)
    window.__k10OnMobTab = (tab) => {
      requestAnimationFrame(() => {
        fitCanvasToViewport();
        if (tab === "scope") drawHistogram();
        if (tab === "edit") {
          const fp = computeFilmicParams();
          drawFilmicGraph(fp, fp.hnStart);
        }
      });
    };
    const mobReset = $("btnMobResetAll");
    if (mobReset) mobReset.onclick = () => $("btnResetAll").click();

    applyPreset(db.presets[0]);
  }

  init().catch((err) => {
    console.error(err);
    $("hdrMeta").textContent = "Load failed: " + err.message;
  });
})();
