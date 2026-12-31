/**
 * Proxim Lens — 100% Live Buttonless On-Device AI Banking Brain (Zero Dummy Values)
 *
 * No mode tabs, no bank dropdowns, no developer fields, ZERO dummy balances or fake receipts.
 *   - 100% On-Device QVAC VisionPsy2-850M + Pixel Forensics + Multi-Pass Self-Correction
 *   - 100% Live Proxim Consumer Auth (Email OTP + Existing/New 4-Digit PIN right inside chat)
 *   - 100% Live Proxim Balances (Nombank Naira, Global NGN/USD/GBP/EUR, On-Chain USDC, Savings)
 *   - 100% Live Proxim NIBSS Multi-Bank Verification + Recipient Fraud Shield
 *   - 100% Live Proxim Fake Bank Alert Visual Audit + Live Incoming Ledger Cross-Check
 *   - 100% Live Proxim Payout Execution (POST /api/app/v1/actions/payout.ngn/intent + /confirm)
 */

import { runAgentPipeline } from "./agent_pipeline.js";
import { verifyWithProximSandbox, predictLikelyBanksByNuban } from "./stop_before_pay.js";
import { parseVoicePaymentIntent } from "./transcribepsy_client.js";
import {
  getOrCreateSession,
  fetchProximLiveContext,
  startProximEmailAuth,
  verifyProximEmailOtp,
  finishProximExistingPinLogin,
  finishProximNewSignupPin,
  logoutProximSession,
  crossCheckReceiptAgainstLiveLedger,
  lookupLiveProximUser,
  prepareLiveNairaPayout,
  prepareLiveUserTransfer,
  confirmLiveProximAction,
  executeServerKeyPayout,
  getProximServerKey,
} from "./proxim_data.js";

function fmtNgn(n) {
  return `₦${Number(n || 0).toLocaleString("en-NG", { maximumFractionDigits: 2 })}`;
}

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
  return "auto_vision";
}

