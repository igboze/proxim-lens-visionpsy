/**
 * Deterministic "Stop-Before-Pay" Financial Safety & Verification Engine
 *
 * Compact 850M VLMs like QVAC VisionPsy2 excel at fast local OCR, but in real-world
 * low-light or motion-blurred photos a single misread digit can send money to the wrong person.
 *
 * This module wraps VisionPsy2's visual output with deterministic financial guardrails:
 *   1. CBN Nigerian NUBAN check-digit validation + OPay/PalmPay/Moniepoint 11-digit prefix handling
 *   2. OCR look-alike character hazard detection (O/0, I/1, B/8, S/5)
 *   3. Live Proxim Sandbox (prx_test_) bank name enquiry & Recipient Fraud Shield screening
 *   4. Multi-account disambiguation & invoice arithmetic cross-check
 *   5. Explicit STOP verdicts whenever visual confidence, arithmetic, or bank verification fails
 */

import {
  NIGERIAN_BANK_CATALOG,
  isValidNubanForCode,
  looksLikeNigerianPhoneAccount,
  predictCandidateBanks,
} from "./nuban.js";

const CBN_WEIGHTS_3DIGIT = [3, 7, 3, 3, 7, 3, 3, 7, 3, 3, 7, 3];
const CBN_WEIGHTS_6DIGIT = [3, 7, 3, 3, 7, 3, 3, 7, 3, 3, 7, 3, 3, 7, 3];

export const NIGERIAN_BANKS = NIGERIAN_BANK_CATALOG.map((b) => ({
  ...b,
  code: b.cbnCodes[0],
}));

export function cleanNullableStr(val) {
  if (val === null || val === undefined) return null;
  const s = String(val).trim();
  if (!s || /^(null|undefined|none|n\/a|unknown|nil)$/i.test(s)) return null;
  return s;
}

export function matchBankByHint(bankHint) {
  const cleaned = cleanNullableStr(bankHint);
  if (!cleaned) return null;
  const norm = cleaned.toLowerCase().replace(/[^a-z0-9\s]/g, " ").trim();
  if (!norm) return null;
  for (const bank of NIGERIAN_BANKS) {
    if (bank.aliases.some((a) => norm.includes(a))) return bank;
  }
  return null;
}

/**
 * Predict likely Nigerian banks for a 10-digit account using Proxim's production CBN NUBAN engine.
 */
export function predictLikelyBanksByNuban(accountNumber, limit = 8) {
  return predictCandidateBanks(accountNumber, limit);
}

/**
 * Official Central Bank of Nigeria (CBN) NUBAN check-digit verification.
 * Supports 3-digit commercial bank codes (058, 044, 057, 033, 011...) and 5/6-digit OFI/MFB codes.
 */
export function verifyCbnNubanChecksum(bankCode, accountNumber) {
  const acct = String(accountNumber || "").replace(/\D/g, "");
  const code = String(bankCode || "").replace(/\D/g, "");
  if (!/^\d{10}$/.test(acct) || !code) {
    return { checked: false, valid: false, reason: "Account must be 10 digits and bank code present" };
  }
  // 10-digit phone-derived wallet accounts (OPay 999992 / PalmPay 999991) do not always use legacy 3-digit CBN NUBAN checksum
  if (code === "999992" || code === "999991") {
    const looksLikeNgPhone = /^[789][01]\d{8}$/.test(acct);
    return {
      checked: true,
      valid: looksLikeNgPhone,
      algorithm: "wallet_10digit_msisdn",
      reason: looksLikeNgPhone ? "Valid 10-digit Nigerian fintech wallet format" : "Unusual fintech wallet prefix — verify via live bank resolve",
    };
  }

  let seed = "";
  let weights = CBN_WEIGHTS_3DIGIT;
  if (code.length === 3) {
    seed = code + acct.slice(0, 9);
    weights = CBN_WEIGHTS_3DIGIT;
  } else if (code.length === 5 || code.length === 6) {
    const paddedCode = code.length === 5 ? `9${code}` : code;
    seed = paddedCode + acct.slice(0, 9);
    weights = CBN_WEIGHTS_6DIGIT;
  } else {
    return { checked: false, valid: true, reason: "Non-standard bank code length; rely on live bank resolve" };
  }

  let sum = 0;
  for (let i = 0; i < weights.length; i++) {
    sum += Number(seed[i]) * weights[i];
  }
  const expectedCheckDigit = (10 - (sum % 10)) % 10;
  const actualCheckDigit = Number(acct[9]);
  const valid = expectedCheckDigit === actualCheckDigit;
  return {
    checked: true,
    valid,
    algorithm: code.length === 3 ? "cbn_nuban_3digit" : "cbn_nuban_ofi_6digit",
    expectedCheckDigit,
    actualCheckDigit,
    reason: valid ? "CBN NUBAN checksum valid" : `CBN NUBAN check digit mismatch (expected ${expectedCheckDigit}, got ${actualCheckDigit} — likely OCR digit misread)`,
  };
}

