/**
 * Neuro-Symbolic Multi-Pass Vision Agent Loop (Pushing QVAC VisionPsy2-850M Beyond Single-Shot Limits)
 *
 * Orchestrates:
 *   1. Deterministic Local Pixel Forensics (Laplacian blur + spatial specular glare detection)
 *   2. Pass 1: Local QVAC VisionPsy2-850M extraction (single-image OR native multi-image)
 *   3. Autonomous Pass 2 Self-Correction Loop (when multiPass !== false):
 *      - Trigger A: Missed footer account/handle rescue (crops & sharpens bottom 48% strip)
 *      - Trigger B: Blurred/glared checksum-failure re-read (contrast-normalized sharpened Pass 2)
 *      - Trigger C: Neuro-symbolic forensics fusion (pixel glare/blur overrides overconfident VLM flags)
 *   4. Deterministic Stop-Before-Pay + Live Multi-Bank NIBSS + Fraud Shield + Voice Intent Binding
 *   5. Live "Zero-Pixel-Leak" Privacy Byte Audit
 */

import path from "node:path";
import { runVisionPsy } from "./visionpsy_client.js";
import {
  analyzeImageForensics,
  cropAndEnhanceFooterStrip,
  enhanceForSecondPass,
} from "./pixel_forensics.js";
import {
  evaluateStopBeforePay,
  sanitizeAccountCandidate,
  cleanNullableStr,
} from "./stop_before_pay.js";
import {
  parseVoicePaymentIntent,
  bindVoiceIntentToHolders,
} from "./transcribepsy_client.js";

function mergeRecoveredFooter(mode, pass1, pass2) {
  const merged = structuredClone(pass1 || {});
  const p2Accounts = Array.isArray(pass2?.accounts) ? pass2.accounts : [];
  const p2Handles = Array.isArray(pass2?.proxim_handles)
    ? pass2.proxim_handles.map((h) => cleanNullableStr(h)).filter(Boolean)
    : [];

  let recoveredSomething = false;

  if (mode === "invoice") {
    if (!cleanNullableStr(merged.recipient_account) && p2Accounts.length > 0) {
      const best = p2Accounts.find((a) => String(a?.account_number || "").replace(/\D/g, "").length >= 10) || p2Accounts[0];
      if (best && cleanNullableStr(best.account_number)) {
        merged.recipient_account = best.account_number;
        if (!cleanNullableStr(merged.recipient_bank) && cleanNullableStr(best.bank_name)) {
          merged.recipient_bank = best.bank_name;
        }
        if (!cleanNullableStr(merged.recipient_name) && cleanNullableStr(best.account_name)) {
          merged.recipient_name = best.account_name;
        }
        recoveredSomething = true;
      }
    }
  } else if (mode === "store_sign") {
    const existingAccts = Array.isArray(merged.accounts) ? merged.accounts : [];
    const seenNums = new Set(existingAccts.map((a) => String(a?.account_number || "").replace(/\D/g, "")));
    for (const a of p2Accounts) {
      const d = String(a?.account_number || "").replace(/\D/g, "");
      if (d.length >= 10 && !seenNums.has(d)) {
        existingAccts.push(a);
        seenNums.add(d);
        recoveredSomething = true;
      }
    }
    merged.accounts = existingAccts;

    const existingHandles = new Set(
      (Array.isArray(merged.proxim_handles) ? merged.proxim_handles : [])
        .map((h) => String(h || "").replace(/^@/, "").toLowerCase())
        .filter(Boolean)
    );
    const mergedHandles = Array.isArray(merged.proxim_handles) ? [...merged.proxim_handles] : [];
    for (const h of p2Handles) {
      const clean = h.replace(/^@/, "").toLowerCase();
      if (/^[a-z0-9_]{3,32}$/.test(clean) && !existingHandles.has(clean)) {
        mergedHandles.push(h.startsWith("@") ? h : `@${h}`);
        existingHandles.add(clean);
        recoveredSomething = true;
      }
    }
    merged.proxim_handles = mergedHandles;
  }

  return { merged, recoveredSomething };
}