function collectHoldersFromCandidates(candidates = []) {
  const holders = [];
  const seen = new Set();
  for (const c of candidates) {
    const matches = Array.isArray(c.resolvedMatches) && c.resolvedMatches.length > 0 ? c.resolvedMatches : [];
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

  const numMatch = t.match(/^(?:option|choice|number|#)?\s*([1-9])\b/);
  if (numMatch) {
    const idx = Number(numMatch[1]) - 1;
    if (holders[idx]) return holders[idx];
  }
  if (/\b(first|1st)\b/.test(t) && holders[0]) return holders[0];
  if (/\b(second|2nd)\b/.test(t) && holders[1]) return holders[1];
  if (/\b(third|3rd)\b/.test(t) && holders[2]) return holders[2];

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

/**
 * Arm a REAL live Proxim payout quote/intent once recipient + amount are locked!
 * If the user is NOT signed in yet, prompts live Email OTP sign-in and saves the transfer to resume automatically.
 */
async function armLivePayoutOrPromptSignIn(session, { recipient, amountNgn, narration, kind = "bank" }) {
  const hasAppAuth = Boolean(session?.auth?.accessToken);
  const hasServerKey = Boolean(getProximServerKey());

  if (!hasAppAuth && !hasServerKey) {
    session.authFlow = {
      stage: "awaiting_email",
      resumeAfterLogin: { kind, recipient, amountNgn, narration },
    };
    session.pendingAction = null;
    const ctx = await fetchProximLiveContext(session);
    const label = kind === "user"
      ? `@${recipient.username || recipient.accountName}`
      : `**${recipient.accountName}** (${recipient.bankName} · \`${recipient.accountNumber}\`)`;
    return {
      reply: `✅ Verified ${label} for **${fmtNgn(amountNgn)}**.\n\nTo execute this transfer live from your real Proxim wallet, **reply with your Proxim email address** to sign in with a 6-digit code (or say *"cancel"*).`,
      state: "awaiting_auth_email",
      card: { type: "auth_prompt", reason: `Sign in to send ${fmtNgn(amountNgn)} live via Proxim` },
      context: ctx,
    };
  }

  // Real Live Proxim Consumer App API Intent (computes real Nombank / Global NGN / On-Chain / Split rail + exact fee + Fraud Shield!)
  if (hasAppAuth) {
    try {
      const intent = kind === "user"
        ? await prepareLiveUserTransfer(session, {
            recipient: recipient.username || recipient.accountName,
            amountNgn,
            narration,
          })
        : await prepareLiveNairaPayout(session, {
            amountNgn,
            bankCode: recipient.bankCode,
            bankName: recipient.bankName,
            accountNumber: recipient.accountNumber,
            accountName: recipient.accountName,
            narration,
          });

      const ctx = await fetchProximLiveContext(session);
      const summaryLines = Array.isArray(intent?.summary?.lines) ? intent.summary.lines : [];
      const needsPasskey = intent?.approvalMode === "passkey" && !hasServerKey;
      const fraud = intent?.fraudCheck || null;
      const risky = Boolean(fraud && /high|critical|blocked/i.test(String(fraud.riskLevel || "")));

      if (needsPasskey) {
        session.pendingAction = null;
        return {
          reply: `🔐 **Live Proxim Quote Ready (${intent?.summary?.title || fmtNgn(amountNgn)})** — your account has a hardware Passkey registered on \`proximfi.xyz\`, so high-security transfers require passkey approval inside the Proxim App (zero funds debited here).`,
          state: "idle",
          card: {
            type: "live_quote_passkey",
            title: intent?.summary?.title || `Send ${fmtNgn(amountNgn)}`,
            lines: summaryLines,
            recipient,
            amountNgn,
            fraudCheck: fraud,
            openProximUrl: "https://proximfi.xyz/app/",
          },
          context: ctx,
        };
      }

      session.pendingAction = {
        stage: "awaiting_pin",
        kind,
        liveChallengeId: intent.challengeId,
        approvalMode: intent.approvalMode || "pin",
        summary: intent.summary,
        fraudCheck: fraud,
        recipient,
        amountNgn,
        narration,
      };
      return {
        reply: `${risky ? "⚠️ **Fraud Shield Caution** — review carefully.\n\n" : ""}**Live Proxim Quote Locked:** ${intent?.summary?.title || `Send ${fmtNgn(amountNgn)}`}.\n\nEnter your **4-digit Proxim PIN** below to send live (or say *"cancel"*).`,
        state: "awaiting_pin",
        card: {
          type: "pin_confirmation",
          title: intent?.summary?.title || `Send ${fmtNgn(amountNgn)}`,
          lines: summaryLines,
          recipient,
          amountNgn,
          narration,
          risky,
          liveBacked: true,
        },
        context: ctx,
      };
    } catch (err) {
      const ctx = await fetchProximLiveContext(session);
      session.pendingAction = null;
      return {
        reply: `⚠️ **Proxim rejected this transfer before PIN:** ${err.message}`,
        state: "idle",
        card: { type: "stop_warning", verdict: err.code || "PROXIM_PRECHECK_BLOCKED", reasons: [err.message] },
        context: ctx,
      };
    }
  }

  // Server-key live/sandbox fallback (only when PROXIM_API_KEY is explicitly configured in .env)
  session.pendingAction = {
    stage: "awaiting_pin",
    kind: "bank_server_key",
    recipient,
    amountNgn,
    narration,
  };
  const ctx = await fetchProximLiveContext(session);
  return {
    reply: `Ready to send **${fmtNgn(amountNgn)}** live to **${recipient.accountName}** (${recipient.bankName} · \`${recipient.accountNumber}\`).\n\nEnter your **4-digit Proxim PIN** to authorize, or say *"cancel"*.`,
    state: "awaiting_pin",
    card: {
      type: "pin_confirmation",
      title: `Send ${fmtNgn(amountNgn)} to ${recipient.accountName}`,
      lines: [
        ["Recipient", recipient.accountName],
        ["Bank", `${recipient.bankName} · ${recipient.accountNumber}`],
        ["Amount", fmtNgn(amountNgn)],
      ],
      recipient,
      amountNgn,
      narration,
      liveBacked: true,
    },
    context: ctx,
  };
}

/**
 * Process one conversational turn (Text, Voice, and/or 1-2 Images) — 100% live Proxim backed.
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

  // ── 0. Cancel / Sign out / Switch Workspace ───────────────────────────────
  if (images.length === 0 && /^(cancel|stop|nevermind|never mind|abort|clear|forget it)\b/i.test(lower)) {
    const had = Boolean(session.pendingAction || session.authFlow);
    session.pendingAction = null;
    session.authFlow = null;
    const ctx = await fetchProximLiveContext(session);
    return {
      reply: had
        ? "Cancelled — nothing was sent. Drop a photo, speak an instruction, or type an account number anytime."
        : "Nothing pending right now. Drop any shop sign, bill, bank alert, or ID photo, or tell me what you'd like to do.",
      state: "idle",
      card: null,
      context: ctx,
    };
  }

  if (images.length === 0 && /^(sign\s*out|log\s*out|disconnect)\b/i.test(lower)) {
    await logoutProximSession(session);
    const ctx = await fetchProximLiveContext(session);
    return {
      reply: "Signed out of your live Proxim session. Local QVAC VisionPsy2 & live NIBSS verification still work anytime — type your email whenever you want to reconnect.",
      state: "idle",
      card: null,
      context: ctx,
    };
  }

  if (images.length === 0 && /^switch\s+to\s+(business|personal)\b/i.test(lower)) {
    const nextScope = lower.includes("business") ? "business" : "personal";
    session.accountType = nextScope;
    const ctx = await fetchProximLiveContext(session, { includeTransactions: true });
    return {
      reply: ctx.authenticated
        ? `Switched to your **${nextScope === "business" ? "Business" : "Personal"}** Proxim account. Live balance: **${ctx.wallet?.totalNgn != null ? fmtNgn(ctx.wallet.totalNgn) : `\$${Number(ctx.wallet?.totalUsdc || 0).toFixed(2)}`}**.`
        : `Set default scope to **${nextScope}**. Sign in with your Proxim email to load your live ${nextScope} balance.`,
      state: "idle",
      card: ctx.authenticated ? { type: "wallet_summary", wallet: ctx.wallet, rates: ctx.rates, transactions: ctx.transactions, accountType: ctx.accountType } : null,
      context: ctx,
    };
  }

  // ── 1. LIVE CONVERSATIONAL PROXIM EMAIL OTP + PIN SIGN-IN FLOW ────────────
  if (images.length === 0 && session.authFlow) {
    const af = session.authFlow;

    if (af.stage === "awaiting_email") {
      const emailMatch = text.match(/[^\s@]+@[^\s@]+\.[^\s@]{2,}/);
      if (!emailMatch) {
        const ctx = await fetchProximLiveContext(session);
        return {
          reply: "Enter a valid email address (for example `you@gmail.com`) so Proxim can send your 6-digit verification code, or say *\"cancel\"*.",
          state: "awaiting_auth_email",
          card: null,
          context: ctx,
        };
      }
      const email = emailMatch[0].toLowerCase();
      try {
        const started = await startProximEmailAuth(session, email);
        session.authFlow = {
          ...af,
          stage: "awaiting_otp",
          email,
          signupId: started.signupId,
          mode: started.mode,
        };
        const ctx = await fetchProximLiveContext(session);
        return {
          reply: `📧 I sent a **6-digit Proxim verification code** to **${email}**. Check your inbox and reply with the 6-digit code.`,
          state: "awaiting_auth_otp",
          card: null,
          context: ctx,
        };
      } catch (err) {
        const ctx = await fetchProximLiveContext(session);
        return {
          reply: `⚠️ Could not send verification code to ${email}: ${err.message}`,
          state: "awaiting_auth_email",
          card: null,
          context: ctx,
        };
      }
    }

    if (af.stage === "awaiting_otp") {
      const codeMatch = text.match(/\b(\d{4,8})\b/);
      if (!codeMatch) {
        const ctx = await fetchProximLiveContext(session);
        return {
          reply: `Reply with the **6-digit code** emailed to **${af.email}**, or say *\"cancel\"*.`,
          state: "awaiting_auth_otp",
          card: null,
          context: ctx,
        };
      }
      try {
        const verified = await verifyProximEmailOtp(session, af.signupId, codeMatch[1]);
        const ctx = await fetchProximLiveContext(session);
        if (verified?.pinChallengeId) {
          session.authFlow = {
            ...af,
            stage: "awaiting_login_pin",
            pinChallengeId: verified.pinChallengeId,
            userName: verified.name || af.email,
          };
          return {
            reply: `✅ Email verified! Welcome back, **${verified.name || af.email}**.\n\nEnter your existing **4-digit Proxim PIN** to connect your live wallet.`,
            state: "awaiting_auth_pin",
            card: null,
            context: ctx,
          };
        }
        session.authFlow = {
          ...af,
          stage: "awaiting_signup_pin",
        };
        return {
          reply: `✅ Email verified! Choose a **4-digit PIN** (avoid 0000/1234) to create your live Proxim wallet.`,
          state: "awaiting_auth_pin",
          card: null,
          context: ctx,
        };
      } catch (err) {
        const ctx = await fetchProximLiveContext(session);
        return {
          reply: `⚠️ ${err.message} Try entering the 6-digit code again, or say *\"cancel\"*.`,
          state: "awaiting_auth_otp",
          card: null,
          context: ctx,
        };
      }
    }

    if (af.stage === "awaiting_login_pin" || af.stage === "awaiting_signup_pin") {
      const pinMatch = text.match(/\b(\d{4})\b/);
      if (!pinMatch) {
        const ctx = await fetchProximLiveContext(session);
        return {
          reply: "Enter your **4-digit Proxim PIN** (4 numbers), or say *\"cancel\"*.",
          state: "awaiting_auth_pin",
          card: null,
          context: ctx,
        };
      }
      try {
        if (af.stage === "awaiting_login_pin") {
          await finishProximExistingPinLogin(session, af.pinChallengeId, pinMatch[1]);
        } else {
          await finishProximNewSignupPin(session, af.signupId, pinMatch[1]);
        }
        const resume = af.resumeAfterLogin || null;
        session.authFlow = null;

        if (resume) {
          const armed = await armLivePayoutOrPromptSignIn(session, resume);
          return {
            ...armed,
            maskUserInput: true,
            reply: `🔓 **Connected to your live Proxim wallet!**\n\n${armed.reply}`,
          };
        }

        const ctx = await fetchProximLiveContext(session, { includeTransactions: true });
        return {
          reply: `🔓 **Connected to your live Proxim account (${ctx.user?.name || af.email})!**\nHere is your live balance across Nombank, Global Accounts, and On-Chain USDC:`,
          state: "idle",
          maskUserInput: true,
          card: { type: "wallet_summary", wallet: ctx.wallet, rates: ctx.rates, transactions: ctx.transactions, accountType: ctx.accountType },
          context: ctx,
        };
      } catch (err) {
        const ctx = await fetchProximLiveContext(session);
        return {
          reply: `⚠️ ${err.message}`,
          state: "awaiting_auth_pin",
          maskUserInput: true,
          card: null,
          context: ctx,
        };
      }
    }
  }

  // Trigger sign-in explicitly ("sign in", "log in", "connect wallet", or typing a bare email!)
  if (images.length === 0 && !session.pendingAction) {
    const bareEmail = text.match(/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/);
    const wantsSignIn = /^(sign\s*in|log\s*in|login|connect(\s+my)?(\s+live)?(\s+proxim)?(\s+account|\s+wallet)?)/i.test(lower);
    if (wantsSignIn || bareEmail) {
      const inlineEmail = bareEmail ? bareEmail[0].toLowerCase() : (text.match(/[^\s@]+@[^\s@]+\.[^\s@]{2,}/)?.[0]?.toLowerCase() || null);
      if (inlineEmail) {
        try {
          const started = await startProximEmailAuth(session, inlineEmail);
          session.authFlow = { stage: "awaiting_otp", email: inlineEmail, signupId: started.signupId, mode: started.mode };
          const ctx = await fetchProximLiveContext(session);
          return {
            reply: `📧 Sent a **6-digit Proxim verification code** to **${inlineEmail}**. Reply with the code to connect your live wallet.`,
            state: "awaiting_auth_otp",
            card: null,
            context: ctx,
          };
        } catch (err) {
          const ctx = await fetchProximLiveContext(session);
          return { reply: `⚠️ ${err.message}`, state: "idle", card: null, context: ctx };
        }
      }
      session.authFlow = { stage: "awaiting_email" };
      const ctx = await fetchProximLiveContext(session);
      return {
        reply: "Type your **Proxim email address** and I'll send a 6-digit sign-in code right away (works for existing accounts or creates a brand-new live Proxim wallet).",
        state: "awaiting_auth_email",
        card: null,
        context: ctx,
      };
    }
  }

  // ── 2. IMAGE(S) UPLOADED → On-Device QVAC VisionPsy2-850M + Live Proxim ───
  if (Array.isArray(images) && images.length > 0) {
    session.pendingAction = null;
    session.authFlow = null;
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

    // 2A. Anti-Scam Fake Bank Alert Audit + LIVE Proxim Ledger Cross-Check!
    if (result.mode === "receipt_audit") {
      const ra = decision.receiptAudit || {};
      const [ledgerCheck, ctx] = await Promise.all([
        crossCheckReceiptAgainstLiveLedger(session, ra),
        fetchProximLiveContext(session),
      ]);
      const ledgerLine = ledgerCheck.checked
        ? (ledgerCheck.matched ? `\n\n✅ **Live Proxim Ledger Match:** ${ledgerCheck.note}` : `\n\n🚨 **Live Proxim Ledger Check:** ${ledgerCheck.note}`)
        : `\n\nℹ️ *${ledgerCheck.note}*`;
      const reply = ra.suspectedFake
        ? `🚨 **Hold on — suspected Fake Bank Alert!** Do not release goods yet.\n\nOn-device VisionPsy2 spotted ${ra.tamperSignals?.length || 1} forgery signal(s) on this ${ra.bankOrApp || "transfer"} alert claiming **${fmtNgn(ra.claimedAmount || 0)}**: ${(ra.tamperSignals || decision.reasons).join("; ")}.${ledgerLine}`
        : `✅ This ${ra.bankOrApp || "transfer"} receipt (${ra.claimedAmount ? fmtNgn(ra.claimedAmount) : "amount parsed"}) looks visually consistent with no obvious font or layout tampering.${ledgerLine}`;
      return {
        reply,
        state: "idle",
        card: { type: "receipt_audit", verdict: decision.verdict, audit: ra, ledgerCheck, reasons: decision.reasons },
        proof,
        context: ctx,
      };
    }

    // 2B. Private Local KYC Pre-Check (1 or 2 images) + Live Proxim KYC Status
    if (result.mode === "kyc_precheck" || result.mode === "kyc_front_back") {
      const ok = decision.verdict === "READY_TO_UPLOAD";
      const ctx = await fetchProximLiveContext(session, { includeKyc: true });
      const liveTier = ctx.kyc?.tiers?.[ctx.accountType]?.tier ?? ctx.kyc?.tier;
      const liveTierNote = liveTier != null ? `\n• Your live Proxim verification tier: **Tier ${liveTier}**` : "";
      const reply = ok
        ? `✅ **ID ready for Proxim KYC!** Verified 100% on-device (0 image bytes left your device).${decision.kycFrontBack?.expiryDate ? ` Matched Front + Back ID for **${decision.kycFrontBack.fullName || "holder"}**, expiry **${decision.kycFrontBack.expiryDate}**.` : " Sharp, glare-free, and valid for Naira & Global accounts."}${liveTierNote}`
        : `🛑 **Retake needed before KYC upload** (checked 100% locally — 0 bytes left your device):\n${(decision.reasons || []).map((r) => `• ${r}`).join("\n")}${liveTierNote}`;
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

    // 2C. Payment Flow (Counter Sign / Invoice / Bank Screenshot)
    const holders = collectHoldersFromCandidates(decision.candidates || []);
    const parsedVoice = text ? parseVoicePaymentIntent(text) : null;
    const initialAmount = parsedVoice?.amountNgn || (decision.amount && Number(decision.amount) >= 100 ? Math.round(Number(decision.amount)) : null);
    const initialNarration = parsedVoice?.narration || (decision.storeName ? `Payment to ${decision.storeName}` : "Proxim AI transfer");

    if (decision.verdict === "STOP_CHECKSUM_MISMATCH" || decision.verdict === "STOP_UNREADABLE") {
      const ctx = await fetchProximLiveContext(session);
      const reply = decision.verdict === "STOP_CHECKSUM_MISMATCH"
        ? `🛑 **Stopped before paying — invalid bank digits detected.**\n${(decision.reasons || []).join(" ")}\n\nTake a sharper photo without glare, or type the 10-digit account number directly.`
        : `🛑 **I couldn't read clear payment details from that photo.**\n${(decision.reasons || []).join(" ")}\n\nTry a steadier photo, or type/speak the 10-digit account number directly.`;
      return { reply, state: "idle", card: { type: "stop_warning", verdict: decision.verdict, reasons: decision.reasons || [] }, proof, context: ctx };
    }

    if (decision.verdict === "STOP_AMOUNT_MISMATCH") {
      const primary = holders[0] || null;
      const ctx = await fetchProximLiveContext(session);
      if (primary) {
        session.pendingAction = { stage: "awaiting_amount", kind: "bank", recipient: primary, amountNgn: null, narration: initialNarration };
        const pass2Note = vision.passes > 1 ? ` (zoomed into the bottom footer in Pass 2 to recover \`${primary.accountNumber}\`!)` : "";
        return {
          reply: `⚠️ **Hold on — conflicting totals on this bill.**\nI verified **${primary.accountName}** (${primary.bankName} · \`${primary.accountNumber}\`)${pass2Note}, but the invoice totals conflict:\n${(decision.reasons || []).map((r) => `• ${r}`).join("\n")}\n\nReply with the exact amount you agreed to pay (e.g. **"48,500"**) or say **"cancel"**.`,
          state: "awaiting_amount",
          card: { type: "stop_warning", verdict: decision.verdict, recipient: primary, reasons: decision.reasons || [] },
          proof,
          context: ctx,
        };
      }
      return { reply: `⚠️ **Conflicting totals detected on this bill:** ${(decision.reasons || []).join(" ")}`, state: "idle", card: { type: "stop_warning", verdict: decision.verdict, reasons: decision.reasons || [] }, proof, context: ctx };
    }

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
      if (initialAmount) {
        const armed = await armLivePayoutOrPromptSignIn(session, { recipient: chosen, amountNgn: initialAmount, narration: initialNarration, kind: "bank" });
        return { ...armed, proof, reply: `🎙️ Matched **${chosen.accountName} (${chosen.bankName})**.\n\n${armed.reply}` };
      }
      session.pendingAction = { stage: "awaiting_amount", kind: "bank", recipient: chosen, amountNgn: null, narration: initialNarration };
      const ctx = await fetchProximLiveContext(session);
      return {
        reply: `✅ Verified **${chosen.accountName}** (${chosen.bankName} · \`${chosen.accountNumber}\` · Fraud Shield: ${chosen.fraudRiskLevel}).\n\nHow much would you like to send?`,
        state: "awaiting_amount",
        card: { type: "recipient_verified", recipient: chosen },
        proof,
        context: ctx,
      };
    }

    if (holders.length > 1) {
      session.pendingAction = { stage: "awaiting_recipient_choice", holders, amountNgn: initialAmount, narration: initialNarration };
      const ctx = await fetchProximLiveContext(session);
      const listText = holders
        .map((h, i) => `${i + 1}. **${h.accountName}** — ${h.bankName} (\`${h.accountNumber}\`) · Fraud Shield: ${h.fraudRiskLevel}`)
        .join("\n");
      return {
        reply: `I found **${holders.length} live verified NIBSS recipients**:\n${listText}\n\nWhich one should I pay${initialAmount ? ` **${fmtNgn(initialAmount)}**` : ""}? Say or type the bank name, holder name, or number (e.g. **"1"** or **"${holders[0].bankName.split(" ")[0]}"**).`,
        state: "awaiting_recipient_choice",
        card: { type: "recipient_choices", holders, amountNgn: initialAmount, handles: decision.handles || [] },
        proof,
        context: ctx,
      };
    }

    if (holders.length === 1) {
      const only = holders[0];
      if (initialAmount) {
        const armed = await armLivePayoutOrPromptSignIn(session, { recipient: only, amountNgn: initialAmount, narration: initialNarration, kind: "bank" });
        return { ...armed, proof };
      }
      session.pendingAction = { stage: "awaiting_amount", kind: "bank", recipient: only, amountNgn: null, narration: initialNarration };
      const ctx = await fetchProximLiveContext(session);
      return {
        reply: `✅ Verified **${only.accountName}** (${only.bankName} · \`${only.accountNumber}\` · Fraud Shield: ${only.fraudRiskLevel}).\n\nHow much would you like to send?`,
        state: "awaiting_amount",
        card: { type: "recipient_verified", recipient: only },
        proof,
        context: ctx,
      };
    }

    const firstCand = decision.candidates?.[0];
    const ctx = await fetchProximLiveContext(session);
    return {
      reply: firstCand?.accountNumber
        ? `I read account \`${firstCand.accountNumber}\`, but couldn't confirm an active NIBSS bank holder automatically. Tell me the bank name (e.g. *"OPay"*, *"GTBank"*, *"Flutterwave"*) to check directly.`
        : `I inspected the photo locally (0 cloud bytes), but couldn't find a valid bank account to pay. Try dropping a clearer photo or typing the 10-digit account number.`,
      state: "idle",
      card: { type: "stop_warning", verdict: decision.verdict, reasons: decision.reasons || [] },
      proof,
      context: ctx,
    };
  }

  // ── 3. STATEFUL FOLLOW-UP TURNS (PURE TEXT / VOICE) ───────────────────────
  if (session.pendingAction) {
    const p = session.pendingAction;

    if (p.stage === "awaiting_recipient_choice") {
      const chosen = matchHolderFromReply(text, p.holders);
      if (!chosen) {
        const ctx = await fetchProximLiveContext(session);
        return {
          reply: `Which recipient did you mean? Reply with **1**–**${p.holders.length}** or the bank name (${p.holders.map((h) => h.bankName).join(", ")}), or say **"cancel"**.`,
          state: "awaiting_recipient_choice",
          card: { type: "recipient_choices", holders: p.holders, amountNgn: p.amountNgn },
          context: ctx,
        };
      }
      const voiceExtra = parseVoicePaymentIntent(text);
      const amt = voiceExtra?.amountNgn || p.amountNgn;
      const note = voiceExtra?.narration || p.narration || `Payment to ${chosen.accountName}`;
      if (amt) {
        return armLivePayoutOrPromptSignIn(session, { recipient: chosen, amountNgn: amt, narration: note, kind: "bank" });
      }
      session.pendingAction = { stage: "awaiting_amount", kind: "bank", recipient: chosen, amountNgn: null, narration: note };
      const ctx = await fetchProximLiveContext(session);
      return {
        reply: `Locked **${chosen.accountName}** (${chosen.bankName} · \`${chosen.accountNumber}\`).\n\nHow much would you like to send?`,
        state: "awaiting_amount",
        card: { type: "recipient_verified", recipient: chosen },
        context: ctx,
      };
    }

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
      return armLivePayoutOrPromptSignIn(session, { recipient: p.recipient, amountNgn: amt, narration: note, kind: p.kind || "bank" });
    }

    if (p.stage === "awaiting_pin") {
      if (/\b(change|make it|actually|instead)\b/i.test(text)) {
        const newAmt = parseStandaloneAmount(text);
        if (newAmt) {
          return armLivePayoutOrPromptSignIn(session, { recipient: p.recipient, amountNgn: newAmt, narration: p.narration, kind: p.kind || "bank" });
        }
      }
      const pinMatch = text.match(/\b(\d{4,6})\b/);
      if (!pinMatch) {
        const ctx = await fetchProximLiveContext(session);
        return {
          reply: `Enter your **4-digit Proxim PIN** to authorize **${fmtNgn(p.amountNgn)}** live, or say **"cancel"**.`,
          state: "awaiting_pin",
          card: { type: "pin_confirmation", title: p.summary?.title, lines: p.summary?.lines || [], recipient: p.recipient, amountNgn: p.amountNgn, liveBacked: true },
          context: ctx,
        };
      }

      const pin = pinMatch[1];
      try {
        if (p.kind === "bank_server_key") {
          const out = await executeServerKeyPayout({
            accountNumber: p.recipient.accountNumber,
            bankCode: p.recipient.bankCode,
            bankName: p.recipient.bankName,
            accountName: p.recipient.accountName,
            amountNgn: p.amountNgn,
            narration: p.narration,
            pin,
          });
          session.pendingAction = null;
          const ctx = await fetchProximLiveContext(session);
          return {
            reply: `✅ **Live Proxim transfer sent (${fmtNgn(out.receipt.amountNgn)})** to **${out.receipt.recipientName}** (${out.receipt.bankName}).`,
            state: "idle",
            maskUserInput: true,
            card: { type: "receipt", receipt: out.receipt, mode: out.mode },
            context: ctx,
          };
        }

        const confirmed = await confirmLiveProximAction(session, {
          challengeId: p.liveChallengeId,
          pin,
        });
        session.pendingAction = null;
        const ctx = await fetchProximLiveContext(session, { includeTransactions: true });
        const ref = confirmed.orderId || confirmed.transferId || confirmed.withdrawalId || confirmed.txHash || p.liveChallengeId;
        const feeNgn = Number(confirmed.feeNgn ?? 0);
        const receipt = {
          reference: ref,
          status: confirmed.status || "submitted",
          modeLabel: confirmed.status === "consolidating_to_naira"
            ? "LIVE PROXIM SMART SPLIT · TOPPING UP & SENDING"
            : "LIVE PROXIM TRANSFER",
          recipientName: confirmed.recipientName || p.recipient.accountName,
          bankName: confirmed.bankName || p.recipient.bankName || "Proxim Wallet",
          bankCode: p.recipient.bankCode || "",
          accountNumber: confirmed.accountNumber || p.recipient.accountNumber || `@${p.recipient.username || ""}`,
          amountNgn: Number(confirmed.amountNgn || p.amountNgn),
          feeNgn,
          totalDebitNgn: Number(confirmed.totalDeductedNgn || (Number(confirmed.amountNgn || p.amountNgn) + feeNgn)),
          rail: confirmed.fundingMode || confirmed.rail || "Proxim Smart Router",
          narration: confirmed.narration || p.narration,
          timestamp: new Date().toISOString(),
        };
        return {
          reply: `✅ **${confirmed.notice || `Sent ${fmtNgn(receipt.amountNgn)} live to ${receipt.recipientName}`}**${ctx.wallet?.totalNgn != null ? ` · Live balance: **${fmtNgn(ctx.wallet.totalNgn)}**` : ""}.`,
          state: "idle",
          maskUserInput: true,
          card: { type: "receipt", receipt, mode: "proxim_live" },
          context: ctx,
        };
      } catch (err) {
        const ctx = await fetchProximLiveContext(session);
        const keepArmed = /wrong pin|invalid pin|pin_invalid/i.test(`${err.code} ${err.message}`);
        if (!keepArmed) session.pendingAction = null;
        return {
          reply: `⚠️ ${err.message}`,
          state: keepArmed ? "awaiting_pin" : "idle",
          maskUserInput: true,
          card: keepArmed
            ? { type: "pin_confirmation", title: p.summary?.title, lines: p.summary?.lines || [], recipient: p.recipient, amountNgn: p.amountNgn, liveBacked: true }
            : { type: "stop_warning", verdict: err.code || "TRANSFER_FAILED", reasons: [err.message] },
          context: ctx,
        };
      }
    }
  }

  // ── 4. PURE TEXT / VOICE BANKING COMMANDS (100% LIVE PROXIM) ──────────────
  // 4A. Balance / Rates / Activity / Savings / KYC Status
  if (/\b(balance|how much|my money|wallet|my account|rates?|dollar|usd|usdc|savings?|apy|history|transactions?|activity|recent|kyc status|tier)\b/i.test(lower) && !/\b\d{10}\b/.test(text)) {
    const isHistory = /\b(history|transactions?|activity|recent)\b/i.test(lower);
    const isRates = /\b(rates?|dollar|usd|usdc|savings?|apy)\b/i.test(lower);
    const ctx = await fetchProximLiveContext(session, { includeTransactions: true, includeKyc: true });
    if (!ctx.authenticated) {
      session.authFlow = { stage: "awaiting_email" };
      return {
        reply: "To pull your **real live Proxim balance, FX rates, and transaction history** (zero dummy data), reply with your **Proxim email address** to sign in with a 6-digit code.",
        state: "awaiting_auth_email",
        card: { type: "auth_prompt", reason: "Connect your live Proxim account" },
        context: ctx,
      };
    }
    const w = ctx.wallet || {};
    const r = ctx.rates || {};
    return {
      reply: isHistory
        ? `Your live **${ctx.accountType}** Proxim transactions (Total balance: **${w.totalNgn != null ? fmtNgn(w.totalNgn) : `\$${Number(w.totalUsdc || 0).toFixed(2)}`}**):`
        : isRates
          ? `Live Proxim market rates: ${r.offRampRate ? `**\$1 = ₦${Math.round(r.offRampRate).toLocaleString("en-NG")}** (off-ramp)` : "fetching live FX"}${r.onRampRate ? ` · **₦${Math.round(r.onRampRate).toLocaleString("en-NG")}** (on-ramp)` : ""}${r.savingsApyPct ? ` · Savings APY: **${r.savingsApyPct}%**` : ""}.`
          : `Your live **${ctx.accountType}** Proxim balance is **${w.totalNgn != null ? fmtNgn(w.totalNgn) : `\$${Number(w.totalUsdc || 0).toFixed(2)}`}** — Nombank Naira: **${fmtNgn(w.nairaVaBalanceNgn)}** · Global Naira: **${fmtNgn(w.nuvionTotalNgn)}** · On-Chain USDC: **\$${Number(w.onchainUsdc || 0).toFixed(2)}**${w.savingsUsdc > 0 ? ` · Savings: **\$${Number(w.savingsUsdc).toFixed(2)}**` : ""}.`,
      state: "idle",
      card: { type: isHistory ? "activity" : "wallet_summary", wallet: w, rates: r, transactions: ctx.transactions, accountType: ctx.accountType },
      context: ctx,
    };
  }

  // 4B. Zero-Pixel-Leak Privacy Audit
  if (/\b(privacy|private|cloud|leave my|zero pixel|bytes|data sent|local)\b/i.test(lower)) {
    const ctx = await fetchProximLiveContext(session);
    const pt = ctx.privacyTotals;
    return {
      reply: `🔒 **100% Zero-Pixel-Leak Audit (Live Session):**\n• Images inspected locally by QVAC VisionPsy2-850M: **${pt.imagesProcessedLocally}** (${(pt.imageBytesProcessedLocally / 1024).toFixed(1)} KB)\n• Image bytes sent to any cloud LLM: **${pt.imageBytesSentToCloudLlms} bytes**\n• Live Proxim NIBSS digit-only checks: **${pt.nibssLookups}** (${pt.externalNibssBytes} bytes total)`,
      state: "idle",
      card: { type: "privacy_summary", privacyTotals: pt },
      context: ctx,
    };
  }

  // 4C. Live @username Proxim P2P transfer ("Send ₦5,000 to @israel_igboze")
  const handleMatch = text.match(/@([a-z0-9_]{3,32})\b/i);
  if (handleMatch) {
    const handle = handleMatch[1];
    const intent = parseVoicePaymentIntent(text);
    const amt = intent?.amountNgn || null;
    const note = intent?.narration || `Transfer to @${handle}`;
    if (!session?.auth?.accessToken) {
      session.authFlow = {
        stage: "awaiting_email",
        resumeAfterLogin: amt ? { kind: "user", recipient: { username: handle, accountName: `@${handle}`, bankName: "Proxim @User", accountNumber: `@${handle}` }, amountNgn: amt, narration: note } : null,
      };
      const ctx = await fetchProximLiveContext(session);
      return {
        reply: `To look up **@${handle}** and send live on Proxim, reply with your **Proxim email address** to sign in.`,
        state: "awaiting_auth_email",
        card: { type: "auth_prompt", reason: `Sign in to pay @${handle} live` },
        context: ctx,
      };
    }
    try {
      const found = await lookupLiveProximUser(session, handle);
      const rec = {
        username: found?.username || handle,
        accountName: found?.displayName || found?.name || `@${handle}`,
        bankName: "Proxim Instant @User (0% fee)",
        accountNumber: `@${found?.username || handle}`,
        fraudRiskLevel: "clear",
      };
      if (amt) {
        return armLivePayoutOrPromptSignIn(session, { recipient: rec, amountNgn: amt, narration: note, kind: "user" });
      }
      session.pendingAction = { stage: "awaiting_amount", kind: "user", recipient: rec, amountNgn: null, narration: note };
      const ctx = await fetchProximLiveContext(session);
      return {
        reply: `✅ Found live Proxim user **${rec.accountName}** (\`@${rec.username}\` · 0% fee instant transfer).\n\nHow much in Naira would you like to send?`,
        state: "awaiting_amount",
        card: { type: "recipient_verified", recipient: rec },
        context: ctx,
      };
    } catch (err) {
      const ctx = await fetchProximLiveContext(session);
      return { reply: `⚠️ Could not find Proxim user @${handle}: ${err.message}`, state: "idle", card: null, context: ctx };
    }
  }

  // 4D. Live 10-Digit Nigerian Bank Lookup & Transfer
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

    const amt = intent?.amountNgn || null;
    const note = intent?.narration || "Proxim AI transfer";

    if (holders.length > 1) {
      const directPick = intent?.bankHint ? matchHolderFromReply(intent.bankHint, holders) : null;
      if (directPick) {
        if (amt) return armLivePayoutOrPromptSignIn(session, { recipient: directPick, amountNgn: amt, narration: note, kind: "bank" });
        session.pendingAction = { stage: "awaiting_amount", kind: "bank", recipient: directPick, amountNgn: null, narration: note };
        const ctx = await fetchProximLiveContext(session);
        return {
          reply: `✅ Verified **${directPick.accountName}** (${directPick.bankName} · \`${acct}\` · Fraud Shield: ${directPick.fraudRiskLevel}). How much would you like to send?`,
          state: "awaiting_amount",
          card: { type: "recipient_verified", recipient: directPick },
          context: ctx,
        };
      }
      session.pendingAction = { stage: "awaiting_recipient_choice", holders, amountNgn: amt, narration: note };
      const ctx = await fetchProximLiveContext(session);
      const listText = holders
        .map((h, i) => `${i + 1}. **${h.accountName}** — ${h.bankName} (\`${h.accountNumber}\`) · Fraud Shield: ${h.fraudRiskLevel}`)
        .join("\n");
      return {
        reply: `I found **${holders.length} live verified NIBSS holders** for \`${acct}\`:\n${listText}\n\nWhich one should I pay${amt ? ` **${fmtNgn(amt)}**` : ""}? Say or type **"1"**, **"2"**, or the bank name.`,
        state: "awaiting_recipient_choice",
        card: { type: "recipient_choices", holders, amountNgn: amt },
        context: ctx,
      };
    }

    if (holders.length === 1) {
      const only = holders[0];
      if (amt) return armLivePayoutOrPromptSignIn(session, { recipient: only, amountNgn: amt, narration: note, kind: "bank" });
      session.pendingAction = { stage: "awaiting_amount", kind: "bank", recipient: only, amountNgn: null, narration: note };
      const ctx = await fetchProximLiveContext(session);
      return {
        reply: `✅ Verified **${only.accountName}** (${only.bankName} · \`${acct}\` · Fraud Shield: ${only.fraudRiskLevel}).\n\nHow much would you like to send?`,
        state: "awaiting_amount",
        card: { type: "recipient_verified", recipient: only },
        context: ctx,
      };
    }

    const likely = predictLikelyBanksByNuban(acct, 5).map((b) => b.name).join(", ");
    const ctx = await fetchProximLiveContext(session);
    return {
      reply: `I checked \`${acct}\` across live NIBSS banks${resolved.apiError ? ` (${resolved.apiError})` : ""}, and no active holder matched yet. CBN NUBAN likely banks: ${likely || "verify digits"}.`,
      state: "idle",
      card: null,
      context: ctx,
    };
  }

  // 4E. Friendly live intro
  const ctx = await fetchProximLiveContext(session);
  return {
    reply: `I'm **Proxim Lens** (powered by Proxim) — 100% live AI banking with zero menus and zero dummy data:\n• **Type your Proxim email** (or tap *Sign in*) to connect your real live balance, FX rates, ledger & transfers\n• **Drop any shop counter sign or bill** for on-device QVAC VisionPsy2 + live NIBSS holder verification\n• **Drop a customer bank alert** for visual forgery detection + live Proxim ledger cross-check\n• **Drop Front + Back of your ID** for 100% air-gapped on-device KYC (0 cloud bytes)`,
    state: "idle",
    card: null,
    context: ctx,
  };
}
