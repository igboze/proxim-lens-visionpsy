import { describe, test, before } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { verifyCbnNubanChecksum, sanitizeAccountCandidate, evaluateStopBeforePay } from "../src/stop_before_pay.js";
import { extractJsonFromModelOutput } from "../src/visionpsy_client.js";
import { createServer } from "../src/server.js";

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
});
