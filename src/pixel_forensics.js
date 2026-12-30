/**
 * Local Deterministic Pixel Forensics & Smart ROI Enhancement Engine
 *
 * Runs 100% locally via `sharp` BEFORE and ALONGSIDE QVAC VisionPsy2-850M.
 * Solves two documented 850M VLM weaknesses:
 *   1. Glare hallucination (VisionPsy2 can set glare_detected=false while guessing digits under white flash)
 *   2. Overconfidence on blurred digits & missed bottom-margin footers on dense receipts/invoices
 *
 * Zero image bytes ever leave localhost.
 */

import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

function loadSharp() {
  try {
    return require("sharp");
  } catch {
    try {
      const parentReq = createRequire(path.resolve(__dirname, "../../package.json"));
      return parentReq("sharp");
    } catch {
      return null;
    }
  }
}

const sharp = loadSharp();

/**
 * Compute deterministic image quality telemetry across a 3x3 spatial grid:
 *  - Laplacian edge variance (sharpnessScore -> sharp | mild_blur | severe_blur)
 *  - Blown-out specular flash glare percentage & hotspot quadrant (luminance >= 245)
 *  - Contrast range & aspect/resolution metadata
 */
export async function analyzeImageForensics(imageBuffer) {
  const fallback = {
    available: false,
    width: null,
    height: null,
    byteSize: Buffer.isBuffer(imageBuffer) ? imageBuffer.length : 0,
    sharpnessScore: null,
    blurLevel: "unknown",
    glareDetected: false,
    glareHotspot: null,
    blownOutPct: 0,
    contrastStdDev: null,
  };
  if (!sharp || !Buffer.isBuffer(imageBuffer) || imageBuffer.length === 0) {
    return fallback;
  }

  let meta;
  let data;
  let info;
  try {
    meta = await sharp(imageBuffer).metadata();
    const targetW = Math.min(480, meta.width || 480);
    const out = await sharp(imageBuffer)
      .resize({ width: targetW, withoutEnlargement: true })
      .greyscale()
      .raw()
      .toBuffer({ resolveWithObject: true });
    data = out.data;
    info = out.info;
  } catch {
    return fallback;
  }

  const w = info.width;
  const h = info.height;
  const n = w * h;

  // 1. Global luminance mean, stddev & specular highlight (glare) stats across a 3x3 spatial grid
  let sum = 0;
  let sumSq = 0;
  let globalBlown = 0;
  let midTonePixels = 0;
  const gridTotal = new Array(9).fill(0);
  const gridBlown = new Array(9).fill(0);
  const gridSoftWhite = new Array(9).fill(0);

  for (let y = 0; y < h; y++) {
    const gy = Math.min(2, Math.floor((y / h) * 3));
    for (let x = 0; x < w; x++) {
      const gx = Math.min(2, Math.floor((x / w) * 3));
      const idx = gy * 3 + gx;
      const v = data[y * w + x];
      sum += v;
      sumSq += v * v;
      gridTotal[idx] += 1;
      if (v >= 250) {
        globalBlown += 1;
        gridBlown[idx] += 1;
      }
      if (v >= 242) gridSoftWhite[idx] += 1;
      if (v > 30 && v < 225) midTonePixels += 1;
    }
  }

  const mean = sum / Math.max(1, n);
  const variance = Math.max(0, sumSq / Math.max(1, n) - mean * mean);
  const stdDev = Math.sqrt(variance);

  // 2. Discrete 4-neighbor Laplacian variance (classic objective focus / blur measure)
  let lapSum = 0;
  let lapSqSum = 0;
  let lapCount = 0;
  for (let y = 1; y < h - 1; y++) {
    const rowOff = y * w;
    for (let x = 1; x < w - 1; x++) {
      const lap =
        4 * data[rowOff + x] -
        data[rowOff + x - 1] -
        data[rowOff + x + 1] -
        data[(y - 1) * w + x] -
        data[(y + 1) * w + x];
      lapSum += lap;
      lapSqSum += lap * lap;
      lapCount += 1;
    }
  }
  const lapMean = lapSum / Math.max(1, lapCount);
  const lapVariance = Math.max(0, lapSqSum / Math.max(1, lapCount) - lapMean * lapMean);
  const sharpnessScore = Number(Math.sqrt(lapVariance).toFixed(2));

  // Classify blur objectively
  let blurLevel = "sharp";
  if (sharpnessScore < 4.5) blurLevel = "severe_blur";
  else if (sharpnessScore < 13.5) blurLevel = "mild_blur";

  // 3. Localized specular glare detection:
  // A white background card has uniform white across ALL quadrants, whereas camera flash glare creates
  // a localized ultra-bright peak (v >= 250) concentrated in 1-3 quadrants while surrounding quadrants are dimmer!
  const regionNames = [
    "top-left", "top-center", "top-right",
    "middle-left", "center", "middle-right",
    "bottom-left", "bottom-center", "bottom-right",
  ];
  const cellPcts = gridBlown.map((cnt, i) => (cnt / Math.max(1, gridTotal[i])) * 100);
  const maxCellPct = Math.max(...cellPcts);
  const minCellPct = Math.min(...cellPcts);
  const maxCellIdx = cellPcts.indexOf(maxCellPct);
  const globalBlownPct = Number(((globalBlown / Math.max(1, n)) * 100).toFixed(2));

  // Localized glare signature: hotspot quadrant has >= 14% blown-out pixels,
  // image is NOT a plain uniformly white card (globalBlownPct < 35%), AND the hotspot
  // has >= 2.2x the image's average blown-out concentration!
  const concentrationRatio = Number((maxCellPct / Math.max(0.5, globalBlownPct)).toFixed(2));
  const localizedFlashGlare = maxCellPct >= 14 && globalBlownPct < 35 && concentrationRatio >= 2.2;

  return {
    available: true,
    width: meta.width || w,
    height: meta.height || h,
    byteSize: imageBuffer.length,
    sharpnessScore,
    blurLevel,
    glareDetected: localizedFlashGlare,
    glareHotspot: localizedFlashGlare ? regionNames[maxCellIdx] : null,
    blownOutPct: globalBlownPct,
    hotspotBlownPct: Number(maxCellPct.toFixed(1)),
    glareConcentrationRatio: concentrationRatio,
    contrastStdDev: Number(stdDev.toFixed(1)),
    midToneRatio: Number((midTonePixels / Math.max(1, n)).toFixed(3)),
  };
}