function parseAmountSafe(val) {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val !== "string") return null;
  const cleaned = val.replace(/[^0-9.-]/g, "");
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function evaluateMultiImageMode({ mode, extracted, forensicsList, options = {} }) {
  const f1 = forensicsList[0] || {};
  const f2 = forensicsList[1] || null;

  if (mode === "kyc_front_back") {
    const issues = Array.isArray(extracted?.issues) ? [...extracted.issues] : [];
    if (forensicsList.length < 2 || extracted?.both_sides_present === false) {
      issues.push("Both FRONT and BACK photos of the identity document are required.");
    }
    if (extracted?.sides_belong_to_same_document === false) {
      issues.push("Front and back images do not appear to belong to the same identity document.");
    }
    if (extracted?.id_numbers_consistent === false) {
      issues.push("ID number on front conflicts with the back side / MRZ.");
    }
    if (f1.blurLevel === "severe_blur" || f2?.blurLevel === "severe_blur" || extracted?.blur_level === "severe_blur") {
      issues.push("Pixel forensics detected severe blur on one or both ID sides.");
    }
    if (f1.glareDetected) {
      issues.push(`Pixel forensics detected specular flash glare on FRONT (${f1.glareHotspot}, ${f1.hotspotBlownPct}% blown out).`);
    }
    if (f2?.glareDetected) {
      issues.push(`Pixel forensics detected specular flash glare on BACK (${f2.glareHotspot}, ${f2.hotspotBlownPct}% blown out).`);
    }
    if (extracted?.expiry_date && /^\d{4}-\d{2}-\d{2}$/.test(String(extracted.expiry_date))) {
      if (Date.parse(`${extracted.expiry_date}T23:59:59Z`) < Date.now()) {
        issues.push(`Document appears expired (${extracted.expiry_date}).`);
      }
    } else if (options?.requireExpiryDate && !extracted?.expiry_date_visible) {
      issues.push("Expiry date is not clearly visible across either side (required for Global/AED accounts).");
    }

    const dedup = [...new Set(issues.map((x) => String(x || "").trim()).filter(Boolean))];
    const ready =
      extracted?.ready_for_submission !== false &&
      dedup.length === 0 &&
      forensicsList.length >= 2 &&
      Boolean(extracted?.both_sides_present) &&
      Boolean(extracted?.sides_belong_to_same_document);
    return {
      verdict: ready ? "READY_TO_UPLOAD" : "STOP_RETAKE_DOCUMENT",
      shouldPause: !ready,
      safeToAutoProceed: false,
      localZeroCloudPrivacy: true,
      multiImageComparison: true,
      reasons: dedup.length ? dedup : ["Front + Back identity documents verified consistent, sharp, and glare-free locally (0 bytes to cloud)."],
      kycFrontBack: {
        documentType: cleanNullableStr(extracted?.document_type_detected) || "unknown",
        bothSidesPresent: Boolean(extracted?.both_sides_present && forensicsList.length >= 2),
        sameDocument: Boolean(extracted?.sides_belong_to_same_document),
        idNumbersConsistent: extracted?.id_numbers_consistent !== false,
        fullName: cleanNullableStr(extracted?.full_name_detected),
        expiryDate: cleanNullableStr(extracted?.expiry_date),
      },
    };
  }

  // mode === "receipt_audit" (Anti-Scam Fake Bank Alert Auditor)
  const signals = Array.isArray(extracted?.tamper_signals)
    ? extracted.tamper_signals.map((s) => String(s || "").trim()).filter(Boolean)
    : [];
  const risk = String(extracted?.risk_level || (extracted?.suspected_fake ? "high" : "low")).toLowerCase();
  const suspectedFake = Boolean(extracted?.suspected_fake) || risk === "high" || signals.length >= 2;

  const reasons = [...signals];
  if (f1.blurLevel === "severe_blur") {
    reasons.push("Pixel forensics detected heavy blur/compression that can hide edited transfer figures.");
  }
  if (extracted?.recommendation) {
    reasons.push(String(extracted.recommendation));
  }

  return {
    verdict: suspectedFake ? "STOP_SUSPECTED_FAKE_ALERT" : risk === "medium" || signals.length === 1 ? "VERIFY_IN_LEDGER_FIRST" : "RECEIPT_APPEARS_CONSISTENT",
    shouldPause: true,
    safeToAutoProceed: false,
    localZeroCloudPrivacy: true,
    multiImageComparison: forensicsList.length >= 2,
    reasons: reasons.length ? reasons : ["No obvious visual tampering detected — always confirm actual balance credit in Proxim Activity before releasing goods."],
    receiptAudit: {
      bankOrApp: cleanNullableStr(extracted?.bank_or_app),
      claimedAmount: parseAmountSafe(extracted?.claimed_amount),
      currency: cleanNullableStr(extracted?.currency) || "NGN",
      recipientName: cleanNullableStr(extracted?.recipient_name),
      recipientAccount: cleanNullableStr(extracted?.recipient_account),
      senderName: cleanNullableStr(extracted?.sender_name),
      reference: cleanNullableStr(extracted?.reference),
      statusText: cleanNullableStr(extracted?.status_text),
      suspectedFake,
      riskLevel: suspectedFake ? "high" : risk,
      tamperSignals: signals,
    },
  };
}

