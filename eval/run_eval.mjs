/**
 * Reproducible Track 01 (Everyday Apps) Benchmark & Failure-Transparency Harness
 *
 * Evaluates Proxim Lens across 6 realistic everyday scenarios — including intentionally
 * blurry, glared, multi-account, crossed-out invoice, and expired/glared KYC ID cases.
 *
 * Modes:
 *   npm run eval       -> Runs deterministic Stop-Before-Pay benchmark on realistic model-output scenarios
 *                         (reproducible offline on any machine in <1 second).
 *   npm run eval:live  -> Runs actual local QVAC VisionPsy2-850M inference over every image in eval/fixtures/
 *                         and compares Raw VisionPsy2-850M vs. VisionPsy2-850M + Proxim Stop-Before-Pay.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runVisionPsy, checkVisionPsyHealth } from "../src/visionpsy_client.js";
import { evaluateStopBeforePay } from "../src/stop_before_pay.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(__dirname, "fixtures");

// 6 Track-01 Everyday Scenarios (including blurry, multi-bank, OCR misread, crossed-out invoice & glared ID)
export const BENCHMARK_CASES = [
  {
    id: "case_01_sharp_opay_placard",
    title: "Sharp single-account OPay counter placard",
    mode: "store_sign",
    difficulty: "clear",
    expectedVerdict: "PROCEED_WITH_CONFIRMATION",
    fixtureFile: "01_sharp_opay_placard.jpg",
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
    fixtureFile: "02_multi_bank_board.jpg",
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
    title: "Motion-blurred / fluorescent-glared GTBank placard (850M misreads 1 digit)",
    mode: "store_sign",
    difficulty: "blurry_failure_case",
    expectedVerdict: "STOP_CHECKSUM_MISMATCH",
    fixtureFile: "03_blurry_gtbank_glare.jpg",
    // Demonstrates real 850M limitation: glare causes 1-digit misread (check digit fails CBN NUBAN math!)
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
    fixtureFile: "04_severe_blur.jpg",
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
    title: "Handwritten supplier invoice with crossed-out total (line sum != total)",
    mode: "invoice",
    difficulty: "confusing_handwriting",
    expectedVerdict: "STOP_AMOUNT_MISMATCH",
    fixtureFile: "05_handwritten_invoice.jpg",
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
    title: "Private Local KYC Pre-Check: National ID with flash glare & hidden expiry date",
    mode: "kyc_precheck",
    difficulty: "glare_compliance_edge",
    expectedVerdict: "STOP_RETAKE_DOCUMENT",
    fixtureFile: "06_glared_kyc_id.jpg",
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
];

async function run() {
  const evalMode = String(process.env.EVAL_MODE || "deterministic").toLowerCase();
  const isLive = evalMode === "live";
  if (!isLive && !process.env.PROXIM_API_KEY && !process.env.PROXIM_SANDBOX_API_KEY) {
    process.env.PROXIM_DISABLE_LIVE_NIBSS = "true";
  }

  if (isLive) {
    const h = await checkVisionPsyHealth();
    if (!h.healthy) {
      console.error(`❌ Live VisionPsy2 server not reachable (${h.endpoint || h.details}). Start ./scripts/serve_llamacpp.sh or server/hf_server.py first.`);
      process.exit(1);
    }
    console.log(`🟢 Running LIVE evaluation against ${h.model} (${h.runtime})...\n`);
  } else {
    console.log("🧪 Running deterministic Stop-Before-Pay evaluation across all 6 Track 01 cases...\n");
  }

  const results = [];
  let passed = 0;

  for (const tc of BENCHMARK_CASES) {
    let extracted = tc.simulatedVisionPsyOutput;
    let latencyMs = 0;
    let source = "benchmark_snapshot";
    let modelError = null;

    if (isLive) {
      const filePath = path.join(FIXTURES_DIR, tc.fixtureFile);
      if (!fs.existsSync(filePath)) {
        console.warn(`⚠️ Skipping ${tc.id}: missing fixture image ${filePath} (place real photo here for live eval)`);
        continue;
      }
      const imgBuf = fs.readFileSync(filePath);
      const mime = tc.fixtureFile.endsWith(".png") ? "image/png" : "image/jpeg";
      try {
        const out = await runVisionPsy({ mode: tc.mode, imageBuffer: imgBuf, mimeType: mime });
        extracted = out.parsed;
        latencyMs = out.latencyMs;
        source = `live:${out.model}`;
        console.log(`  [${tc.id}] ${latencyMs}ms -> raw:`, JSON.stringify(extracted).slice(0, 220));
      } catch (err) {
        modelError = err.message;
        extracted = { unreadable: true, confidence: "low", ambiguity_notes: [`Model output error: ${err.message}`] };
        source = "live:error_fallback";
        console.log(`  [${tc.id}] ERROR ->`, err.message);
      }
    }

    const decision = await evaluateStopBeforePay({
      mode: tc.mode,
      extracted,
      options: tc.options || {},
    });

    const ok = decision.verdict === tc.expectedVerdict;
    if (ok) passed += 1;

    results.push({
      id: tc.id,
      title: tc.title,
      mode: tc.mode,
      difficulty: tc.difficulty,
      source,
      latencyMs,
      expectedVerdict: tc.expectedVerdict,
      actualVerdict: decision.verdict,
      passed: ok,
      modelError,
      rawExtraction: isLive ? extracted : undefined,
      reasons: decision.reasons,
    });
  }

  console.log("\n| Case | Difficulty | Latency | Expected Verdict | Actual Verdict | Pass |");
  console.log("| :--- | :--- | ---: | :--- | :--- | :---: |");
  for (const r of results) {
    console.log(`| ${r.id} | ${r.difficulty} | ${r.latencyMs ? `${(r.latencyMs / 1000).toFixed(1)}s` : "—"} | \`${r.expectedVerdict}\` | \`${r.actualVerdict}\` | ${r.passed ? "✅" : "❌"} |`);
  }
  console.log(`\nSummary: ${passed}/${results.length} Track 01 scenarios matched expected safety verdicts.`);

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
