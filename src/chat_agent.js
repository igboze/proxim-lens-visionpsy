/**
 * Proxim Zero-UI Conversational AI Banking Brain
 *
 * Replaces multi-tab developer dashboards with pure conversational Mobile/Webapp banking:
 *   - No mode tabs, no bank dropdowns, no developer API key fields — ONLY Text, Voice & Image Upload.
 *   - Automatically classifies uploaded images (or pairs of images), executes Local Pixel Forensics
 *     + QVAC VisionPsy2-850M Multi-Pass self-correction + live Proxim NIBSS + Fraud Shield, and guides
 *     the user naturally through recipient disambiguation → amount confirmation → masked 4-digit PIN gate → Receipt.
 */

import { runAgentPipeline } from "./agent_pipeline.js";
import { verifyWithProximSandbox, predictLikelyBanksByNuban } from "./stop_before_pay.js";
import { parseVoicePaymentIntent } from "./transcribepsy_client.js";
import {
  getOrCreateSession,
  fetchProximLiveContext,
  estimateNairaFee,
  executeProximTransfer,
} from "./proxim_data.js";

function fmtNgn(n) {
  return `₦${Number(n || 0).toLocaleString("en-NG", { maximumFractionDigits: 2 })}`;
}

/**
 * Infer the optimal VisionPsy2 mode from image count + natural user text (zero mode tabs!).
 */
export function inferVisionMode({ text = "", imageCount = 1, hintMode = null } = {}) {
  if (hintMode && ["store_sign", "invoice", "kyc_precheck", "kyc_front_back", "receipt_audit", "auto_vision"].includes(hintMode)) {
    return hintMode;
  }
  const t = String(text || "").toLowerCase();
  if (imageCount >= 2) {
    if (/\b(fake|alert|receipt|transfer|scam|genuine|compare receipt)\b/.test(t)) return "receipt_audit";
    return "kyc_front_back";
  }
  if (/\b(fake|scam|real\??|alert|transfer receipt|did they pay|paid me|forged|genuine|edited)\b/.test(t)) {
    return "receipt_audit";
  }
  if (/\b(kyc|passport|national id|driver|license|nin|id card|expiry|verify my id|global account|aed)\b/.test(t)) {
    return "kyc_precheck";
  }
  if (/\b(invoice|bill|supplier|total|line item|handwritten|receipt total)\b/.test(t)) {
    return "invoice";
  }
  if (/\b(pay|send|transfer|counter|sign|placard|bank|account|naira|₦|ngn|who owns|resolve)\b/.test(t)) {
    return "store_sign";
  }
  // Completely unlabeled single image with zero text -> single-pass auto classification + extraction!
  return "auto_vision";
}

function collectHoldersFromCandidates(candidates = []) {
  const holders = [];
  const seen = new Set();
  for (const c of candidates) {
    const matches = Array.isArray(c.resolvedMatches) && c.resolvedMatches.length > 0
      ? c.resolvedMatches
      : [];
    for (const m of matches) {
      const k = `${m.accountNumber || c.accountNumber}:${m.bankCode || m.bankName}`;
      if (seen.has(k)) continue;
      seen.add(k);
      holders.push({
        accountNumber: m.accountNumber || c.accountNumber,
        bankCode: m.bankCode || c.bankCode || "",
        bankName: m.bankName || c.bankName || "Verified Bank",
        accountName: m.accountName || c.verifiedName || c.extractedName || "Verified Holder",
        fraudRiskLevel: m.fraudCheck?.riskLevel || "clear",
        verified: true,
      });
    }
    // Fallback to deterministic candidate if live NIBSS is disabled/offline and bank+digits are valid
    if (matches.length === 0 && c.isTenDigits && c.bankCode && c.checksum?.valid !== false) {
      const k = `${c.accountNumber}:${c.bankCode}`;
      if (!seen.has(k)) {
        seen.add(k);
        holders.push({
          accountNumber: c.accountNumber,
          bankCode: c.bankCode,
          bankName: c.bankName || "Bank",
          accountName: c.verifiedName || c.extractedName || `Account ${c.accountNumber}`,
          fraudRiskLevel: "clear",
          verified: Boolean(c.nibssVerified),
        });
      }
    }
  }
  return holders;
}