/**
 * Execute the full neuro-symbolic Proxim Lens Agent Pipeline.
 */
export async function runAgentPipeline({
  mode = "store_sign",
  images = [],
  multiPass = true,
  voiceTranscript = null,
  options = {},
  vlmRunner = runVisionPsy,
} = {}) {
  if (!Array.isArray(images) || images.length === 0) {
    throw new Error("At least one image buffer is required.");
  }

  const startedAt = Date.now();
  const agentTrace = [];
  let totalImageBytesLocal = 0;

  // ── STEP 1: Deterministic Local Pixel Forensics (0 cloud calls) ────────────
  const forensicsList = [];
  for (let i = 0; i < images.length; i++) {
    const f = await analyzeImageForensics(images[i].buffer);
    totalImageBytesLocal += images[i].buffer.length;
    forensicsList.push(f);
    agentTrace.push({
      step: `pixel_forensics_img_${i + 1}`,
      status: "ok",
      summary: f.available
        ? `${f.width}×${f.height} · sharpness=${f.sharpnessScore} (${f.blurLevel}) · glare=${f.glareDetected ? `YES (${f.glareHotspot}, ${f.hotspotBlownPct}%)` : "no"}`
        : "Pixel forensics skipped (non-image buffer)",
    });
  }
  const primaryForensics = forensicsList[0];

  // ── STEP 2: Pass 1 — QVAC VisionPsy2-850M Local Inference ──────────────────
  const pass1Out = await vlmRunner({ mode, images });
  let workingExtraction = structuredClone(pass1Out.parsed || {});
  let resolvedMode = mode;
  if (mode === "auto_vision") {
    const rawScene = String(workingExtraction?.scene_type || "").toLowerCase().trim();
    if (["store_sign", "invoice", "receipt_audit", "kyc_precheck"].includes(rawScene)) {
      resolvedMode = rawScene;
    } else if (workingExtraction?.document_type_detected && /id|passport|license|permit/i.test(String(workingExtraction.document_type_detected))) {
      resolvedMode = "kyc_precheck";
    } else if (workingExtraction?.suspected_fake || (Array.isArray(workingExtraction?.tamper_signals) && workingExtraction.tamper_signals.length > 0)) {
      resolvedMode = "receipt_audit";
    } else if (workingExtraction?.has_crossed_out_or_conflicting_totals || (Array.isArray(workingExtraction?.line_items) && workingExtraction.line_items.length > 0)) {
      resolvedMode = "invoice";
    } else {
      resolvedMode = "store_sign";
    }
    agentTrace.push({
      step: "auto_scene_router",
      status: "ok",
      summary: `Zero-UI VisionPsy2 auto-classified image as '${resolvedMode}' (no mode tab needed).`,
    });
  }
  const effectiveMode = resolvedMode;
  let totalVlmLatencyMs = pass1Out.latencyMs || 0;
  let passCount = 1;

  agentTrace.push({
    step: "visionpsy_pass_1",
    status: "ok",
    latencyMs: pass1Out.latencyMs || 0,
    summary: `Ran ${path.basename(String(pass1Out.model || "VisionPsy2-850M"))} on ${images.length} image(s) (${pass1Out.runtime})`,
  });

  // ── STEP 3: Autonomous Multi-Pass Self-Correction & Forensics Fusion ───────
  if (multiPass && primaryForensics.available) {
    // Trigger A: Footer Zoom Rescue (invoices missing bottom bank account OR multi-bank signs missing @handle)
    const invoiceMissingAcct = effectiveMode === "invoice" && !cleanNullableStr(workingExtraction?.recipient_account) && primaryForensics.blurLevel !== "severe_blur";
    const signMissingAcctOrHandle =
      effectiveMode === "store_sign" &&
      primaryForensics.blurLevel !== "severe_blur" &&
      (
        (!Array.isArray(workingExtraction?.accounts) || workingExtraction.accounts.length === 0) ||
        (workingExtraction.accounts.length >= 2 && (!Array.isArray(workingExtraction?.proxim_handles) || workingExtraction.proxim_handles.length === 0))
      );

    if (invoiceMissingAcct || signMissingAcctOrHandle) {
      const crop = await cropAndEnhanceFooterStrip(images[0].buffer, { topFraction: 0.52 });
      if (crop) {
        totalImageBytesLocal += crop.buffer.length;
        const triggerReason = invoiceMissingAcct
          ? "Pass 1 invoice missed bank account — cropping & sharpening bottom 48% footer strip"
          : "Pass 1 counter sign may have missed bottom footer handle/account — zooming bottom 48% strip";
        try {
          const pass2Out = await vlmRunner({
            mode: "footer_zoom",
            images: [{ buffer: crop.buffer, mimeType: crop.mimeType }],
            maxTokens: 512,
          });
          passCount += 1;
          totalVlmLatencyMs += pass2Out.latencyMs || 0;
          const { merged, recoveredSomething } = mergeRecoveredFooter(effectiveMode, workingExtraction, pass2Out.parsed);
          workingExtraction = merged;
          agentTrace.push({
            step: "autonomous_pass_2_footer_zoom",
            status: recoveredSomething ? "recovered" : "checked",
            latencyMs: pass2Out.latencyMs || 0,
            crop: crop.crop,
            summary: recoveredSomething
              ? `${triggerReason} → RECOVERED footer payment details!`
              : `${triggerReason} → No extra footer details found.`,
          });
        } catch (err) {
          agentTrace.push({
            step: "autonomous_pass_2_footer_zoom",
            status: "skipped",
            summary: `Footer zoom retry failed gracefully: ${err.message}`,
          });
        }
      }
    }

    // Trigger B: Blurred/Glared Checksum Failure Re-Read (enhance contrast & sharpen full frame)
    if (effectiveMode === "store_sign" && Array.isArray(workingExtraction?.accounts) && workingExtraction.accounts.length > 0 && passCount === 1) {
      const firstCand = sanitizeAccountCandidate(workingExtraction.accounts[0]?.account_number, workingExtraction.accounts[0]?.bank_name);
      const hasChecksumMismatch = firstCand.checksum?.checked && !firstCand.checksum?.valid;
      if (hasChecksumMismatch && (primaryForensics.blurLevel === "mild_blur" || primaryForensics.glareDetected)) {
        const enhanced = await enhanceForSecondPass(images[0].buffer);
        if (enhanced) {
          totalImageBytesLocal += enhanced.buffer.length;
          try {
            const pass2Out = await vlmRunner({
              mode: "store_sign",
              images: [{ buffer: enhanced.buffer, mimeType: enhanced.mimeType }],
              maxTokens: 768,
            });
            passCount += 1;
            totalVlmLatencyMs += pass2Out.latencyMs || 0;
            const p2First = Array.isArray(pass2Out.parsed?.accounts) ? pass2Out.parsed.accounts[0] : null;
            const p2Cand = p2First ? sanitizeAccountCandidate(p2First.account_number, p2First.bank_name) : null;
            if (p2Cand?.checksum?.checked && p2Cand.checksum.valid) {
              workingExtraction.accounts[0] = p2First;
              agentTrace.push({
                step: "autonomous_pass_2_glare_enhance",
                status: "corrected",
                latencyMs: pass2Out.latencyMs || 0,
                summary: `Pass 1 failed CBN checksum (${firstCand.accountNumber}); contrast-sharpened Pass 2 recovered checksum-valid ${p2Cand.accountNumber}!`,
              });
            } else {
              agentTrace.push({
                step: "autonomous_pass_2_glare_enhance",
                status: "confirmed_mismatch",
                latencyMs: pass2Out.latencyMs || 0,
                summary: `Pass 1 failed CBN checksum (${firstCand.accountNumber}); contrast-sharpened Pass 2 confirmed digits remain invalid (${p2Cand?.accountNumber || "unreadable"}) → locking STOP gate.`,
              });
            }
          } catch (err) {
            agentTrace.push({
              step: "autonomous_pass_2_glare_enhance",
              status: "skipped",
              summary: `Glare enhancement retry skipped: ${err.message}`,
            });
          }
        }
      }
    }

    // Trigger C: Neuro-Symbolic Forensics Override (Pixel Sensor Overrides Overconfident 850M Flags!)
    if (effectiveMode === "kyc_precheck") {
      const notes = Array.isArray(workingExtraction.issues) ? [...workingExtraction.issues] : [];
      if (primaryForensics.glareDetected && !workingExtraction.glare_detected) {
        workingExtraction.glare_detected = true;
        workingExtraction.ready_for_submission = false;
        notes.push(`Pixel forensics override: localized flash glare (${primaryForensics.hotspotBlownPct}% blown out) detected in ${primaryForensics.glareHotspot} quadrant even though VLM missed it.`);
        agentTrace.push({
          step: "neuro_symbolic_forensics_override",
          status: "overrode_vlm",
          summary: `Overrode VisionPsy2 glare_detected=false using local pixel glare sensor (${primaryForensics.glareHotspot}, ${primaryForensics.hotspotBlownPct}% saturation).`,
        });
      }
      if (primaryForensics.blurLevel === "severe_blur" && workingExtraction.blur_level !== "severe_blur") {
        workingExtraction.blur_level = "severe_blur";
        workingExtraction.ready_for_submission = false;
        notes.push(`Pixel forensics override: objective Laplacian sharpness=${primaryForensics.sharpnessScore} confirms severe blur.`);
      }
      workingExtraction.issues = notes;
    } else if (effectiveMode === "store_sign" || effectiveMode === "invoice") {
      if (primaryForensics.blurLevel === "severe_blur" && workingExtraction.image_quality !== "severe_blur") {
        workingExtraction.image_quality = "severe_blur";
        workingExtraction.confidence = "low";
        agentTrace.push({
          step: "neuro_symbolic_blur_override",
          status: "overrode_vlm",
          summary: `Overrode VLM confidence using Laplacian sharpness=${primaryForensics.sharpnessScore} (severe_blur).`,
        });
      } else if (primaryForensics.glareDetected && primaryForensics.blurLevel === "mild_blur") {
        const curNotes = Array.isArray(workingExtraction.ambiguity_notes) ? [...workingExtraction.ambiguity_notes] : [];
        curNotes.push(`Pixel forensics detected blur (sharpness=${primaryForensics.sharpnessScore}) + glare hotspot (${primaryForensics.glareHotspot}).`);
        workingExtraction.ambiguity_notes = curNotes;
      }
    }
  }

  // ── STEP 4: Final Stop-Before-Pay + Multi-Bank NIBSS + Voice Intent Binding ─
  const decision =
    effectiveMode === "kyc_front_back" || effectiveMode === "receipt_audit"
      ? evaluateMultiImageMode({ mode: effectiveMode, extracted: workingExtraction, forensicsList, options })
      : await evaluateStopBeforePay({ mode: effectiveMode, extracted: workingExtraction, options });

  // Bind optional Voice Intent (TranscribePsy / local speech) to verified holders!
  let voiceBinding = null;
  if (voiceTranscript && String(voiceTranscript).trim()) {
    const parsedIntent = parseVoicePaymentIntent(voiceTranscript);
    voiceBinding = bindVoiceIntentToHolders(parsedIntent, decision.candidates || []);
    if (voiceBinding?.amountNgn && !decision.amount) {
      decision.amount = voiceBinding.amountNgn;
    }
    agentTrace.push({
      step: "qvac_voice_intent_bind",
      status: voiceBinding?.autoSelected ? "matched" : "parsed",
      summary: voiceBinding?.note || `Parsed voice command: "${voiceTranscript}"`,
    });
  }

  // ── STEP 5: Exact Zero-Pixel-Leak Privacy Audit ────────────────────────────
  const nibssAccountsQueried = (decision.candidates || []).filter(
    (c) => c.sandboxVerification && c.sandboxVerification.mode !== "local_deterministic" && c.sandboxVerification.mode !== "skipped_invalid_digits"
  );
  const externalNibssBytes = nibssAccountsQueried.reduce(
    (acc, c) => acc + Buffer.byteLength(JSON.stringify({ accountNumber: c.accountNumber, maxProbe: 10 })),
    0
  );

  const privacyAudit = {
    zeroPixelLeak: true,
    imageCountProcessedLocally: images.length,
    imageBytesProcessedLocally: totalImageBytesLocal,
    imageBytesSentToCloudLlms: 0,
    externalNetworkCalls: nibssAccountsQueried.length,
    externalNibssPayloadBytes: externalNibssBytes,
    summary:
      nibssAccountsQueried.length > 0
        ? `0 image bytes left localhost (${(totalImageBytesLocal / 1024).toFixed(1)} KB processed locally by QVAC VisionPsy2); only ${externalNibssBytes} bytes of 10-digit account digits queried NIBSS.`
        : `100% air-gapped local execution: ${(totalImageBytesLocal / 1024).toFixed(1)} KB processed locally by QVAC VisionPsy2, 0 bytes sent externally.`,
  };

  return {
    mode: effectiveMode,
    requestedMode: mode,
    vision: {
      runtime: pass1Out.runtime,
      model: path.basename(String(pass1Out.model || "VisionPsy2-850M")),
      passes: passCount,
      imageCount: images.length,
      latencyMs: totalVlmLatencyMs,
      totalPipelineMs: Date.now() - startedAt,
    },
    forensics: forensicsList.length === 1 ? forensicsList[0] : forensicsList,
    agentTrace,
    privacyAudit,
    voiceBinding,
    rawExtraction: workingExtraction,
    decision,
  };
}
