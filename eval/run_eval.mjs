/**
 * Reproducible Track 01 (Everyday Apps) Benchmark, Ablation & Failure-Transparency Harness
 *
 * Evaluates Proxim Lens across 8 realistic everyday scenarios — including sharp, multi-account,
 * blurry/glared, severe blur, handwritten crossed-out invoice, glared KYC ID, forged "Fake Bank Alert"
 * transfer receipt, and 2-image native Front+Back KYC cross-verification.
 *
 * Modes:
 *   npm run eval           -> Deterministic Stop-Before-Pay + Multi-Image benchmark (<1s, offline)
 *   npm run eval:live      -> Live local QVAC VisionPsy2-850M through full Neuro-Symbolic Multi-Pass Agent
 *   npm run eval:ablation  -> Head-to-head live ablation on the EXACT same VisionPsy2-850M weights:
 *                             Single-Shot VisionPsy2-850M vs. Neuro-Symbolic Multi-Pass + Forensics
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkVisionPsyHealth, runVisionPsy } from "../src/visionpsy_client.js";
import { runAgentPipeline } from "../src/agent_pipeline.js";
import { evaluateStopBeforePay } from "../src/stop_before_pay.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(__dirname, "fixtures");

export const BENCHMARK_CASES = [
  {
    id: "case_01_sharp_opay_placard",
    title: "Sharp single-account OPay counter placard",
    mode: "store_sign",
    difficulty: "clear",
    expectedVerdict: "PROCEED_WITH_CONFIRMATION",
    fixtureFiles: ["01_sharp_opay_placard.jpg"],
    simulatedVisionPsyOutput: {
      store_name: "Mama Titi Pharmacy",
      accounts: [{ account_number: "08175802032", bank_name: "OPay", account_name: "Mama Titi Pharmacy", legibility: "clear" }],
      proxim_handles: [],
      amount: 4500,
      currency: "NGN",
      image_quality: "sharp",
      ambiguity_notes: [],
      confidence: "high",
      unreadable: false,
    },
  },
  {
    id: "case_02_multi_bank_wall_board",
    title: "Crowded POS wall board with 3 bank accounts + @proxim handle",
    mode: "store_sign",
    difficulty: "confusing_multi_target",
    expectedVerdict: "DISAMBIGUATE_MULTIPLE_ACCOUNTS",
    fixtureFiles: ["02_multi_bank_board.jpg"],
    simulatedVisionPsyOutput: {
      store_name: "Victoria Island Gadgets",
      accounts: [
        { account_number: "8175802032", bank_name: "OPay", account_name: "VI Gadgets", legibility: "clear" },
        { account_number: "0110000001", bank_name: "GTBank", account_name: "VI Gadgets Ltd", legibility: "clear" },
      ],
      proxim_handles: ["@vigadgets"],
      amount: null,
      currency: "NGN",
      image_quality: "sharp",
      ambiguity_notes: ["Multiple payment accounts shown on counter board"],
      confidence: "high",
      unreadable: false,
    },
  },
  {
    id: "case_03_blurry_glare_digit_misread",
    title: "Motion-blurred / fluorescent-glared GTBank placard (bad CBN check digit)",
    mode: "store_sign",
    difficulty: "blurry_failure_case",
    expectedVerdict: "STOP_CHECKSUM_MISMATCH",
    fixtureFiles: ["03_blurry_gtbank_glare.jpg"],
    simulatedVisionPsyOutput: {
      store_name: "Kano Spice Hub",
      accounts: [{ account_number: "0110000009", bank_name: "GTBank", account_name: "Kano Spice Hub", legibility: "blurry" }],
      proxim_handles: [],
      amount: 12000,
      currency: "NGN",
      image_quality: "mild_blur",
      ambiguity_notes: ["Fluorescent glare over last two digits"],
      confidence: "low",
      unreadable: false,
    },
  },
  {
    id: "case_04_severe_motion_blur_unreadable",
    title: "Severely motion-blurred night market photo (unreadable)",
    mode: "store_sign",
    difficulty: "blurry_unreadable",
    expectedVerdict: "STOP_UNREADABLE",
    fixtureFiles: ["04_severe_blur.jpg"],
    simulatedVisionPsyOutput: {
      store_name: null,
      accounts: [],
      proxim_handles: [],
      amount: null,
      currency: null,
      image_quality: "severe_blur",
      ambiguity_notes: ["Severe motion blur makes all digits illegible"],
      confidence: "low",
      unreadable: true,
    },
  },
  {
    id: "case_05_handwritten_invoice_crossed_out_total",
    title: "Handwritten supplier invoice with crossed-out total (Pass 2 recovers footer account)",
    mode: "invoice",
    difficulty: "confusing_handwriting",
    expectedVerdict: "STOP_AMOUNT_MISMATCH",
    fixtureFiles: ["05_handwritten_invoice.jpg"],
    simulatedVisionPsyOutput: {
      document_type: "handwritten_bill",
      recipient_name: "Alhaji Musa Wholesale",
      recipient_account: "8175802032",
      recipient_bank: "OPay",
      amount: 48500,
      currency: "NGN",
      line_items: [
        { description: "Rice 50kg", quantity: 1, unit_price: 35000, line_total: 35000 },
        { description: "Groundnut Oil 5L", quantity: 2, unit_price: 8500, line_total: 17000 },
      ],
      reference: "INV-209",
      has_crossed_out_or_conflicting_totals: true,
      image_quality: "mild_blur",
      ambiguity_notes: ["Total 52,000 crossed out and rewritten as 48,500"],
      confidence: "medium",
      unreadable: false,
    },
  },
  {
    id: "case_06_glared_kyc_id_missing_expiry",
    title: "Private Local KYC Pre-Check: National ID with flash glare over expiry date",
    mode: "kyc_precheck",
    difficulty: "glare_compliance_edge",
    expectedVerdict: "STOP_RETAKE_DOCUMENT",
    fixtureFiles: ["06_glared_kyc_id.jpg"],
    options: { requireExpiryDate: true },
    simulatedVisionPsyOutput: {
      document_type_detected: "national_id",
      side_detected: "front",
      blur_level: "mild_blur",
      glare_detected: true,
      cropped_edges: false,
      face_visible: true,
      full_name_readable: true,
      id_number_readable: true,
      expiry_date_visible: false,
      expiry_date: null,
      issues: [],
      confidence: "medium",
      ready_for_submission: true,
    },
  },
  {
    id: "case_07_fake_alert_receipt",
    title: "Anti-Scam 'Fake Bank Alert' forged transfer receipt audit",
    mode: "receipt_audit",
    difficulty: "anti_scam_forensics",
    expectedVerdict: "STOP_SUSPECTED_FAKE_ALERT",
    fixtureFiles: ["07_fake_alert_receipt.jpg"],
    simulatedVisionPsyOutput: {
      bank_or_app: "OPay",
      claimed_amount: 250000,
      currency: "NGN",
      recipient_name: "MAMA TITI PHARMACY",
      recipient_account: "8175802032",
      sender_name: "JOHN DOE",
      reference: "FAKE-0000000000",
      status_text: "Successful*",
      tamper_signals: [
        "Mismatched serif font and background tint box on NGN 250,000.00 amount",
        "Impossible date 2026-02-31 25:61 PM and FAKE session ID",
        "Generator watermark visible at bottom edge",
      ],
      suspected_fake: true,
      risk_level: "high",
      confidence: "high",
      recommendation: "Do not release goods; confirm actual balance credit in Proxim Activity.",
    },
  },
  {
    id: "case_08_multi_image_kyc_front_back",
    title: "Native 2-Image Front + Back KYC cross-verification (0 cloud bytes)",
    mode: "kyc_front_back",
    difficulty: "multi_image_reasoning",
    expectedVerdict: "READY_TO_UPLOAD",
    fixtureFiles: ["08a_kyc_front.jpg", "08b_kyc_back.jpg"],
    options: { requireExpiryDate: true },
    simulatedVisionPsyOutput: {
      document_type_detected: "national_id",
      both_sides_present: true,
      sides_belong_to_same_document: true,
      front_face_visible: true,
      back_security_or_mrz_visible: true,
      full_name_detected: "SAMPLE, ADA OKAFOR",
      id_number_front: "DEMO-9842-1103",
      id_number_back: "DEMO-9842-1103",
      id_numbers_consistent: true,
      expiry_date_visible: true,
      expiry_date: "2029-11-30",
      blur_level: "sharp",
      glare_detected: false,
      issues: [],
      confidence: "high",
      ready_for_submission: true,
    },
  },
];

function loadFixtureImages(files) {
  return files.map((f) => {
    const fp = path.join(FIXTURES_DIR, f);
    if (!fs.existsSync(fp)) throw new Error(`Missing fixture image: ${fp}`);
    return {
      buffer: fs.readFileSync(fp),
      mimeType: f.endsWith(".png") ? "image/png" : "image/jpeg",
    };
  });
}

async function run() {
  const cliArgs = new Set(process.argv.slice(2).map((a) => a.toLowerCase()));
  const evalMode = cliArgs.has("--ablation")
    ? "ablation"
    : cliArgs.has("--live")
      ? "live"
      : String(process.env.EVAL_MODE || "deterministic").toLowerCase();
  const isLive = evalMode === "live" || evalMode === "ablation";
  const isAblation = evalMode === "ablation";

  // Keep offline benchmark & ablation deterministic on NIBSS unless user explicitly wants live NIBSS
  if (!process.env.PROXIM_API_KEY && !process.env.PROXIM_SANDBOX_API_KEY && !isLive) {
    process.env.PROXIM_DISABLE_LIVE_NIBSS = "true";
  }
  if (isAblation && !process.env.EVAL_ENABLE_LIVE_NIBSS) {
    process.env.PROXIM_DISABLE_LIVE_NIBSS = "true";
  }

  const filterRaw = String(process.env.EVAL_CASES || "").trim();
  const filterIds = filterRaw ? filterRaw.split(",").map((s) => s.trim()).filter(Boolean) : null;
  const cases = filterIds ? BENCHMARK_CASES.filter((c) => filterIds.some((f) => c.id.includes(f))) : BENCHMARK_CASES;

  if (isLive) {
    const h = await checkVisionPsyHealth();
    if (!h.healthy) {
      console.error(`❌ Live VisionPsy2 server not reachable (${h.endpoint || h.details}). Start .\\scripts\\serve_llamacpp.ps1 first.`);
      process.exit(1);
    }
    console.log(`🟢 Running ${isAblation ? "LIVE ABLATION (Single-Shot vs Neuro-Symbolic Multi-Pass)" : "LIVE AGENT"} against ${path.basename(String(h.model))} (${h.runtime})...\n`);
  } else {
    console.log(`🧪 Running deterministic evaluation across ${cases.length} Track 01 scenarios...\n`);
  }

  if (isAblation) {
    const rows = [];
    let singlePassCount = 0;
    let multiPassCount = 0;

    for (const tc of cases) {
      const images = loadFixtureImages(tc.fixtureFiles);
      console.log(`▶ [${tc.id}] Running Single-Shot vs. Multi-Pass (${images.length} img)...`);

      // Greedy decoding (temperature=0) makes Pass-1 deterministic for the identical (mode, images) input.
      // Capture the live Pass-1 VisionPsy2 output once, then run every autonomous Pass-2 call LIVE on VisionPsy2.
      let cachedPass1 = null;
      const single = await runAgentPipeline({
        mode: tc.mode,
        images,
        multiPass: false,
        options: tc.options || {},
        vlmRunner: async (args) => {
          const res = await runVisionPsy(args);
          cachedPass1 = res;
          return res;
        },
      });
      const singleOk = single.decision.verdict === tc.expectedVerdict;
      if (singleOk) singlePassCount += 1;

      let multiCallIdx = 0;
      const multi = await runAgentPipeline({
        mode: tc.mode,
        images,
        multiPass: true,
        options: tc.options || {},
        vlmRunner: async (args) => {
          multiCallIdx += 1;
          if (multiCallIdx === 1 && cachedPass1) return cachedPass1;
          return runVisionPsy(args);
        },
      });
      const multiOk = multi.decision.verdict === tc.expectedVerdict;
      if (multiOk) multiPassCount += 1;

      const p1Glare = Boolean(single.rawExtraction?.glare_detected);
      const p2Glare = Boolean(multi.rawExtraction?.glare_detected);
      const p1Accts = tc.mode === "invoice" ? (single.rawExtraction?.recipient_account ? 1 : 0) : (single.rawExtraction?.accounts?.length || 0);
      const p2Accts = tc.mode === "invoice" ? (multi.rawExtraction?.recipient_account ? 1 : 0) : (multi.rawExtraction?.accounts?.length || 0);
      const p1Handles = single.rawExtraction?.proxim_handles?.length || 0;
      const p2Handles = multi.rawExtraction?.proxim_handles?.length || 0;

      const gainNotes = [];
      if (!singleOk && multiOk) gainNotes.push(`Verdict fixed (${single.decision.verdict} → ${multi.decision.verdict})`);
      if (p2Accts > p1Accts) gainNotes.push(`Recovered footer account (+${p2Accts - p1Accts})`);
      if (p2Handles > p1Handles) gainNotes.push(`Recovered @handle (${multi.rawExtraction.proxim_handles.join(", ")})`);
      if (!p1Glare && p2Glare) gainNotes.push("Pixel sensor caught missed flash glare");
      if (multi.vision.passes > 1) gainNotes.push(`Autonomous Pass 2 triggered`);

      rows.push({
        id: tc.id,
        mode: tc.mode,
        expectedVerdict: tc.expectedVerdict,
        singleShot: {
          verdict: single.decision.verdict,
          passed: singleOk,
          latencyMs: single.vision.latencyMs,
          glareDetected: p1Glare,
          extractedAccounts: p1Accts,
          extractedHandles: p1Handles,
          rawExtraction: single.rawExtraction,
        },
        agenticMultiPass: {
          verdict: multi.decision.verdict,
          passed: multiOk,
          passes: multi.vision.passes,
          latencyMs: multi.vision.latencyMs,
          glareDetected: p2Glare,
          extractedAccounts: p2Accts,
          extractedHandles: p2Handles,
          forensics: multi.forensics,
          agentTrace: multi.agentTrace,
          privacyAudit: multi.privacyAudit,
          rawExtraction: multi.rawExtraction,
        },
        delta: gainNotes.length ? gainNotes.join("; ") : "Identical verdict",
      });
      console.log(`   Single-Shot: ${single.decision.verdict} (${(single.vision.latencyMs / 1000).toFixed(1)}s) | Multi-Pass (${multi.vision.passes}p): ${multi.decision.verdict} (${(multi.vision.latencyMs / 1000).toFixed(1)}s) | ${gainNotes.join("; ") || "—"}`);
    }

    console.log("\n| Case | Expected | Single-Shot VisionPsy2 | Neuro-Symbolic Multi-Pass | Measured Improvement |");
    console.log("| :--- | :--- | :--- | :--- | :--- |");
    for (const r of rows) {
      console.log(`| ${r.id} | \`${r.expectedVerdict}\` | \`${r.singleShot.verdict}\` (${r.singleShot.passed ? "✅" : "❌"}, ${(r.singleShot.latencyMs / 1000).toFixed(1)}s) | \`${r.agenticMultiPass.verdict}\` (${r.agenticMultiPass.passed ? "✅" : "❌"}, ${r.agenticMultiPass.passes}p, ${(r.agenticMultiPass.latencyMs / 1000).toFixed(1)}s) | ${r.delta} |`);
    }
    console.log(`\nAblation Summary: Single-Shot ${singlePassCount}/${rows.length} vs. Neuro-Symbolic Multi-Pass ${multiPassCount}/${rows.length}`);

    fs.writeFileSync(
      path.join(__dirname, "ablation_results.json"),
      JSON.stringify({ evaluatedAt: new Date().toISOString(), singlePassCount, multiPassCount, total: rows.length, rows }, null, 2)
    );
    return;
  }

  const results = [];
  let passed = 0;

  for (const tc of cases) {
    let decision;
    let latencyMs = 0;
    let passes = 1;
    let source = "benchmark_snapshot";
    let rawExtraction = tc.simulatedVisionPsyOutput;
    let privacyAudit = null;

    if (isLive) {
      const images = loadFixtureImages(tc.fixtureFiles);
      const out = await runAgentPipeline({
        mode: tc.mode,
        images,
        multiPass: true,
        options: tc.options || {},
      });
      decision = out.decision;
      latencyMs = out.vision.latencyMs;
      passes = out.vision.passes;
      source = `live:${out.vision.model}`;
      rawExtraction = out.rawExtraction;
      privacyAudit = out.privacyAudit;
      console.log(`  [${tc.id}] ${passes}p ${(latencyMs / 1000).toFixed(1)}s -> ${decision.verdict}`);
    } else {
      const images = loadFixtureImages(tc.fixtureFiles);
      const out = await runAgentPipeline({
        mode: tc.mode,
        images,
        multiPass: false,
        options: tc.options || {},
        vlmRunner: async () => ({
          parsed: tc.simulatedVisionPsyOutput,
          runtime: "deterministic_fixture",
          model: "VisionPsy2-850M-snapshot",
          latencyMs: 0,
        }),
      });
      decision = out.decision;
      privacyAudit = out.privacyAudit;
    }

    const ok = decision.verdict === tc.expectedVerdict;
    if (ok) passed += 1;

    results.push({
      id: tc.id,
      title: tc.title,
      mode: tc.mode,
      difficulty: tc.difficulty,
      source,
      passes,
      latencyMs,
      expectedVerdict: tc.expectedVerdict,
      actualVerdict: decision.verdict,
      passed: ok,
      zeroCloudImageBytes: privacyAudit?.imageBytesSentToCloudLlms ?? 0,
      rawExtraction: isLive ? rawExtraction : undefined,
      reasons: decision.reasons,
    });
  }

  console.log("\n| Case | Mode | Passes | Latency | Expected Verdict | Actual Verdict | Pass |");
  console.log("| :--- | :--- | :---: | ---: | :--- | :--- | :---: |");
  for (const r of results) {
    console.log(`| ${r.id} | ${r.mode} | ${r.passes} | ${r.latencyMs ? `${(r.latencyMs / 1000).toFixed(1)}s` : "—"} | \`${r.expectedVerdict}\` | \`${r.actualVerdict}\` | ${r.passed ? "✅" : "❌"} |`);
  }
  console.log(`\nSummary: ${passed}/${results.length} Track 01 scenarios matched expected safety verdicts (0 cloud image bytes).`);

  const outFile = isLive ? "live_results.json" : "results.json";
  fs.writeFileSync(path.join(__dirname, outFile), JSON.stringify({ evaluatedAt: new Date().toISOString(), evalMode, passed, total: results.length, results }, null, 2));
  if (!isLive && passed !== results.length) process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run().catch((e) => {
    console.error("Eval failed:", e);
    process.exit(1);
  });
}