/**
 * Clean a raw OCR account string and detect look-alike character hazards (O/0, I/1, B/8, S/5).
 */
export function sanitizeAccountCandidate(rawAccount, bankHint = null) {
  const raw = String(rawAccount || "").trim();
  const cleanHint = cleanNullableStr(bankHint);
  const hasLookalikeLetters = /[OIlBSZ]/i.test(raw) && /\d/.test(raw);
  const bank = matchBankByHint(cleanHint);

  let digits = raw.replace(/\D/g, "");
  let strippedLeadingZero = false;
  if (digits.length === 11 && digits.startsWith("0") && bank?.isPhoneWallet) {
    digits = digits.slice(1);
    strippedLeadingZero = true;
  }
  const isTenDigits = /^\d{10}$/.test(digits);
  const checksum = isTenDigits && bank ? verifyCbnNubanChecksum(bank.code, digits) : { checked: false, valid: isTenDigits };
  const likelyBanks = isTenDigits && !bank ? predictLikelyBanksByNuban(digits) : [];

  return {
    raw,
    accountNumber: digits,
    isTenDigits,
    hasLookalikeLetters,
    strippedLeadingZero,
    bankCode: bank?.code || null,
    nipCode: bank?.nipCode || null,
    bankName: bank?.name || cleanHint || null,
    checksum,
    likelyBanks,
  };
}

/**
 * Live NIBSS verification via Proxim Builder API (works with both prx_live_ and prx_test_ keys):
 *  - If nipCode is known -> POST /api/v1/naira/banks/resolve (direct NIBSS name enquiry + Fraud Shield)
 *  - If bank is unknown or direct resolve misses -> POST /api/v1/naira/banks/smart-resolve (auto-detects NIBSS bank!)
 *  - Works cleanly offline with local CBN NUBAN math when no Proxim API key is configured.
 */