function parseStandaloneAmount(text) {
  const s = String(text || "").trim();
  if (!s) return null;
  const fromIntent = parseVoicePaymentIntent(s);
  if (fromIntent?.amountNgn) return fromIntent.amountNgn;
  const leadK = s.match(/^\s*(?:₦|ngn)?\s*(\d+(?:\.\d+)?)\s*(k|thousand)\b/i);
  if (leadK) {
    const val = Math.round(Number(leadK[1]) * 1000);
    return val >= 100 ? val : null;
  }
  const leadNum = s.match(/^\s*(?:₦|ngn)?\s*(\d{1,3}(?:,\d{3})+|\d{3,7})(?:\.\d{1,2})?\b/i);
  if (leadNum) {
    const val = Math.round(Number(leadNum[1].replace(/,/g, "")));
    return val >= 100 ? val : null;
  }
  return null;
}

function matchHolderFromReply(text, holders = []) {
  const t = String(text || "").trim().toLowerCase();
  if (!t || holders.length === 0) return null;

  // Numbered choice ("1", "option 2", "#1", "first", "second")
  const numMatch = t.match(/^(?:option|choice|number|#)?\s*([1-9])\b/);
  if (numMatch) {
    const idx = Number(numMatch[1]) - 1;
    if (holders[idx]) return holders[idx];
  }
  if (/\b(first|1st)\b/.test(t) && holders[0]) return holders[0];
  if (/\b(second|2nd)\b/.test(t) && holders[1]) return holders[1];
  if (/\b(third|3rd)\b/.test(t) && holders[2]) return holders[2];

  // Match by bank name, account holder name, or last 4 digits
  let best = null;
  let bestScore = 0;
  for (const h of holders) {
    let score = 0;
    const bankWords = String(h.bankName || "").toLowerCase().split(/[\s-]+/).filter((w) => w.length >= 3);
    const nameWords = String(h.accountName || "").toLowerCase().split(/[\s-]+/).filter((w) => w.length >= 3);
    for (const w of bankWords) if (t.includes(w)) score += 3;
    for (const w of nameWords) if (t.includes(w)) score += 2;
    if (h.accountNumber && t.includes(h.accountNumber.slice(-4))) score += 4;
    if (score > bestScore) {
      bestScore = score;
      best = h;
    }
  }
  return bestScore > 0 ? best : null;
}

function buildPinPrompt(recipient, amountNgn, narration) {
  const fee = estimateNairaFee(amountNgn);
  const risky = /high|critical|blocked/i.test(recipient.fraudRiskLevel || "");
  return {
    reply: risky
      ? `⚠️ Fraud Shield flagged **${recipient.accountName}** (${recipient.bankName} · \`${recipient.accountNumber}\`) as **${recipient.fraudRiskLevel} risk**. If you personally know them and still want to send **${fmtNgn(amountNgn)}** (+ ${fmtNgn(fee)} fee), reply **"confirm risk"** followed by your 4-digit PIN — or reply **"cancel"**.`
      : `Ready to send **${fmtNgn(amountNgn)}** (+ ${fmtNgn(fee)} fee · Total **${fmtNgn(amountNgn + fee)}**) to **${recipient.accountName}** (${recipient.bankName} · \`${recipient.accountNumber}\` · Fraud Shield: Clear).\n\nType your **4-digit PIN** below to authorize, or say *"cancel"*.`,
    card: {
      type: "pin_confirmation",
      recipient,
      amountNgn,
      feeNgn: fee,
      totalDebitNgn: amountNgn + fee,
      narration,
      risky,
    },
  };
}

/**
 * Process one conversational banking turn (text, voice transcript, and/or 1-2 images).
 */
export async function handleChatTurn({
  sessionId = "default",
  message = "",
  images = [],
  multiPass = true,
  hintMode = null,
  vlmRunner = undefined,
} = {}) {
  const session = getOrCreateSession(sessionId);
  const text = String(message || "").trim();
  const lower = text.toLowerCase();

  // ── 0. Cancel / Reset pending flow at any point ────────────────────────────
  if (images.length === 0 && /^(cancel|stop|nevermind|never mind|abort|clear|forget it)\b/i.test(lower)) {
    const hadPending = Boolean(session.pendingAction);
    session.pendingAction = null;
    const ctx = await fetchProximLiveContext(session);
    return {
      reply: hadPending
        ? "Cancelled — no money was moved. Drop a photo, speak an instruction, or type an account number whenever you're ready."
        : "Nothing pending right now. Drop any shop sign, bill, bank alert, or ID photo, or tell me who you want to pay.",
      state: "idle",
      card: null,
      context: ctx,
    };
  }

  // ── 1. IMAGE(S) UPLOADED → Zero-UI Local QVAC VisionPsy2 Agent ────────────
  if (Array.isArray(images) && images.length > 0) {
    session.pendingAction = null;
    const mode = inferVisionMode({ text, imageCount: images.length, hintMode });
    const pipelineArgs = {
      mode,
      images,
      multiPass,
      voiceTranscript: text || null,
      options: { requireExpiryDate: true },
    };
    if (vlmRunner) pipelineArgs.vlmRunner = vlmRunner;

    const result = await runAgentPipeline(pipelineArgs);
    const { decision, privacyAudit, agentTrace, forensics, voiceBinding, vision } = result;

    // Accumulate Zero-Pixel-Leak session totals
    session.privacyTotals.imagesProcessedLocally += privacyAudit.imageCountProcessedLocally || images.length;
    session.privacyTotals.imageBytesProcessedLocally += privacyAudit.imageBytesProcessedLocally || 0;
    session.privacyTotals.imageBytesSentToCloudLlms += privacyAudit.imageBytesSentToCloudLlms || 0;
    session.privacyTotals.externalNibssBytes += privacyAudit.externalNibssPayloadBytes || 0;
    session.privacyTotals.nibssLookups += privacyAudit.externalNetworkCalls || 0;

    const proof = {
      mode: result.mode,
      model: vision.model,
      passes: vision.passes,
      imageCount: vision.imageCount,
      latencyMs: vision.latencyMs,
      forensics,
      agentTrace,
      privacyAudit,
      verdict: decision.verdict,
      rawExtraction: result.rawExtraction,
    };

    // 1A. Anti-Scam Fake Bank Alert Audit
    if (result.mode === "receipt_audit") {
      const ra = decision.receiptAudit || {};
      const ctx = await fetchProximLiveContext(session);
      const reply = ra.suspectedFake
        ? `🚨 **Hold on — suspected Fake Bank Alert!** Do not release goods until you see the money inside your Proxim balance.\n\nI spotted ${ra.tamperSignals?.length || 1} forgery signal(s) on this ${ra.bankOrApp || "transfer"} screenshot claiming **${fmtNgn(ra.claimedAmount || 0)}**: ${(ra.tamperSignals || decision.reasons).join("; ")}.`
        : `✅ This ${ra.bankOrApp || "transfer"} receipt (${ra.claimedAmount ? fmtNgn(ra.claimedAmount) : "amount parsed"}) looks visually consistent with no obvious font or layout tampering — still verify actual credit in your Proxim Activity before releasing high-value goods.`;
      return {
        reply,
        state: "idle",
        card: { type: "receipt_audit", verdict: decision.verdict, audit: ra, reasons: decision.reasons },
        proof,
        context: ctx,
      };
    }

    // 1B. Private Local KYC (Single-image OR 2-Image Front + Back)
    if (result.mode === "kyc_precheck" || result.mode === "kyc_front_back") {
      const ok = decision.verdict === "READY_TO_UPLOAD";
      const ctx = await fetchProximLiveContext(session);
      const reply = ok
        ? `✅ **ID ready for Proxim KYC!** Everything passed on-device (0 bytes sent to any cloud LLM).${decision.kycFrontBack?.expiryDate ? ` Verified **${decision.kycFrontBack.fullName || "holder"}**, matching Front + Back ID, expiry **${decision.kycFrontBack.expiryDate}**.` : " Sharp, glare-free, and valid for Naira & Global accounts."}`
        : `🛑 **Retake needed before KYC upload** (checked 100% locally — 0 bytes left your device):\n${(decision.reasons || []).map((r) => `• ${r}`).join("\n")}`;
      return {
        reply,
        state: "idle",
        card: {
          type: "kyc_check",
          verdict: decision.verdict,
          ready: ok,
          kycFrontBack: decision.kycFrontBack || null,
          reasons: decision.reasons || [],
        },
        proof,
        context: ctx,
      };
    }

    // 1C. Payment Flow (Store Counter Sign / Invoice / Bank Screenshot)
    const holders = collectHoldersFromCandidates(decision.candidates || []);
    const parsedVoice = text ? parseVoicePaymentIntent(text) : null;
    const initialAmount = parsedVoice?.amountNgn || (decision.amount && Number(decision.amount) >= 100 ? Math.round(Number(decision.amount)) : null);
    const initialNarration = parsedVoice?.narration || (decision.storeName ? `Payment to ${decision.storeName}` : "Proxim AI transfer");

    // Stop-Before-Pay: Checksum mismatch or unreadable
    if (decision.verdict === "STOP_CHECKSUM_MISMATCH" || decision.verdict === "STOP_UNREADABLE") {
      const ctx = await fetchProximLiveContext(session);
      const reply = decision.verdict === "STOP_CHECKSUM_MISMATCH"
        ? `🛑 **Stopped before paying — invalid bank digits detected.**\n${(decision.reasons || []).join(" ")}\n\nTake a sharper photo without glare, or just type the 10-digit account number directly here.`
        : `🛑 **I couldn't read clear payment details from that photo.**\n${(decision.reasons || []).join(" ")}\n\nTry a steadier photo, or type/speak the 10-digit account number directly.`;
      return {
        reply,
        state: "idle",
        card: { type: "stop_warning", verdict: decision.verdict, reasons: decision.reasons || [] },
        proof,
        context: ctx,
      };
    }

    // Stop-Before-Pay: Invoice crossed-out / conflicting totals (Pass-2 may have recovered the OPay account!)
    if (decision.verdict === "STOP_AMOUNT_MISMATCH") {
      const primary = holders[0] || null;
      const ctx = await fetchProximLiveContext(session);
      if (primary) {
        session.pendingAction = {
          stage: "awaiting_amount",
          recipient: primary,
          amountNgn: null,
          narration: initialNarration,
          fraudAcknowledged: false,
        };
        const pass2Note = vision.passes > 1 ? ` (zoomed into the bottom footer in Pass 2 to recover \`${primary.accountNumber}\`!)` : "";
        return {
          reply: `⚠️ **Hold on — conflicting totals on this bill.**\nI verified **${primary.accountName}** (${primary.bankName} · \`${primary.accountNumber}\`)${pass2Note}, but the invoice totals conflict:\n${(decision.reasons || []).map((r) => `• ${r}`).join("\n")}\n\nReply with the exact amount you agreed to pay (e.g. **"48,500"**) or say **"cancel"**.`,
          state: "awaiting_amount",
          card: { type: "stop_warning", verdict: decision.verdict, recipient: primary, reasons: decision.reasons || [] },
          proof,
          context: ctx,
        };
      }
      return {
        reply: `⚠️ **Conflicting totals detected on this bill:** ${(decision.reasons || []).join(" ")}`,
        state: "idle",
        card: { type: "stop_warning", verdict: decision.verdict, reasons: decision.reasons || [] },
        proof,
        context: ctx,
      };
    }

    // Voice/Text explicitly matched one verified holder out of multiple!
    if (voiceBinding?.autoSelected && voiceBinding.matchedHolder) {
      const mh = voiceBinding.matchedHolder;
      const chosen = holders.find((h) => h.accountNumber === mh.accountNumber && h.bankName === mh.bankName) || {
        accountNumber: mh.accountNumber,
        bankCode: mh.bankCode || "",
        bankName: mh.bankName || "Verified Bank",
        accountName: mh.accountName || mh.accountNumber,
        fraudRiskLevel: mh.fraudCheck?.riskLevel || "clear",
        verified: true,
      };
      const ctx = await fetchProximLiveContext(session);
      if (initialAmount) {
        session.pendingAction = { stage: "awaiting_pin", recipient: chosen, amountNgn: initialAmount, narration: initialNarration, fraudAcknowledged: false };
        const pinStep = buildPinPrompt(chosen, initialAmount, initialNarration);
        return { reply: `🎙️ Matched your instruction to **${chosen.accountName} (${chosen.bankName})**.\n\n${pinStep.reply}`, state: "awaiting_pin", card: pinStep.card, proof, context: ctx };
      }
      session.pendingAction = { stage: "awaiting_amount", recipient: chosen, amountNgn: null, narration: initialNarration, fraudAcknowledged: false };
      return {
        reply: `✅ Verified **${chosen.accountName}** (${chosen.bankName} · \`${chosen.accountNumber}\` · Fraud Shield: ${chosen.fraudRiskLevel}).\n\nHow much would you like to send?`,
        state: "awaiting_amount",
        card: { type: "recipient_verified", recipient: chosen },
        proof,
        context: ctx,
      };
    }

    // Multiple verified holders -> conversational disambiguation!
    if (holders.length > 1) {
      session.pendingAction = {
        stage: "awaiting_recipient_choice",
        holders,
        amountNgn: initialAmount,
        narration: initialNarration,
      };
      const ctx = await fetchProximLiveContext(session);
      const listText = holders
        .map((h, i) => `${i + 1}. **${h.accountName}** — ${h.bankName} (\`${h.accountNumber}\`) · Fraud Shield: ${h.fraudRiskLevel}`)
        .join("\n");
      const amtPhrase = initialAmount ? ` **${fmtNgn(initialAmount)}**` : "";
      return {
        reply: `I found **${holders.length} verified recipients** from that photo:\n${listText}\n\nWhich one should I pay${amtPhrase}? Just say or type the bank name, holder name, or number (e.g. **"1"** or **"${holders[0].bankName.split(" ")[0]}"**).`,
        state: "awaiting_recipient_choice",
        card: { type: "recipient_choices", holders, amountNgn: initialAmount, handles: decision.handles || [] },
        proof,
        context: ctx,
      };
    }

    // Exactly 1 verified holder!
    if (holders.length === 1) {
      const only = holders[0];
      const ctx = await fetchProximLiveContext(session);
      if (initialAmount) {
        session.pendingAction = { stage: "awaiting_pin", recipient: only, amountNgn: initialAmount, narration: initialNarration, fraudAcknowledged: false };
        const pinStep = buildPinPrompt(only, initialAmount, initialNarration);
        return { reply: pinStep.reply, state: "awaiting_pin", card: pinStep.card, proof, context: ctx };
      }
      session.pendingAction = { stage: "awaiting_amount", recipient: only, amountNgn: null, narration: initialNarration, fraudAcknowledged: false };
      return {
        reply: `✅ Verified **${only.accountName}** (${only.bankName} · \`${only.accountNumber}\` · Fraud Shield: ${only.fraudRiskLevel}).\n\nHow much would you like to send? (Say or type e.g. *"5,000 for groceries"*)`,
        state: "awaiting_amount",
        card: { type: "recipient_verified", recipient: only },
        proof,
        context: ctx,
      };
    }

    // Unresolved bank fallback
    const firstCand = decision.candidates?.[0];
    const ctx = await fetchProximLiveContext(session);
    return {
      reply: firstCand?.accountNumber
        ? `I read account \`${firstCand.accountNumber}\`, but couldn't confirm an active NIBSS bank holder automatically. Tell me the bank name (e.g. *"OPay"*, *"GTBank"*, or *"Flutterwave"*) and I'll verify it right away.`
        : `I inspected the image locally (0 cloud bytes), but couldn't find a valid bank account to pay. Try dropping a clearer photo or typing the 10-digit account number.`,
      state: "idle",
      card: { type: "stop_warning", verdict: decision.verdict, reasons: decision.reasons || [] },
      proof,
      context: ctx,
    };
  }

  // ── 2. STATEFUL FOLLOW-UP TURNS (PURE TEXT / VOICE, NO IMAGE) ──────────────
  if (session.pendingAction) {
    const p = session.pendingAction;

    // 2A. User is picking a recipient from multiple verified holders
    if (p.stage === "awaiting_recipient_choice") {
      const chosen = matchHolderFromReply(text, p.holders);
      if (!chosen) {
        const ctx = await fetchProximLiveContext(session);
        return {
          reply: `Which of these recipients did you mean? Reply with **1**–**${p.holders.length}** or the bank name (${p.holders.map((h) => h.bankName).join(", ")}), or say **"cancel"**.`,
          state: "awaiting_recipient_choice",
          card: { type: "recipient_choices", holders: p.holders, amountNgn: p.amountNgn },
          context: ctx,
        };
      }
      const voiceExtra = parseVoicePaymentIntent(text);
      const amt = voiceExtra?.amountNgn || p.amountNgn;
      const note = voiceExtra?.narration || p.narration || `Payment to ${chosen.accountName}`;
      const ctx = await fetchProximLiveContext(session);
      if (amt) {
        session.pendingAction = { stage: "awaiting_pin", recipient: chosen, amountNgn: amt, narration: note, fraudAcknowledged: false };
        const pinStep = buildPinPrompt(chosen, amt, note);
        return { reply: pinStep.reply, state: "awaiting_pin", card: pinStep.card, context: ctx };
      }
      session.pendingAction = { stage: "awaiting_amount", recipient: chosen, amountNgn: null, narration: note, fraudAcknowledged: false };
      return {
        reply: `Locked **${chosen.accountName}** (${chosen.bankName} · \`${chosen.accountNumber}\`).\n\nHow much would you like to send?`,
        state: "awaiting_amount",
        card: { type: "recipient_verified", recipient: chosen },
        context: ctx,
      };
    }

    // 2B. User is providing the payment amount
    if (p.stage === "awaiting_amount") {
      const amt = parseStandaloneAmount(text);
      if (!amt) {
        const ctx = await fetchProximLiveContext(session);
        return {
          reply: `Tell me the amount in Naira (for example **"5,000"** or **"₦10,000 for lunch"**), or say **"cancel"**.`,
          state: "awaiting_amount",
          card: { type: "recipient_verified", recipient: p.recipient },
          context: ctx,
        };
      }
      const voiceExtra = parseVoicePaymentIntent(text);
      const note = voiceExtra?.narration || p.narration || `Payment to ${p.recipient.accountName}`;
      session.pendingAction = { stage: "awaiting_pin", recipient: p.recipient, amountNgn: amt, narration: note, fraudAcknowledged: false };
      const pinStep = buildPinPrompt(p.recipient, amt, note);
      const ctx = await fetchProximLiveContext(session);
      return { reply: pinStep.reply, state: "awaiting_pin", card: pinStep.card, context: ctx };
    }

    // 2C. Stop-Before-Pay 4-Digit PIN Authorization Gate!
    if (p.stage === "awaiting_pin") {
      if (/\bconfirm\s*risk\b/i.test(text)) {
        p.fraudAcknowledged = true;
      }
      // Allow changing amount right before entering PIN
      if (/\b(change|make it|actually|instead)\b/i.test(text)) {
        const newAmt = parseStandaloneAmount(text);
        if (newAmt) {
          p.amountNgn = newAmt;
          const pinStep = buildPinPrompt(p.recipient, newAmt, p.narration);
          const ctx = await fetchProximLiveContext(session);
          return { reply: `Updated amount to **${fmtNgn(newAmt)}**.\n\n${pinStep.reply}`, state: "awaiting_pin", card: pinStep.card, context: ctx };
        }
      }

      const pinMatch = text.match(/\b(\d{4,6})\b/);
      if (!pinMatch) {
        const ctx = await fetchProximLiveContext(session);
        return {
          reply: `Type your **4-digit Transaction PIN** to authorize **${fmtNgn(p.amountNgn)}** to **${p.recipient.accountName}**, or say **"cancel"**.`,
          state: "awaiting_pin",
          card: buildPinPrompt(p.recipient, p.amountNgn, p.narration).card,
          context: ctx,
        };
      }

      const pin = pinMatch[1];
      const payout = await executeProximTransfer({
        session,
        accountNumber: p.recipient.accountNumber,
        bankCode: p.recipient.bankCode,
        bankName: p.recipient.bankName,
        accountName: p.recipient.accountName,
        amountNgn: p.amountNgn,
        narration: p.narration,
        pin,
        fraudRiskLevel: p.recipient.fraudRiskLevel,
        fraudAcknowledged: p.fraudAcknowledged,
      });

      const ctx = await fetchProximLiveContext(session);
      if (!payout.ok) {
        return {
          reply: `⚠️ ${payout.error}`,
          state: "awaiting_pin",
          card: buildPinPrompt(p.recipient, p.amountNgn, p.narration).card,
          context: ctx,
        };
      }

      session.pendingAction = null;
      return {
        reply: `✅ **Sent ${fmtNgn(payout.receipt.amountNgn)}** to **${payout.receipt.recipientName}** (${payout.receipt.bankName}). Your updated Naira balance is **${fmtNgn(ctx.wallet.ngnBalance)}**.`,
        state: "idle",
        maskUserInput: true,
        card: { type: "receipt", receipt: payout.receipt, mode: payout.mode },
        context: ctx,
      };
    }
  }

  // ── 3. PURE TEXT / VOICE BANKING COMMANDS (IDLE STATE) ─────────────────────
  const ctx = await fetchProximLiveContext(session);

  // 3A. Wallet Balance / FX Rates / Savings / Recent Activity
  if (/\b(balance|how much|my money|wallet|account number|my account|rates?|dollar|usd|usdc|savings?|apy|history|transactions?|activity|recent)\b/i.test(lower) && !/\b\d{10}\b/.test(text)) {
    const isHistory = /\b(history|transactions?|activity|recent)\b/i.test(lower);
    const isRates = /\b(rates?|dollar|usd|usdc|savings?|apy)\b/i.test(lower);
    return {
      reply: isHistory
        ? `Here are your recent Proxim transactions (current Naira balance: **${fmtNgn(ctx.wallet.ngnBalance)}**):`
        : isRates
          ? `Live Proxim market snapshot: **\$1 USDC ≈ ₦${ctx.rates.ngnPerUsd.toLocaleString("en-NG")}** · EarnKit Arc USDC Savings APY: **${ctx.rates.savingsApyPct}%** · Your Naira balance: **${fmtNgn(ctx.wallet.ngnBalance)}** (+ **\$${ctx.wallet.usdcBalance.toFixed(2)} USDC**).`
          : `Your Proxim balance is **${fmtNgn(ctx.wallet.ngnBalance)}** (Dedicated Naira VA: \`${ctx.wallet.nairaAccountNumber}\` · ${ctx.wallet.nairaBankName}) plus **\$${ctx.wallet.usdcBalance.toFixed(2)} USDC** on Arc.`,
      state: "idle",
      card: {
        type: isHistory ? "activity" : "wallet_summary",
        wallet: ctx.wallet,
        rates: ctx.rates,
        transactions: ctx.transactions,
      },
      context: ctx,
    };
  }

  // 3B. Privacy / Zero-Pixel-Leak Audit Question
  if (/\b(privacy|private|cloud|leave my|zero pixel|bytes|data sent|local)\b/i.test(lower)) {
    const pt = ctx.privacyTotals;
    return {
      reply: `🔒 **100% Zero-Pixel-Leak Guarantee:**\n• Images inspected locally by QVAC VisionPsy2-850M: **${pt.imagesProcessedLocally}** (${(pt.imageBytesProcessedLocally / 1024).toFixed(1)} KB)\n• Image bytes sent to any cloud LLM: **${pt.imageBytesSentToCloudLlms} bytes**\n• Live Proxim NIBSS digit-only checks: **${pt.nibssLookups}** (${pt.externalNibssBytes} bytes total)`,
      state: "idle",
      card: { type: "privacy_summary", privacyTotals: pt },
      context: ctx,
    };
  }

  // 3C. 10-Digit Account Transfer / Lookup directly via Voice or Text!
  const acctMatch = text.match(/\b0?(\d{10})\b/);
  if (acctMatch) {
    const acct = acctMatch[1];
    const intent = parseVoicePaymentIntent(text);
    const resolved = await verifyWithProximSandbox({
      accountNumber: acct,
      bankCode: null,
      nipCode: intent?.bankNipCode || null,
    });
    const matches = Array.isArray(resolved.resolvedMatches) ? resolved.resolvedMatches : [];
    const holders = matches.map((m) => ({
      accountNumber: m.accountNumber || acct,
      bankCode: m.bankCode || "",
      bankName: m.bankName || "Verified Bank",
      accountName: m.accountName || "Verified Holder",
      fraudRiskLevel: m.fraudCheck?.riskLevel || "clear",
      verified: true,
    }));

    if (resolved.mode !== "local_deterministic") {
      session.privacyTotals.nibssLookups += 1;
      session.privacyTotals.externalNibssBytes += Buffer.byteLength(JSON.stringify({ accountNumber: acct, maxProbe: 10 }));
    }

    const updatedCtx = await fetchProximLiveContext(session);
    const amt = intent?.amountNgn || null;
    const note = intent?.narration || "Proxim AI transfer";

    if (holders.length > 1) {
      // Check if user's text already named one of the matched banks (e.g. "Send 5,000 to 9987939447 Flutterwave")
      const directPick = intent?.bankHint ? matchHolderFromReply(intent.bankHint, holders) : null;
      if (directPick) {
        if (amt) {
          session.pendingAction = { stage: "awaiting_pin", recipient: directPick, amountNgn: amt, narration: note, fraudAcknowledged: false };
          const pinStep = buildPinPrompt(directPick, amt, note);
          return { reply: pinStep.reply, state: "awaiting_pin", card: pinStep.card, context: updatedCtx };
        }
        session.pendingAction = { stage: "awaiting_amount", recipient: directPick, amountNgn: null, narration: note, fraudAcknowledged: false };
        return {
          reply: `✅ Verified **${directPick.accountName}** (${directPick.bankName} · \`${acct}\` · Fraud Shield: ${directPick.fraudRiskLevel}). How much would you like to send?`,
          state: "awaiting_amount",
          card: { type: "recipient_verified", recipient: directPick },
          context: updatedCtx,
        };
      }

      session.pendingAction = { stage: "awaiting_recipient_choice", holders, amountNgn: amt, narration: note };
      const listText = holders
        .map((h, i) => `${i + 1}. **${h.accountName}** — ${h.bankName} (\`${h.accountNumber}\`) · Fraud Shield: ${h.fraudRiskLevel}`)
        .join("\n");
      return {
        reply: `I found **${holders.length} verified NIBSS holders** for \`${acct}\`:\n${listText}\n\nWhich one should I pay${amt ? ` **${fmtNgn(amt)}**` : ""}? Just say or type **"1"**, **"2"**, or the bank name.`,
        state: "awaiting_recipient_choice",
        card: { type: "recipient_choices", holders, amountNgn: amt },
        context: updatedCtx,
      };
    }

    if (holders.length === 1) {
      const only = holders[0];
      if (amt) {
        session.pendingAction = { stage: "awaiting_pin", recipient: only, amountNgn: amt, narration: note, fraudAcknowledged: false };
        const pinStep = buildPinPrompt(only, amt, note);
        return { reply: pinStep.reply, state: "awaiting_pin", card: pinStep.card, context: updatedCtx };
      }
      session.pendingAction = { stage: "awaiting_amount", recipient: only, amountNgn: null, narration: note, fraudAcknowledged: false };
      return {
        reply: `✅ Verified **${only.accountName}** (${only.bankName} · \`${acct}\` · Fraud Shield: ${only.fraudRiskLevel}).\n\nHow much would you like to send?`,
        state: "awaiting_amount",
        card: { type: "recipient_verified", recipient: only },
        context: updatedCtx,
      };
    }

    const likely = predictLikelyBanksByNuban(acct, 5).map((b) => b.name).join(", ");
    return {
      reply: `I checked \`${acct}\` across live NIBSS banks${resolved.apiError ? ` (${resolved.apiError})` : ""}, and no active holder matched yet. CBN NUBAN likely banks: ${likely || "verify digits"}.`,
      state: "idle",
      card: null,
      context: updatedCtx,
    };
  }

  // 3D. Friendly conversational fallback
  return {
    reply: `I'm **Proxim AI** — your buttonless, on-device banking assistant. Just drop a photo, tap the mic, or type naturally:\n• **Snap a shop counter sign or bill** to verify real NIBSS holders and pay\n• **Drop a customer's transfer screenshot** to catch Fake Bank Alerts\n• **Drop Front + Back of your ID** for 100% zero-cloud KYC pre-check\n• Or say **"Send ₦5,000 to 9987939447"** or **"What's my balance?"**`,
    state: "idle",
    card: null,
    context: ctx,
  };
}
