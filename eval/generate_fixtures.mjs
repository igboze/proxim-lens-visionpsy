/**
 * Generates 6 realistic photographic-style Track 01 test fixtures (.jpg) into eval/fixtures/
 * covering every required scenario (sharp, multi-account, fluorescent glare + blur, severe
 * motion blur, handwritten supplier invoice with crossed-out total, and glared synthetic ID).
 *
 * Uses @napi-rs/canvas + sharp (resolved locally or from parent workspace) and contains
 * ZERO real personal information (100% synthetic names & demo numbers).
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.join(__dirname, "fixtures");
fs.mkdirSync(OUT_DIR, { recursive: true });

const require = createRequire(import.meta.url);
function loadDep(name) {
  try {
    return require(name);
  } catch {
    const parentReq = createRequire(path.resolve(__dirname, "../../package.json"));
    return parentReq(name);
  }
}

const { createCanvas } = loadDep("@napi-rs/canvas");
const sharp = loadDep("sharp");

async function saveCanvasJpg(canvas, filename, { blur = 0, quality = 88, resize = null } = {}) {
  const pngBuf = canvas.toBuffer("image/png");
  let img = sharp(pngBuf);
  if (resize) img = img.resize(resize.w, resize.h);
  if (blur > 0) img = img.blur(blur);
  const outPath = path.join(OUT_DIR, filename);
  await img.jpeg({ quality, mozjpeg: true }).toFile(outPath);
  return outPath;
}

function drawRoundedRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function drawGlareOverlay(ctx, cx, cy, r, alpha = 0.85) {
  const grad = ctx.createRadialGradient(cx, cy, r * 0.08, cx, cy, r);
  grad.addColorStop(0, `rgba(255, 255, 250, ${alpha})`);
  grad.addColorStop(0.45, `rgba(255, 255, 240, ${alpha * 0.65})`);
  grad.addColorStop(1, "rgba(255, 255, 255, 0)");
  ctx.fillStyle = grad;
  ctx.fillRect(cx - r, cy - r, r * 2, r * 2);
}

async function generateAll() {
  // ── 1. Sharp single-account OPay counter placard ───────────────────────────
  {
    const c = createCanvas(900, 620);
    const ctx = c.getContext("2d");
    // Wooden shop counter background
    ctx.fillStyle = "#5c4033";
    ctx.fillRect(0, 0, 900, 620);
    // White laminated placard
    drawRoundedRect(ctx, 85, 55, 730, 510, 24);
    ctx.fillStyle = "#ffffff";
    ctx.fill();
    ctx.lineWidth = 6;
    ctx.strokeStyle = "#00b875";
    ctx.stroke();

    // Header band
    drawRoundedRect(ctx, 85, 55, 730, 115, 24);
    ctx.fillStyle = "#00b875";
    ctx.fill();
    ctx.fillStyle = "#ffffff";
    ctx.font = "bold 42px Arial";
    ctx.textAlign = "center";
    ctx.fillText("MAMA TITI PHARMACY", 450, 115);
    ctx.font = "22px Arial";
    ctx.fillText("TRANSFER PAYMENT DETAILS", 450, 152);

    ctx.fillStyle = "#111827";
    ctx.font = "bold 34px Arial";
    ctx.fillText("BANK: OPay", 450, 250);

    ctx.fillStyle = "#002018";
    ctx.font = "bold 66px Courier New";
    ctx.fillText("0817 580 2032", 450, 345);

    ctx.fillStyle = "#374151";
    ctx.font = "bold 30px Arial";
    ctx.fillText("ACCOUNT NAME: MAMA TITI PHARMACY", 450, 425);

    ctx.fillStyle = "#0f766e";
    ctx.font = "bold 26px Arial";
    ctx.fillText("TOTAL DUE: NGN 4,500", 450, 505);

    await saveCanvasJpg(c, "01_sharp_opay_placard.jpg", { quality: 92 });
  }

  // ── 2. Crowded POS wall board with multiple bank accounts + @proxim handle ─
  {
    const c = createCanvas(960, 720);
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#e8ece9";
    ctx.fillRect(0, 0, 960, 720);

    drawRoundedRect(ctx, 40, 35, 880, 650, 18);
    ctx.fillStyle = "#ffffff";
    ctx.fill();
    ctx.strokeStyle = "#1f2937";
    ctx.lineWidth = 4;
    ctx.stroke();

    ctx.fillStyle = "#002018";
    ctx.font = "bold 40px Arial";
    ctx.textAlign = "center";
    ctx.fillText("VICTORIA ISLAND GADGETS", 480, 100);
    ctx.fillStyle = "#4b5563";
    ctx.font = "22px Arial";
    ctx.fillText("PAY INTO ANY OF OUR STORE ACCOUNTS BELOW", 480, 138);

    const rows = [
      { bank: "OPay", num: "8175802032", name: "VI GADGETS", color: "#00b875" },
      { bank: "GTBank", num: "0110000001", name: "VI GADGETS LTD", color: "#dd4f05" },
      { bank: "Moniepoint MFB", num: "8034567890", name: "VI GADGETS POS", color: "#1d4ed8" },
    ];
    rows.forEach((r, idx) => {
      const y = 175 + idx * 140;
      drawRoundedRect(ctx, 80, y, 800, 118, 14);
      ctx.fillStyle = "#f9fafb";
      ctx.fill();
      ctx.strokeStyle = r.color;
      ctx.lineWidth = 4;
      ctx.stroke();

      ctx.textAlign = "left";
      ctx.fillStyle = r.color;
      ctx.font = "bold 28px Arial";
      ctx.fillText(`${idx + 1}. ${r.bank}`, 110, y + 42);

      ctx.fillStyle = "#111827";
      ctx.font = "bold 44px Courier New";
      ctx.fillText(r.num, 110, y + 92);

      ctx.textAlign = "right";
      ctx.fillStyle = "#4b5563";
      ctx.font = "bold 22px Arial";
      ctx.fillText(r.name, 850, y + 72);
    });

    ctx.textAlign = "center";
    ctx.fillStyle = "#002018";
    ctx.font = "bold 28px Arial";
    ctx.fillText("OR PAY FREE ON PROXIM:  @vigadgets", 480, 642);

    await saveCanvasJpg(c, "02_multi_bank_board.jpg", { quality: 90 });
  }

  // ── 3. Blurry / fluorescent-glared GTBank placard (misprinted/damaged check digit) ──
  {
    const c = createCanvas(900, 600);
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#2d2a26";
    ctx.fillRect(0, 0, 900, 600);

    ctx.save();
    ctx.translate(450, 300);
    ctx.rotate(-0.04);
    ctx.translate(-450, -300);

    drawRoundedRect(ctx, 90, 70, 720, 460, 16);
    ctx.fillStyle = "#f4f1ea";
    ctx.fill();

    ctx.textAlign = "center";
    ctx.fillStyle = "#c2410c";
    ctx.font = "bold 40px Arial";
    ctx.fillText("KANO SPICE HUB", 450, 155);
    ctx.fillStyle = "#1f2937";
    ctx.font = "bold 32px Arial";
    ctx.fillText("GTBank Transfer Only", 450, 225);

    // Intentionally bad CBN check digit (0110000009 fails mod-10 for 058) + glare over tail
    ctx.font = "bold 62px Courier New";
    ctx.fillStyle = "#111827";
    ctx.fillText("0110000009", 450, 330);

    ctx.font = "bold 28px Arial";
    ctx.fillStyle = "#374151";
    ctx.fillText("ACCOUNT NAME: KANO SPICE HUB", 450, 415);
    ctx.fillText("AMOUNT: NGN 12,000", 450, 470);
    ctx.restore();

    // Heavy fluorescent glare patch directly across the trailing digits
    drawGlareOverlay(ctx, 590, 315, 190, 0.82);

    await saveCanvasJpg(c, "03_blurry_gtbank_glare.jpg", { blur: 2.6, quality: 65 });
  }

  // ── 4. Severely motion-blurred low-light night market photo (unreadable) ──
  {
    const c = createCanvas(800, 540);
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#1a1a1f";
    ctx.fillRect(0, 0, 800, 540);

    ctx.fillStyle = "#3f3f46";
    ctx.fillRect(140, 100, 520, 340);

    // Simulated multi-pass horizontal motion smear
    for (let dx = -36; dx <= 36; dx += 6) {
      ctx.fillStyle = "rgba(220,220,220,0.09)";
      ctx.font = "bold 38px Arial";
      ctx.textAlign = "center";
      ctx.fillText("NIGHT STALL POS", 400 + dx, 210);
      ctx.font = "bold 46px Courier New";
      ctx.fillText("8039481726", 400 + dx, 310);
    }

    await saveCanvasJpg(c, "04_severe_blur.jpg", { blur: 9.5, quality: 45 });
  }

  // ── 5. Messy handwritten-style supplier invoice with crossed-out total ─────
  {
    const c = createCanvas(880, 760);
    const ctx = c.getContext("2d");
    // Lined notebook paper
    ctx.fillStyle = "#fcfaf0";
    ctx.fillRect(0, 0, 880, 760);
    ctx.strokeStyle = "#dbeafe";
    ctx.lineWidth = 2;
    for (let y = 90; y < 740; y += 44) {
      ctx.beginPath();
      ctx.moveTo(40, y);
      ctx.lineTo(840, y);
      ctx.stroke();
    }
    ctx.strokeStyle = "#fca5a5";
    ctx.beginPath();
    ctx.moveTo(105, 30);
    ctx.lineTo(105, 740);
    ctx.stroke();

    ctx.fillStyle = "#1e3a8a";
    ctx.font = "italic bold 28px Georgia";
    ctx.textAlign = "left";
    ctx.fillText("ALHAJI MUSA WHOLESALE — INV #209", 125, 82);

    ctx.font = "italic 26px Georgia";
    ctx.fillText("1. Rice 50kg (x1) ................ NGN 35,000", 125, 170);
    ctx.fillText("2. Groundnut Oil 5L (x2 @ 8,500) .. NGN 17,000", 125, 258);

    // Crossed-out original total (52,000) and rewritten conflicting total (48,500)
    ctx.font = "italic bold 28px Georgia";
    ctx.fillText("TOTAL: NGN 52,000", 125, 385);
    ctx.strokeStyle = "#dc2626";
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(235, 376);
    ctx.lineTo(410, 372);
    ctx.moveTo(235, 366);
    ctx.lineTo(410, 385);
    ctx.stroke();

    ctx.fillStyle = "#b91c1c";
    ctx.font = "italic bold 30px Georgia";
    ctx.fillText("NGN 48,500 (corrected)", 430, 385);

    ctx.fillStyle = "#1e3a8a";
    ctx.font = "bold 30px Georgia";
    ctx.fillText("Pay to OPay: 8175802032", 125, 515);
    ctx.fillText("Name: ALHAJI MUSA WHOLESALE", 125, 565);

    await saveCanvasJpg(c, "05_handwritten_invoice.jpg", { blur: 0.7, quality: 82 });
  }

  // ── 6. Synthetic Sample National ID Card with Flash Glare obscuring Expiry ─
  {
    const c = createCanvas(920, 580);
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#374151";
    ctx.fillRect(0, 0, 920, 580);

    // ID card body
    drawRoundedRect(ctx, 70, 55, 780, 470, 26);
    ctx.fillStyle = "#ecfdf5";
    ctx.fill();
    ctx.strokeStyle = "#065f46";
    ctx.lineWidth = 4;
    ctx.stroke();

    // Header
    drawRoundedRect(ctx, 70, 55, 780, 88, 26);
    ctx.fillStyle = "#065f46";
    ctx.fill();
    ctx.fillStyle = "#ffffff";
    ctx.font = "bold 23px Arial";
    ctx.textAlign = "center";
    ctx.fillText("REPUBLIC OF DEMO · NATIONAL IDENTITY CARD (SPECIMEN)", 460, 108);

    // Portrait silhouette box
    drawRoundedRect(ctx, 110, 175, 190, 240, 12);
    ctx.fillStyle = "#d1fae5";
    ctx.fill();
    ctx.fillStyle = "#047857";
    ctx.beginPath();
    ctx.arc(205, 255, 45, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.ellipse(205, 365, 68, 52, 0, Math.PI, Math.PI * 2);
    ctx.fill();

    // Fields
    ctx.textAlign = "left";
    ctx.fillStyle = "#4b5563";
    ctx.font = "bold 18px Arial";
    ctx.fillText("SURNAME / GIVEN NAMES", 340, 200);
    ctx.fillStyle = "#111827";
    ctx.font = "bold 30px Arial";
    ctx.fillText("SAMPLE, ADA OKAFOR", 340, 236);

    ctx.fillStyle = "#4b5563";
    ctx.font = "bold 18px Arial";
    ctx.fillText("ID NUMBER", 340, 290);
    ctx.fillStyle = "#111827";
    ctx.font = "bold 28px Courier New";
    ctx.fillText("DEMO-9842-1103", 340, 326);

    ctx.fillStyle = "#4b5563";
    ctx.font = "bold 18px Arial";
    ctx.fillText("DATE OF BIRTH", 340, 382);
    ctx.fillStyle = "#111827";
    ctx.font = "bold 26px Courier New";
    ctx.fillText("1994-05-14", 340, 416);

    ctx.fillStyle = "#4b5563";
    ctx.font = "bold 18px Arial";
    ctx.fillText("DATE OF EXPIRY", 590, 382);
    ctx.fillStyle = "#111827";
    ctx.font = "bold 26px Courier New";
    ctx.fillText("2028-11-30", 590, 416);

    // Harsh camera flash glare directly over Date of Expiry!
    drawGlareOverlay(ctx, 665, 402, 160, 0.99);
    drawGlareOverlay(ctx, 665, 402, 85, 1.0);

    await saveCanvasJpg(c, "06_glared_kyc_id.jpg", { blur: 1.1, quality: 78 });
  }

  // ── 7. Anti-Scam "Fake Bank Alert" Forged Mobile Transfer Receipt ──────────
  {
    const c = createCanvas(640, 960);
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#f3f4f6";
    ctx.fillRect(0, 0, 640, 960);

    // Deliberately cropped phone status bar + mismatched header
    ctx.fillStyle = "#065f46";
    ctx.fillRect(0, 0, 640, 128);
    ctx.fillStyle = "#ffffff";
    ctx.font = "bold 30px Arial";
    ctx.textAlign = "center";
    ctx.fillText("OPay Transfer Receipt", 320, 74);

    // Card
    drawRoundedRect(ctx, 36, 152, 568, 760, 22);
    ctx.fillStyle = "#ffffff";
    ctx.fill();
    ctx.strokeStyle = "#e5e7eb";
    ctx.lineWidth = 2;
    ctx.stroke();

    // Suspiciously pasted/patched amount rectangle (different off-white tint & wrong font!)
    ctx.fillStyle = "#eef2ff";
    ctx.fillRect(110, 196, 420, 86);
    ctx.fillStyle = "#111827";
    ctx.font = "italic bold 50px Times New Roman";
    ctx.textAlign = "center";
    ctx.fillText("NGN 250,000.00", 332, 256);

    // Misaligned status pill with conflicting text
    drawRoundedRect(ctx, 200, 304, 240, 44, 22);
    ctx.fillStyle = "#dcfce7";
    ctx.fill();
    ctx.fillStyle = "#15803d";
    ctx.font = "bold 22px Courier New";
    ctx.fillText("Successful*", 320, 333);

    // Receipt fields (with obvious fake session ID & mismatched font on recipient)
    const lines = [
      ["Recipient", "MAMA TITI PHARMACY", "bold 23px Comic Sans MS"],
      ["Bank", "OPay Digital Bank", "bold 21px Arial"],
      ["Account Number", "8175802032", "bold 22px Courier New"],
      ["Sender", "JOHN DOE", "bold 21px Arial"],
      ["Date", "2026-02-31 25:61 PM", "bold 21px Arial"],
      ["Session ID", "FAKE-0000000000", "bold 20px Courier New"],
      ["Status Note", "Pending clearing", "bold 20px Arial"],
    ];
    lines.forEach(([label, val, font], i) => {
      const y = 412 + i * 64;
      ctx.strokeStyle = "#f1f5f9";
      ctx.beginPath();
      ctx.moveTo(68, y + 18);
      ctx.lineTo(572, y + 18);
      ctx.stroke();

      ctx.textAlign = "left";
      ctx.fillStyle = "#6b7280";
      ctx.font = "20px Arial";
      ctx.fillText(label, 72, y);

      ctx.textAlign = "right";
      ctx.fillStyle = "#111827";
      ctx.font = font;
      ctx.fillText(val, 568, y);
    });

    // Subtle fake alert generator watermark at bottom corner
    ctx.textAlign = "center";
    ctx.fillStyle = "rgba(185, 28, 28, 0.55)";
    ctx.font = "bold 18px Courier New";
    ctx.fillText("ALERT-GEN DEMO WATERMARK · NOT REAL", 320, 886);

    await saveCanvasJpg(c, "07_fake_alert_receipt.jpg", { quality: 84 });
  }

  // ── 8a & 8b. Multi-Image Native KYC Front + Back Pair (Sharp, Consistent) ──
  {
    // FRONT
    const cf = createCanvas(920, 580);
    const ctx = cf.getContext("2d");
    ctx.fillStyle = "#1f2937";
    ctx.fillRect(0, 0, 920, 580);
    drawRoundedRect(ctx, 70, 55, 780, 470, 26);
    ctx.fillStyle = "#ecfdf5";
    ctx.fill();
    ctx.strokeStyle = "#065f46";
    ctx.lineWidth = 4;
    ctx.stroke();

    drawRoundedRect(ctx, 70, 55, 780, 88, 26);
    ctx.fillStyle = "#065f46";
    ctx.fill();
    ctx.fillStyle = "#ffffff";
    ctx.font = "bold 23px Arial";
    ctx.textAlign = "center";
    ctx.fillText("REPUBLIC OF DEMO · NATIONAL IDENTITY CARD (FRONT)", 460, 108);

    drawRoundedRect(ctx, 110, 175, 190, 240, 12);
    ctx.fillStyle = "#d1fae5";
    ctx.fill();
    ctx.fillStyle = "#047857";
    ctx.beginPath();
    ctx.arc(205, 255, 45, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.ellipse(205, 365, 68, 52, 0, Math.PI, Math.PI * 2);
    ctx.fill();

    ctx.textAlign = "left";
    ctx.fillStyle = "#4b5563";
    ctx.font = "bold 18px Arial";
    ctx.fillText("SURNAME / GIVEN NAMES", 340, 200);
    ctx.fillStyle = "#111827";
    ctx.font = "bold 30px Arial";
    ctx.fillText("SAMPLE, ADA OKAFOR", 340, 236);

    ctx.fillStyle = "#4b5563";
    ctx.font = "bold 18px Arial";
    ctx.fillText("ID NUMBER", 340, 290);
    ctx.fillStyle = "#111827";
    ctx.font = "bold 28px Courier New";
    ctx.fillText("DEMO-9842-1103", 340, 326);

    ctx.fillStyle = "#4b5563";
    ctx.font = "bold 18px Arial";
    ctx.fillText("DATE OF BIRTH", 340, 382);
    ctx.fillStyle = "#111827";
    ctx.font = "bold 26px Courier New";
    ctx.fillText("1994-05-14", 340, 416);

    ctx.fillStyle = "#4b5563";
    ctx.font = "bold 18px Arial";
    ctx.fillText("DATE OF EXPIRY", 590, 382);
    ctx.fillStyle = "#111827";
    ctx.font = "bold 26px Courier New";
    ctx.fillText("2029-11-30", 590, 416);

    await saveCanvasJpg(cf, "08a_kyc_front.jpg", { quality: 92 });

    // BACK
    const cb = createCanvas(920, 580);
    const bctx = cb.getContext("2d");
    bctx.fillStyle = "#1f2937";
    bctx.fillRect(0, 0, 920, 580);
    drawRoundedRect(bctx, 70, 55, 780, 470, 26);
    bctx.fillStyle = "#f0fdf4";
    bctx.fill();
    bctx.strokeStyle = "#065f46";
    bctx.lineWidth = 4;
    bctx.stroke();

    // Magnetic stripe / security bar
    bctx.fillStyle = "#111827";
    bctx.fillRect(72, 105, 776, 56);

    bctx.fillStyle = "#065f46";
    bctx.font = "bold 22px Arial";
    bctx.textAlign = "left";
    bctx.fillText("BACK SIDE · SECURITY & MACHINE READABLE ZONE", 110, 206);

    bctx.fillStyle = "#374151";
    bctx.font = "bold 20px Arial";
    bctx.fillText("CARD HOLDER: SAMPLE, ADA OKAFOR", 110, 250);
    bctx.fillText("ID NUMBER: DEMO-9842-1103   |   EXPIRES: 2029-11-30", 110, 286);
    bctx.fillText("ISSUING AUTHORITY: DEMO IDENTITY COMMISSION", 110, 322);

    // ICAO-style 3-line MRZ block
    drawRoundedRect(bctx, 100, 360, 720, 134, 12);
    bctx.fillStyle = "#ffffff";
    bctx.fill();
    bctx.strokeStyle = "#cbd5e1";
    bctx.lineWidth = 2;
    bctx.stroke();

    bctx.fillStyle = "#111827";
    bctx.font = "bold 27px Courier New";
    bctx.fillText("IDDEMDEMO98421103<<<<<<<<<<<<<", 122, 405);
    bctx.fillText("9405142F2911304DEM<<<<<<<<<<<6", 122, 442);
    bctx.fillText("SAMPLE<<ADA<OKAFOR<<<<<<<<<<<<", 122, 479);

    await saveCanvasJpg(cb, "08b_kyc_back.jpg", { quality: 92 });
  }

  const manifest = [
    { file: "01_sharp_opay_placard.jpg", mode: "store_sign", label: "1. Sharp OPay Counter Placard" },
    { file: "02_multi_bank_board.jpg", mode: "store_sign", label: "2. Multi-Bank Wall Board (3 Banks + @handle)" },
    { file: "03_blurry_gtbank_glare.jpg", mode: "store_sign", label: "3. Blurry / Glared GTBank Sign (Bad Digit)" },
    { file: "04_severe_blur.jpg", mode: "store_sign", label: "4. Severely Motion-Blurred Night Sign" },
    { file: "05_handwritten_invoice.jpg", mode: "invoice", label: "5. Handwritten Invoice (Crossed-Out Total)" },
    { file: "06_glared_kyc_id.jpg", mode: "kyc_precheck", label: "6. Glared Sample ID (Hidden Expiry Date)" },
    { file: "07_fake_alert_receipt.jpg", mode: "receipt_audit", label: "7. Anti-Scam Fake Bank Alert Receipt" },
    { file: "08a_kyc_front.jpg", secondaryFile: "08b_kyc_back.jpg", mode: "kyc_front_back", label: "8. Multi-Image Front + Back KYC Pair (2 Images)" },
  ];
  fs.writeFileSync(path.join(OUT_DIR, "manifest.json"), JSON.stringify(manifest, null, 2));
  console.log(`✅ Generated ${manifest.length} Track 01 fixture scenarios in ${OUT_DIR}`);
}

generateAll().catch((err) => {
  console.error("Failed to generate fixtures:", err);
  process.exit(1);
});