export async function verifyWithProximSandbox({ bankCode, nipCode, bankHint, accountNumber, accountName, apiKeyOverride } = {}) {
  const disabled = String(process.env.PROXIM_DISABLE_LIVE_NIBSS || "").trim().toLowerCase() === "true";
  const apiKey = String(apiKeyOverride || process.env.PROXIM_API_KEY || process.env.PROXIM_SANDBOX_API_KEY || "").trim();
  const apiBase = String(process.env.PROXIM_API_BASE || "https://proximfi.xyz/api/v1").trim().replace(/\/+$/, "");

  if (disabled && !apiKey) {
    return {
      mode: "local_deterministic",
      bankResolved: null,
      resolvedMatches: [],
      smartMatches: [],
      apiError: null,
      fraudShield: { checked: false, riskLevel: "unknown", note: "Offline deterministic mode enabled." },
    };
  }

  const headers = {
    "Content-Type": "application/json",
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
  };
  const isLiveKey = apiKey.startsWith("prx_live_");
  const isSandboxKey = apiKey.startsWith("prx_test_");
  const modeTag = isLiveKey ? "proxim_live_nibss" : isSandboxKey ? "proxim_sandbox" : "proxim_public_nibss";

  const resolvedMatches = [];
  const seenKey = new Set();
  let apiError = null;
  let fraudShield = { checked: false, riskLevel: "unknown" };

  const addMatch = (m) => {
    const acctName = cleanNullableStr(m?.accountName || m?.account_name);
    if (!acctName) return;
    const bCode = String(m?.bankCode || m?.bank_code || "").trim();
    const bName = cleanNullableStr(m?.bankName || m?.bank_name) || "Verified Bank";
    const dedup = `${bCode || bName.toLowerCase()}:${acctName.toLowerCase()}`;
    if (seenKey.has(dedup)) return;
    seenKey.add(dedup);
    resolvedMatches.push({
      verified: true,
      autoDetected: Boolean(m?.autoDetected),
      bankCode: bCode || null,
      bankName: bName,
      accountNumber,
      accountName: acctName,
      fraudCheck: m?.fraudCheck || null,
    });
    if (m?.fraudCheck && !fraudShield.checked) {
      fraudShield = { checked: true, ...m.fraudCheck };
    }
  };

  const resolveCode = nipCode || bankCode || null;

  // 1. If an authenticated key + explicit 6-digit NIP code is supplied, try direct resolve first
  if (apiKey && resolveCode && /^\d{10}$/.test(accountNumber)) {
    try {
      const r = await fetch(`${apiBase}/naira/banks/resolve`, {
        method: "POST",
        headers,
        signal: AbortSignal.timeout(10000),
        body: JSON.stringify({ bankCode: resolveCode, accountNumber }),
      });
      if (r.ok) {
        const d = await r.json();
        addMatch({
          bankCode: d.bankCode || resolveCode,
          bankName: d.bankName || d.bank_name || bankHint,
          accountName: d.accountName || d.account_name,
          fraudCheck: d.fraudCheck || null,
        });
      } else if (r.status === 401 || r.status === 403) {
        const errJson = await r.json().catch(() => ({}));
        apiError = errJson.error || `Proxim API rejected key (HTTP ${r.status})`;
      }
    } catch (err) {
      apiError = err.message;
    }
  }

  // 2. Multi-bank NIBSS smart-resolve — probes all matching Nigerian banks in parallel and returns
  // EVERY verified account holder name so the sender can select the exact person!
  // Uses /naira/banks/smart-resolve with an API key, OR /public/naira/smart-resolve zero-config!
  if (!apiError && /^\d{10}$/.test(accountNumber)) {
    const smartEndpoint = apiKey
      ? `${apiBase}/naira/banks/smart-resolve`
      : `${apiBase}/public/naira/smart-resolve`;
    try {
      const r = await fetch(smartEndpoint, {
        method: "POST",
        headers,
        signal: AbortSignal.timeout(22000),
        body: JSON.stringify({
          accountNumber,
          maxProbe: 10,
          ...(resolveCode && !apiKey ? { bankCode: resolveCode } : {}),
          ...(cleanNullableStr(bankHint) ? { bankHint: cleanNullableStr(bankHint) } : {}),
        }),
      });
      if (r.ok) {
        const d = await r.json();
        const matches = Array.isArray(d.matches) ? d.matches : [];
        for (const m of matches) {
          addMatch({ ...m, autoDetected: true });
        }
      } else {
        const errJson = await r.json().catch(() => ({}));
        apiError = errJson.error || `NIBSS smart-resolve returned HTTP ${r.status}`;
      }
    } catch (err) {
      apiError = err.message;
    }
  }

  // 3. Dedicated Fraud Shield check (when authenticated key is used and not already included)
  if (apiKey && !apiError && !fraudShield.checked && /^\d{10}$/.test(accountNumber)) {
    const first = resolvedMatches[0] || null;
    try {
      const r = await fetch(`${apiBase}/risk/check-recipient`, {
        method: "POST",
        headers,
        signal: AbortSignal.timeout(8000),
        body: JSON.stringify({
          type: "bank",
          bankCode: first?.bankCode || resolveCode || undefined,
          accountNumber,
          accountName: first?.accountName || cleanNullableStr(accountName) || undefined,
        }),
      });
      if (r.ok) {
        const d = await r.json();
        fraudShield = { checked: true, ...(d.risk || d) };
      }
    } catch (err) {
      fraudShield = { checked: false, riskLevel: "unknown", error: err.message };
    }
  }

  const bankResolved = resolvedMatches[0] || (apiError ? { verified: false, error: apiError } : null);
  return { mode: modeTag, bankResolved, resolvedMatches, smartMatches: resolvedMatches, apiError, fraudShield };
}

