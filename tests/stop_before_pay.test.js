import { describe, test, before } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyCbnNubanChecksum, sanitizeAccountCandidate, evaluateStopBeforePay } from "../src/stop_before_pay.js";
import { extractJsonFromModelOutput } from "../src/visionpsy_client.js";
import { analyzeImageForensics } from "../src/pixel_forensics.js";
import { runAgentPipeline } from "../src/agent_pipeline.js";
import { parseVoicePaymentIntent, bindVoiceIntentToHolders } from "../src/transcribepsy_client.js";
import { inferVisionMode, handleChatTurn } from "../src/chat_agent.js";
import { resetSession } from "../src/proxim_data.js";
import { createServer } from "../src/server.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.resolve(__dirname, "../eval/fixtures");

// Keep unit tests fast & offline-deterministic (live NIBSS runs by default in Playground & eval:live)
before(() => {
  process.env.PROXIM_DISABLE_LIVE_NIBSS = "true";
});

describe("Proxim Lens · QVAC VisionPsy2 & Stop-Before-Pay Guard", () => {
  test("1. CBN NUBAN check-digit algorithm validates real GTBank (058) checksum and catches 1-digit OCR misreads", () => {
    // 058 + 011000000 -> weighted sum = (0*3+5*7+8*3 + 0*3+1*7+1*3+0*3+0*7+0*3+0*3+0*7+0*3) = 35+24+7+3 = 69 -> (10 - 9) % 10 = 1
    const valid = verifyCbnNubanChecksum("058", "0110000001");
    assert.equal(valid.checked, true);
    assert.equal(valid.valid, true);

    // 1-digit OCR glare misread on last digit (9 instead of 1)
    const misread = verifyCbnNubanChecksum("058", "0110000009");
    assert.equal(misread.checked, true);
    assert.equal(misread.valid, false);
    assert.match(misread.reason, /mismatch/i);
  });

  test("2. OPay 11-digit phone number (leading 0) normalizes to 10-digit account cleanly & flags OCR look-alike hazards", () => {
    const opay = sanitizeAccountCandidate("0817 580 2032", "OPay Digital");
    assert.equal(opay.accountNumber, "8175802032");
    assert.equal(opay.strippedLeadingZero, true);
    assert.equal(opay.bankCode, "999992");
    assert.equal(opay.checksum.valid, true);

    const hazard = sanitizeAccountCandidate("011O000001", "GTBank");
    assert.equal(hazard.hasLookalikeLetters, true);
  });

  test("3. Defensive JSON parser strips Qwen3.5 <think> blocks and markdown code fences", () => {
    const parsed = extractJsonFromModelOutput(`<think>checking digits</think>\n\`\`\`json\n{"unreadable":false,"confidence":"high"}\n\`\`\``);
    assert.equal(parsed.unreadable, false);
    assert.equal(parsed.confidence, "high");
  });

  test("4. Stop-Before-Pay catches blurry 1-digit GTBank OCR misread, multi-account signs, invoice math mismatches, and glared KYC IDs", async () => {
    // A. Blurry 1-digit OCR misread -> STOP_CHECKSUM_MISMATCH
    const badDigit = await evaluateStopBeforePay({
      mode: "store_sign",
      extracted: {
        store_name: "Kano Spice Hub",
        accounts: [{ account_number: "0110000009", bank_name: "GTBank", account_name: "Kano Spice", legibility: "blurry" }],
        proxim_handles: [],
        image_quality: "mild_blur",
        confidence: "low",
        unreadable: false,
      },
    });
    assert.equal(badDigit.verdict, "STOP_CHECKSUM_MISMATCH");
    assert.equal(badDigit.shouldPause, true);

    // B. Multi-account shop placard -> DISAMBIGUATE_MULTIPLE_ACCOUNTS
    const multi = await evaluateStopBeforePay({
      mode: "store_sign",
      extracted: {
        store_name: "VI Gadgets",
        accounts: [
          { account_number: "8175802032", bank_name: "OPay", account_name: "VI Gadgets", legibility: "clear" },
          { account_number: "0110000001", bank_name: "GTBank", account_name: "VI Gadgets Ltd", legibility: "clear" },
        ],
        proxim_handles: ["@vigadgets"],
        image_quality: "sharp",
        confidence: "high",
        unreadable: false,
      },
    });
    assert.equal(multi.verdict, "DISAMBIGUATE_MULTIPLE_ACCOUNTS");
    assert.equal(multi.candidates.length, 2);
    assert.equal(multi.handles.length, 1);

    // C. Handwritten invoice with line-item sum mismatch -> STOP_AMOUNT_MISMATCH
    const inv = await evaluateStopBeforePay({
      mode: "invoice",
      extracted: {
        document_type: "handwritten_bill",
        recipient_name: "Musa Wholesale",
        recipient_account: "8175802032",
        recipient_bank: "OPay",
        amount: 40000,
        currency: "NGN",
        line_items: [
          { description: "Rice", quantity: 1, unit_price: 35000, line_total: 35000 },
          { description: "Oil", quantity: 2, unit_price: 8500, line_total: 17000 },
        ],
        has_crossed_out_or_conflicting_totals: true,
        image_quality: "mild_blur",
        confidence: "medium",
        unreadable: false,
      },
    });
    assert.equal(inv.verdict, "STOP_AMOUNT_MISMATCH");
    assert.equal(inv.arithmeticCheck.matches, false);

    // D. Glared KYC ID missing AED expiry date -> STOP_RETAKE_DOCUMENT
    const kyc = await evaluateStopBeforePay({
      mode: "kyc_precheck",
      extracted: {
        document_type_detected: "national_id",
        side_detected: "front",
        blur_level: "mild_blur",
        glare_detected: true,
        cropped_edges: false,
        expiry_date_visible: false,
        expiry_date: null,
        issues: [],
        ready_for_submission: true,
      },
      options: { requireExpiryDate: true },
    });
    assert.equal(kyc.verdict, "STOP_RETAKE_DOCUMENT");
    assert.equal(kyc.localZeroCloudPrivacy, true);
  });

  test("5. Full HTTP Playground server (/api/analyze) calls VisionPsy2 image-before-text with enable_thinking=false and returns verdict", async () => {
    let seenReq = null;
    const mockVlm = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        seenReq = JSON.parse(body);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          model: "qvac/VisionPsy2-850M",
          choices: [{
            message: {
              content: JSON.stringify({
                store_name: "Mama Titi Pharmacy",
                accounts: [{ account_number: "08175802032", bank_name: "OPay", account_name: "Mama Titi", legibility: "clear" }],
                proxim_handles: [],
                amount: 4500,
                currency: "NGN",
                image_quality: "sharp",
                ambiguity_notes: [],
                confidence: "high",
                unreadable: false,
              }),
            },
          }],
        }));
      });
    });

    await new Promise((r) => mockVlm.listen(0, "127.0.0.1", r));
    const vlmPort = mockVlm.address().port;
    const prevBase = process.env.VISIONPSY_BASE_URL;
    process.env.VISIONPSY_BASE_URL = `http://127.0.0.1:${vlmPort}/v1`;

    const appSrv = createServer();
    await new Promise((r) => appSrv.listen(0, "127.0.0.1", r));
    const appPort = appSrv.address().port;

    try {
      const resp = await fetch(`http://127.0.0.1:${appPort}/api/analyze`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "store_sign",
          imageBase64: "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ==",
        }),
      });
      const json = await resp.json();
      assert.equal(resp.status, 200);
      assert.equal(json.success, true);
      assert.equal(json.decision.verdict, "PROCEED_WITH_CONFIRMATION");
      assert.equal(json.decision.candidates[0].accountNumber, "8175802032");
      assert.equal(seenReq.temperature, 0);
      assert.deepEqual(seenReq.chat_template_kwargs, { enable_thinking: false });
      assert.equal(seenReq.messages[0].content[0].type, "image_url");
    } finally {
      if (prevBase === undefined) delete process.env.VISIONPSY_BASE_URL;
      else process.env.VISIONPSY_BASE_URL = prevBase;
      appSrv.close();
      mockVlm.close();
    }
  });

  test("6. Literal 'null' strings from VLM are sanitized & unknown bank triggers STOP_BANK_UNRESOLVED with CBN NUBAN likely banks", async () => {
    const out = await evaluateStopBeforePay({
      mode: "store_sign",
      extracted: {
        store_name: "null",
        accounts: [{ account_number: "9987939447", bank_name: "null", account_name: "null", legibility: "clear" }],
        proxim_handles: [],
        currency: "null",
        image_quality: "mild_blur",
        confidence: "medium",
        unreadable: false,
      },
    });
    assert.equal(out.verdict, "STOP_BANK_UNRESOLVED");
    assert.equal(out.storeName, null);
    assert.equal(out.currency, "NGN");
    assert.equal(out.candidates[0].bankName, null);
    assert.equal(out.candidates[0].extractedName, null);
    assert.ok(Array.isArray(out.candidates[0].likelyBanks));
    assert.ok(out.candidates[0].likelyBanks.length > 0, "Should predict CBN-matching banks locally");
  });

  test("7. End-to-end POST /api/payout enforces PIN + Fraud Shield gate and generates a complete payment receipt", async () => {
    const appSrv = createServer();
    await new Promise((r) => appSrv.listen(0, "127.0.0.1", r));
    const port = appSrv.address().port;
    const post = (body) =>
      fetch(`http://127.0.0.1:${port}/api/payout`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }).then(async (r) => ({ status: r.status, json: await r.json() }));

    try {
      // A. Missing PIN is blocked (Stop-Before-Pay human gate)
      const noPin = await post({
        accountNumber: "9987939447",
        bankCode: "090567",
        bankName: "Flutterwave MFB",
        accountName: "Igboze Iboh Igboze",
        amountNgn: 5000,
      });
      assert.equal(noPin.status, 400);

      // B. High fraud risk without explicit acknowledgement is blocked
      const risky = await post({
        accountNumber: "9987939447",
        bankCode: "090567",
        bankName: "Flutterwave MFB",
        accountName: "Igboze Iboh Igboze",
        amountNgn: 5000,
        pin: "1234",
        fraudRiskLevel: "high",
        fraudAcknowledged: false,
      });
      assert.equal(risky.status, 403);
      assert.equal(risky.json.code, "fraud_shield_acknowledgement_required");

      // C. Valid PIN + verified holder completes demo payout and produces receipt + Idempotency-Key
      const paid = await post({
        accountNumber: "9987939447",
        bankCode: "090567",
        bankName: "Flutterwave MFB",
        accountName: "Igboze Iboh Igboze",
        amountNgn: 5000,
        narration: "Counter purchase",
        pin: "1234",
      });
      assert.equal(paid.status, 200);
      assert.equal(paid.json.success, true);
      assert.equal(paid.json.mode, "demo_simulation");
      assert.equal(paid.json.receipt.recipientName, "Igboze Iboh Igboze");
      assert.equal(paid.json.receipt.bankName, "Flutterwave MFB");
      assert.equal(paid.json.receipt.amountNgn, 5000);
      assert.equal(paid.json.receipt.feeNgn, 50);
      assert.ok(paid.json.receipt.idempotencyKey.startsWith("plens_"));
      assert.ok(paid.json.receipt.reference.startsWith("PRX-LENS-"));
    } finally {
      appSrv.close();
    }
  });

  test("8. Local Pixel Forensics accurately classifies sharp, mild blur, severe blur, and localized specular flash glare on real fixture JPEGs", async () => {
    const f01 = await analyzeImageForensics(fs.readFileSync(path.join(FIXTURES_DIR, "01_sharp_opay_placard.jpg")));
    const f03 = await analyzeImageForensics(fs.readFileSync(path.join(FIXTURES_DIR, "03_blurry_gtbank_glare.jpg")));
    const f04 = await analyzeImageForensics(fs.readFileSync(path.join(FIXTURES_DIR, "04_severe_blur.jpg")));
    const f06 = await analyzeImageForensics(fs.readFileSync(path.join(FIXTURES_DIR, "06_glared_kyc_id.jpg")));
    const f08a = await analyzeImageForensics(fs.readFileSync(path.join(FIXTURES_DIR, "08a_kyc_front.jpg")));

    assert.equal(f01.available, true);
    assert.equal(f01.blurLevel, "sharp");
    assert.equal(f01.glareDetected, false);

    assert.equal(f03.blurLevel, "mild_blur");
    assert.equal(f03.glareDetected, true);

    assert.equal(f04.blurLevel, "severe_blur");
    assert.equal(f04.glareDetected, false);

    assert.equal(f06.glareDetected, true);
    assert.equal(f06.glareHotspot, "bottom-right");

    assert.equal(f08a.blurLevel, "sharp");
    assert.equal(f08a.glareDetected, false);
  });

  test("9. Autonomous Multi-Pass Footer Zoom recovers missed invoice bank account and upgrades verdict from STOP_UNREADABLE to STOP_AMOUNT_MISMATCH", async () => {
    const invoiceBuf = fs.readFileSync(path.join(FIXTURES_DIR, "05_handwritten_invoice.jpg"));
    let callNum = 0;
    const mockRunner = async ({ mode }) => {
      callNum += 1;
      if (callNum === 1) {
        assert.equal(mode, "invoice");
        // Simulates real single-shot 850M failure: catches crossed-out totals but drops bottom account
        return {
          runtime: "mock",
          model: "VisionPsy2-850M",
          latencyMs: 1200,
          parsed: {
            document_type: "handwritten_bill",
            recipient_name: "ALHAJI MUSA WHOLESALE",
            recipient_account: null,
            recipient_bank: null,
            amount: 48500,
            currency: "NGN",
            line_items: [
              { description: "Rice 50kg", quantity: 1, unit_price: 35000, line_total: 35000 },
              { description: "Groundnut Oil 5L", quantity: 2, unit_price: 8500, line_total: 17000 },
            ],
            has_crossed_out_or_conflicting_totals: true,
            image_quality: "sharp",
            confidence: "medium",
            unreadable: false,
          },
        };
      }
      assert.equal(mode, "footer_zoom");
      return {
        runtime: "mock",
        model: "VisionPsy2-850M",
        latencyMs: 600,
        parsed: {
          accounts: [{ account_number: "8175802032", bank_name: "OPay", account_name: "ALHAJI MUSA WHOLESALE", legibility: "clear" }],
          proxim_handles: [],
          unreadable: false,
        },
      };
    };

    const single = await runAgentPipeline({
      mode: "invoice",
      images: [{ buffer: invoiceBuf, mimeType: "image/jpeg" }],
      multiPass: false,
      vlmRunner: async () => ({
        runtime: "mock",
        model: "VisionPsy2-850M",
        latencyMs: 1200,
        parsed: { recipient_account: null, amount: 48500, has_crossed_out_or_conflicting_totals: true, unreadable: false },
      }),
    });
    assert.equal(single.decision.verdict, "STOP_UNREADABLE");

    const multi = await runAgentPipeline({
      mode: "invoice",
      images: [{ buffer: invoiceBuf, mimeType: "image/jpeg" }],
      multiPass: true,
      vlmRunner: mockRunner,
    });
    assert.equal(callNum, 2);
    assert.equal(multi.vision.passes, 2);
    assert.equal(multi.rawExtraction.recipient_account, "8175802032");
    assert.equal(multi.decision.verdict, "STOP_AMOUNT_MISMATCH");
    assert.equal(multi.privacyAudit.imageBytesSentToCloudLlms, 0);
  });

  test("10. Neuro-Symbolic Pixel Forensics overrides overconfident VisionPsy2 glare_detected=false on glared KYC ID", async () => {
    const idBuf = fs.readFileSync(path.join(FIXTURES_DIR, "06_glared_kyc_id.jpg"));
    const out = await runAgentPipeline({
      mode: "kyc_precheck",
      images: [{ buffer: idBuf, mimeType: "image/jpeg" }],
      multiPass: true,
      options: { requireExpiryDate: true },
      vlmRunner: async () => ({
        runtime: "mock",
        model: "VisionPsy2-850M",
        latencyMs: 1000,
        // Simulates exact real 850M hallucination: glare_detected=false + ready_for_submission=true + future expiry
        parsed: {
          document_type_detected: "national_id",
          side_detected: "front",
          blur_level: "sharp",
          glare_detected: false,
          cropped_edges: false,
          expiry_date_visible: true,
          expiry_date: "2029-03-30",
          issues: [],
          confidence: "high",
          ready_for_submission: true,
        },
      }),
    });

    assert.equal(out.rawExtraction.glare_detected, true);
    assert.equal(out.decision.verdict, "STOP_RETAKE_DOCUMENT");
    assert.ok(out.agentTrace.some((t) => t.step === "neuro_symbolic_forensics_override"));
    assert.equal(out.privacyAudit.imageBytesSentToCloudLlms, 0);
    assert.equal(out.privacyAudit.externalNetworkCalls, 0);
  });

  test("11. Native Multi-Image Reasoning (/api/analyze sends 2 image_url blocks BEFORE text prompt for kyc_front_back & receipt_audit)", async () => {
    let seenReq = null;
    const mockVlm = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        seenReq = JSON.parse(body);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          model: "qvac/VisionPsy2-850M",
          choices: [{
            message: {
              content: JSON.stringify({
                document_type_detected: "national_id",
                both_sides_present: true,
                sides_belong_to_same_document: true,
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
              }),
            },
          }],
        }));
      });
    });

    await new Promise((r) => mockVlm.listen(0, "127.0.0.1", r));
    const prevBase = process.env.VISIONPSY_BASE_URL;
    process.env.VISIONPSY_BASE_URL = `http://127.0.0.1:${mockVlm.address().port}/v1`;
    const appSrv = createServer();
    await new Promise((r) => appSrv.listen(0, "127.0.0.1", r));

    try {
      const resp = await fetch(`http://127.0.0.1:${appSrv.address().port}/api/analyze`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "kyc_front_back",
          fixtureFile: "08a_kyc_front.jpg",
          secondaryFixtureFile: "08b_kyc_back.jpg",
          requireExpiryDate: true,
        }),
      });
      const json = await resp.json();
      assert.equal(resp.status, 200);
      assert.equal(json.decision.verdict, "READY_TO_UPLOAD");
      assert.equal(json.vision.imageCount, 2);
      assert.equal(seenReq.messages[0].content.length, 3);
      assert.equal(seenReq.messages[0].content[0].type, "image_url");
      assert.equal(seenReq.messages[0].content[1].type, "image_url");
      assert.equal(seenReq.messages[0].content[2].type, "text");
      assert.equal(json.privacyAudit.imageBytesSentToCloudLlms, 0);
    } finally {
      if (prevBase === undefined) delete process.env.VISIONPSY_BASE_URL;
      else process.env.VISIONPSY_BASE_URL = prevBase;
      appSrv.close();
      mockVlm.close();
    }
  });

  test("12. QVAC TranscribePsy2 Voice-to-Payment Intent parser & holder binder selects exact bank and pre-fills amount/narration", () => {
    const intent = parseVoicePaymentIntent("Pay 5,000 naira to the Flutterwave account for lunch");
    assert.equal(intent.amountNgn, 5000);
    assert.equal(intent.bankHint, "Flutterwave MFB");
    assert.equal(intent.bankNipCode, "090567");
    assert.equal(intent.narration, "lunch");

    const kIntent = parseVoicePaymentIntent("Send 2.5k to OPay for pharmacy");
    assert.equal(kIntent.amountNgn, 2500);
    assert.equal(kIntent.bankHint, "OPay");
    assert.equal(kIntent.narration, "pharmacy");

    const bound = bindVoiceIntentToHolders(intent, [
      {
        accountNumber: "9987939447",
        resolvedMatches: [
          { bankName: "PAYSTACK-TITAN", bankCode: "100039", accountNumber: "9987939447", accountName: "PAYSTACK CHECKOUT" },
          { bankName: "Flutterwave MFB", bankCode: "090567", accountNumber: "9987939447", accountName: "Igboze Iboh Igboze" },
        ],
      },
    ]);
    assert.equal(bound.autoSelected, true);
    assert.equal(bound.matchedHolder.accountName, "Igboze Iboh Igboze");
    assert.equal(bound.matchedHolder.bankCode, "090567");
  });

  test("13. Zero-UI Auto-Router infers exact vision mode from image count & natural text (zero mode tabs)", () => {
    assert.equal(inferVisionMode({ text: "", imageCount: 2 }), "kyc_front_back");
    assert.equal(inferVisionMode({ text: "Is this bank alert fake?", imageCount: 1 }), "receipt_audit");
    assert.equal(inferVisionMode({ text: "Check my national ID expiry for KYC", imageCount: 1 }), "kyc_precheck");
    assert.equal(inferVisionMode({ text: "Pay this supplier invoice", imageCount: 1 }), "invoice");
    assert.equal(inferVisionMode({ text: "Pay 5,000 to this counter sign", imageCount: 1 }), "store_sign");
    assert.equal(inferVisionMode({ text: "", imageCount: 1 }), "auto_vision");
  });

  test("14. End-to-end Buttonless AI Banking flow: unlabeled photo -> disambiguation -> amount -> masked PIN -> Receipt & balance update", async () => {
    const sid = "test_zero_ui_flow";
    resetSession(sid);
    const boardImg = fs.readFileSync(path.join(FIXTURES_DIR, "02_multi_bank_board.jpg"));

    // Turn 1: User drops unlabeled photo with zero text -> auto_vision classifies as store_sign with 2 valid accounts
    const t1 = await handleChatTurn({
      sessionId: sid,
      message: "",
      images: [{ buffer: boardImg, mimeType: "image/jpeg" }],
      vlmRunner: async ({ mode }) => {
        assert.equal(mode, "auto_vision");
        return {
          runtime: "mock",
          model: "VisionPsy2-850M",
          latencyMs: 900,
          parsed: {
            scene_type: "store_sign",
            store_name: "VI Gadgets",
            accounts: [
              { account_number: "8175802032", bank_name: "OPay", account_name: "VI Gadgets OPay", legibility: "clear" },
              { account_number: "0110000001", bank_name: "GTBank", account_name: "VI Gadgets GTB", legibility: "clear" },
            ],
            proxim_handles: ["@vigadgets"],
            image_quality: "sharp",
            confidence: "high",
            unreadable: false,
          },
        };
      },
    });
    assert.equal(t1.state, "awaiting_recipient_choice");
    assert.equal(t1.proof.mode, "store_sign");
    assert.equal(t1.proof.privacyAudit.imageBytesSentToCloudLlms, 0);
    assert.equal(t1.card.holders.length, 2);

    // Turn 2: User replies naturally by bank name
    const t2 = await handleChatTurn({ sessionId: sid, message: "OPay" });
    assert.equal(t2.state, "awaiting_amount");

    // Turn 3: User states amount & narration
    const t3 = await handleChatTurn({ sessionId: sid, message: "5,000 for charger" });
    assert.equal(t3.state, "awaiting_pin");
    assert.equal(t3.card.amountNgn, 5000);
    assert.equal(t3.card.feeNgn, 50);

    // Turn 4: User types 4-digit PIN directly in chat -> Receipt + live wallet debit (250,000 - 5,050 = 244,950)
    const t4 = await handleChatTurn({ sessionId: sid, message: "1234" });
    assert.equal(t4.state, "idle");
    assert.equal(t4.maskUserInput, true);
    assert.equal(t4.card.type, "receipt");
    assert.equal(t4.card.receipt.recipientName, "VI Gadgets OPay");
    assert.equal(t4.context.wallet.ngnBalance, 244950);

    // Turn 5: User asks about balance & privacy
    const t5 = await handleChatTurn({ sessionId: sid, message: "Did my photo leave my phone?" });
    assert.equal(t5.card.privacyTotals.imagesProcessedLocally, 1);
    assert.equal(t5.card.privacyTotals.imageBytesSentToCloudLlms, 0);
  });

  test("15. HTTP POST /api/chat and GET /api/wallet serve conversational banking cleanly", async () => {
    const appSrv = createServer();
    await new Promise((r) => appSrv.listen(0, "127.0.0.1", r));
    const port = appSrv.address().port;
    try {
      const w = await fetch(`http://127.0.0.1:${port}/api/wallet?sessionId=http_chat_test`).then((r) => r.json());
      assert.equal(w.success, true);
      assert.equal(w.wallet.ngnBalance, 250000);

      const chat = await fetch(`http://127.0.0.1:${port}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "http_chat_test", message: "What is my balance and dollar rate?" }),
      }).then((r) => r.json());
      assert.equal(chat.success, true);
      assert.equal(chat.card.type, "wallet_summary");
      assert.match(chat.reply, /250,000/);
    } finally {
      appSrv.close();
    }
  });
});