/**
 * Crop & enhance the bottom strip of an invoice or multi-account placard.
 * Directly solves the documented 850M limitation where dense pages drop bottom-edge footer details
 * (e.g. bank account numbers or @proxim handles printed near the bottom margin).
 */
export async function cropAndEnhanceFooterStrip(imageBuffer, { topFraction = 0.52 } = {}) {
  if (!sharp || !Buffer.isBuffer(imageBuffer)) return null;
  try {
    const meta = await sharp(imageBuffer).metadata();
    if (!meta.width || !meta.height) return null;
    const top = Math.max(0, Math.floor(meta.height * topFraction));
    const height = Math.max(32, meta.height - top);
    const buf = await sharp(imageBuffer)
      .extract({ left: 0, top, width: meta.width, height })
      .normalize()
      .sharpen({ sigma: 1.4 })
      .jpeg({ quality: 92 })
      .toBuffer();
    return { buffer: buf, mimeType: "image/jpeg", crop: { left: 0, top, width: meta.width, height } };
  } catch {
    return null;
  }
}

/**
 * Produce a contrast-normalized, de-hazed, sharpened full-frame enhancement for Pass 2
 * re-reading of blurred or fluorescent-glared counter placards.
 */
export async function enhanceForSecondPass(imageBuffer) {
  if (!sharp || !Buffer.isBuffer(imageBuffer)) return null;
  try {
    const meta = await sharp(imageBuffer).metadata();
    const buf = await sharp(imageBuffer)
      .normalize()
      .gamma(1.35)
      .sharpen({ sigma: 1.8, m1: 1.5, m2: 3.0 })
      .jpeg({ quality: 92 })
      .toBuffer();
    return {
      buffer: buf,
      mimeType: "image/jpeg",
      width: meta.width || null,
      height: meta.height || null,
    };
  } catch {
    return null;
  }
}