function parseNumericAmount(val) {
  if (typeof val === "number") return Number.isFinite(val) ? val : NaN;
  const cleaned = String(val ?? "").replace(/[^0-9.-]/g, "");
  if (!cleaned) return NaN;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : NaN;
}

function normalizeStringList(val) {
  if (Array.isArray(val)) return val.map((x) => String(x || "").trim()).filter(Boolean);
  if (typeof val === "string" && val.trim()) return [val.trim()];
  return [];
}

/**
 * Evaluate VisionPsy2 output and produce an explicit, auditable Stop-Before-Pay decision.
 */
export async function evaluateStopBeforePay({ mode, extracted, options = {} }) {
  if (mode === "kyc_precheck") {
    const issues = Array.isArray(extracted?.issues) ? [...extracted.issues] : [];
    const requireExpiry = Boolean(options?.requireExpiryDate);
    let isExpired = false;
    if (extracted?.expiry_date && /^\d{4}-\d{2}-\d{2}$/.test(String(extracted.expiry_date))) {
      if (Date.parse(`${extracted.expiry_date}T23:59:59Z`) < Date.now()) {
        isExpired = true;
        issues.push(`Document is expired (${extracted.expiry_date}).`);
      }
    } else if (requireExpiry && !extracted?.expiry_date_visible) {
      issues.push("Expiry date is not visible — required for Global / AED accounts.");
    }
    if (extracted?.blur_level === "severe_blur") issues.push("Severe blur detected — retake in steady bright light.");
    if (extracted?.glare_detected) issues.push("Glare covers part of the document — tilt away from direct light.");
    if (extracted?.cropped_edges) issues.push("Document corners are cropped — keep all four edges inside frame.");
    if (extracted?.document_type_detected === "unknown") issues.push("Image does not appear to be a valid government ID or proof of address.");

    const uniqueIssues = [...new Set(issues.map((x) => String(x).trim()).filter(Boolean))];
    const ready = Boolean(extracted?.ready_for_submission) && !isExpired && uniqueIssues.length === 0;

    return {
      verdict: ready ? "READY_TO_UPLOAD" : "STOP_RETAKE_DOCUMENT",
      shouldPause: !ready,
      safeToAutoProceed: false,
      localZeroCloudPrivacy: true,
      reasons: uniqueIssues.length ? uniqueIssues : ["Document is sharp, uncropped, and legible — ready for private KYC submission."],
      kyc: {
        documentType: extracted?.document_type_detected || "unknown",
        side: extracted?.side_detected || "unknown",
        blurLevel: extracted?.blur_level || "unknown",
        glareDetected: Boolean(extracted?.glare_detected),
        croppedEdges: Boolean(extracted?.cropped_edges),
        expiryDateVisible: Boolean(extracted?.expiry_date_visible),
        expiryDate: extracted?.expiry_date || null,
        isExpired,
      },
    };
  }

  // Normalize store_sign or invoice into candidate recipients
  const rawList =
    mode === "store_sign"
      ? (Array.isArray(extracted?.accounts) ? extracted.accounts : [])
      : extracted?.recipient_account
        ? [{ account_number: extracted.recipient_account, bank_name: extracted.recipient_bank, account_name: extracted.recipient_name, legibility: extracted?.image_quality === "severe_blur" ? "blurry" : "clear" }]
        : [];

  const handles = Array.isArray(extracted?.proxim_handles)
    ? [...new Set(extracted.proxim_handles.map((h) => String(h || "").trim()).filter((h) => /^@?[a-z0-9_]{3,32}$/i.test(h)))]
    : [];

  const reasons = [];
  const candidates = [];

  const cleanStoreName = cleanNullableStr(extracted?.store_name) || cleanNullableStr(extracted?.recipient_name);

  for (const rawItem of rawList.slice(0, 6)) {
    const clean = sanitizeAccountCandidate(rawItem?.account_number, rawItem?.bank_name);
    const extractedAcctName = cleanNullableStr(rawItem?.account_name) || cleanStoreName;
    const live = clean.isTenDigits
      ? await verifyWithProximSandbox({
          bankCode: clean.bankCode,
          nipCode: clean.nipCode,
          bankHint: clean.bankName,
          accountNumber: clean.accountNumber,
          accountName: extractedAcctName,
          apiKeyOverride: options?.proximApiKey,
        })
      : { mode: "skipped_invalid_digits", bankResolved: null, resolvedMatches: [], smartMatches: [], apiError: null, fraudShield: { checked: false, riskLevel: "unknown" } };

    // If live NIBSS smart-resolve identified multiple bank holders for the SAME 10-digit account,
    // keep ALL verified holders in `resolvedMatches[]` so the sender can pick the exact person!
    const resolvedMatches = Array.isArray(live.resolvedMatches) ? live.resolvedMatches : [];
    const resolvedBankName = cleanNullableStr(live.bankResolved?.bankName) || clean.bankName;
    const resolvedBankCode = live.bankResolved?.bankCode || clean.nipCode || clean.bankCode;
    const nibssVerified = resolvedMatches.length > 0 || Boolean(live.bankResolved?.verified);

    candidates.push({
      ...clean,
      bankName: resolvedBankName,
      bankCode: resolvedBankCode,
      nibssVerified,
      autoDetectedBank: Boolean(live.bankResolved?.autoDetected),
      resolvedMatches,
      apiError: live.apiError || null,
      extractedName: extractedAcctName,
      verifiedName: cleanNullableStr(live.bankResolved?.accountName),
      legibility: cleanNullableStr(rawItem?.legibility) || "clear",
      sandboxVerification: live,
    });
  }

  if (extracted?.unreadable || (candidates.length === 0 && handles.length === 0)) {
    const notes = normalizeStringList(extracted?.ambiguity_notes);
    return {
      verdict: "STOP_UNREADABLE",
      shouldPause: true,
      safeToAutoProceed: false,
      reasons: [
        ...notes,
        "No readable bank account number or @handle could be verified from this image. Retake in clearer lighting.",
      ],
      candidates,
      handles,
    };
  }

  // Check invoice arithmetic integrity (catches OCR misreads & crossed-out prices!)
  let arithmeticCheck = null;
  if (mode === "invoice") {
    const items = Array.isArray(extracted?.line_items) ? extracted.line_items : [];
    const statedAmount = parseNumericAmount(extracted?.amount);
    if (extracted?.has_crossed_out_or_conflicting_totals) {
      reasons.push("Crossed-out or conflicting totals detected on the invoice — confirm exact payable amount with vendor.");
    }
    if (items.length > 0 && Number.isFinite(statedAmount) && statedAmount > 0) {
      const computedSum = items.reduce((acc, it) => {
        const lt = parseNumericAmount(it.line_total);
        const calc = parseNumericAmount(it.quantity ?? 1) * parseNumericAmount(it.unit_price ?? 0);
        return acc + (Number.isFinite(lt) && lt > 0 ? lt : (Number.isFinite(calc) ? calc : 0));
      }, 0);
      const diff = Math.abs(computedSum - statedAmount);
      const matches = computedSum > 0 && diff <= Math.max(1, statedAmount * 0.01);
      arithmeticCheck = { statedAmount, computedSum, diff, matches };
      if (computedSum > 0 && !matches) {
        reasons.push(`Line-item sum (${computedSum.toLocaleString()}) disagrees with stated total (${statedAmount.toLocaleString()}) — verify before paying.`);
      }
    }
  }

  // Evaluate visual quality, OCR look-alike hazards, CBN checksum failures, fraud alerts, and multi-account ambiguity
  const checksumFailures = candidates.filter((c) => !c.nibssVerified && c.checksum?.checked && !c.checksum?.valid);
  const invalidLength = candidates.filter((c) => !c.isTenDigits);
  const lookalikeHazards = candidates.filter((c) => c.hasLookalikeLetters);
  const blurryAccounts = candidates.filter((c) => c.legibility === "blurry");
  const unresolvedBankAccounts = candidates.filter((c) => !c.bankName && !c.nibssVerified);
  const fraudHigh = candidates.filter((c) => /high|critical|blocked/i.test(String(c.sandboxVerification?.fraudShield?.riskLevel || "")));

  if (fraudHigh.length > 0) {
    reasons.push("Proxim Recipient Fraud Shield flagged this account as HIGH RISK — transfer blocked pending review.");
  }
  if (extracted?.image_quality === "severe_blur" || extracted?.confidence === "low" || blurryAccounts.length > 0) {
    reasons.push("Low visual confidence or blur detected on account digits — manual verification required before paying.");
  }
  if (lookalikeHazards.length > 0) {
    reasons.push("OCR look-alike character hazard (e.g. O/0, I/1, B/8) detected inside extracted account string.");
  }
  if (checksumFailures.length > 0) {
    reasons.push(...checksumFailures.map((c) => `${c.bankName || "Bank"} ${c.accountNumber}: ${c.checksum.reason}`));
  }
  if (invalidLength.length > 0) {
    reasons.push(`Extracted account '${invalidLength[0].raw}' is not a valid 10-digit Nigerian NUBAN.`);
  }
  if (unresolvedBankAccounts.length > 0) {
    const sample = unresolvedBankAccounts[0];
    const hintBanks = (sample.likelyBanks || []).slice(0, 4).map((b) => b.name).join(", ");
    reasons.push(
      `Bank name could not be identified for ${sample.accountNumber}.` +
      (hintBanks ? ` CBN NUBAN math matches: ${hintBanks}.` : "") +
      ` Add a Proxim API key (prx_live_ or prx_test_) to auto-detect the bank live via NIBSS smart-resolve.`
    );
  }
  const multiHolderCandidates = candidates.filter((c) => Array.isArray(c.resolvedMatches) && c.resolvedMatches.length > 1);
  if (multiHolderCandidates.length > 0) {
    const mc = multiHolderCandidates[0];
    reasons.push(`${mc.resolvedMatches.length} verified account holders matched ${mc.accountNumber} across different Nigerian banks — choose the exact recipient below before paying.`);
  }
  const apiErrors = candidates.map((c) => c.apiError).filter(Boolean);
  for (const ae of apiErrors) {
    if (!reasons.includes(ae)) reasons.push(`NIBSS API note: ${ae}`);
  }
  if (candidates.length + handles.length > 1) {
    reasons.push(`${candidates.length + handles.length} distinct payment destinations detected on this image — user must explicitly pick one.`);
  }
  for (const note of normalizeStringList(extracted?.ambiguity_notes)) {
    if (note && !reasons.includes(note)) reasons.push(note);
  }

  let verdict = "PROCEED_WITH_CONFIRMATION";
  if (fraudHigh.length > 0) verdict = "STOP_FRAUD_RISK";
  else if (checksumFailures.length > 0 && checksumFailures.length === candidates.length && handles.length === 0) verdict = "STOP_CHECKSUM_MISMATCH";
  else if (invalidLength.length > 0 && invalidLength.length === candidates.length && handles.length === 0) verdict = "STOP_INVALID_ACCOUNT";
  else if (extracted?.image_quality === "severe_blur" || extracted?.confidence === "low" || blurryAccounts.length > 0) verdict = "STOP_LOW_CONFIDENCE_BLUR";
  else if (extracted?.has_crossed_out_or_conflicting_totals || (arithmeticCheck && !arithmeticCheck.matches)) verdict = "STOP_AMOUNT_MISMATCH";
  else if (unresolvedBankAccounts.length > 0 && unresolvedBankAccounts.length === candidates.length && handles.length === 0) verdict = "STOP_BANK_UNRESOLVED";
  else if (candidates.length + handles.length > 1 || multiHolderCandidates.length > 0) verdict = "DISAMBIGUATE_MULTIPLE_ACCOUNTS";

  const parsedAmount = parseNumericAmount(extracted?.amount);
  return {
    verdict,
    shouldPause: verdict !== "PROCEED_WITH_CONFIRMATION" || reasons.length > 0,
    safeToAutoProceed: false, // Money never moves without explicit user PIN/Passkey tap
    storeName: cleanStoreName,
    amount: Number.isFinite(parsedAmount) ? parsedAmount : null,
    currency: cleanNullableStr(extracted?.currency) || "NGN",
    confidence: extracted?.confidence || "medium",
    imageQuality: extracted?.image_quality || "sharp",
    arithmeticCheck,
    reasons: reasons.length ? reasons : ["Single clear, checksum-valid destination extracted — ready for user 1-tap PIN confirmation."],
    candidates,
    handles,
  };
}
