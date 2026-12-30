/**
 * Proxim Backend Data & Rail Enrichment Bridge
 *
 * Keeps the consumer Mobile/Webapp UI 100% free of developer settings while silently pulling
 * live Proxim banking data under the hood:
 *   - Zero-config live NIBSS multi-bank holder verification & Recipient Fraud Shield
 *     (POST https://proximfi.xyz/api/v1/public/naira/smart-resolve)
 *   - When server .env includes PROXIM_API_KEY / PROXIM_SANDBOX_API_KEY:
 *       * Live NGN/USDC exchange rate (GET /api/v1/offramp/rates)
 *       * Live EarnKit USDC savings APY (GET /api/v1/savings/rates)
 *       * Live unified wallet balance (GET /api/v1/wallets/:userId/balance)
 *       * Real Proxim Smart Naira Payout execution (POST /api/v1/payouts/naira)
 *   - When zero-config (judge demo mode), maintains a stateful in-memory Proxim Wallet
 *     so balances, receipts, and transaction history update in real time without needing keys.
 */

import crypto from "node:crypto";

const SESSION_STORE = new Map();
let _ratesCache = { at: 0, data: null };

export function getOrCreateSession(sessionId = "default") {
  const key = String(sessionId || "default").slice(0, 64);
  if (!SESSION_STORE.has(key)) {
    SESSION_STORE.set(key, {
      id: key,
      wallet: {
        ngnBalance: 250000,
        usdcBalance: 142.5,
        nairaAccountNumber: "3354710399",
        nairaBankName: "Nombank MFB (Paj Virtual Account)",
        source: "proxim_demo_wallet",
      },
      transactions: [
        {
          id: "PRX-SEED-001",
          type: "credit",
          title: "Naira Virtual Account Deposit",
          counterparty: "Nombank MFB · 3354710399",
          amountNgn: 250000,
          feeNgn: 0,
          status: "completed",
          timestamp: new Date(Date.now() - 3600_000 * 3).toISOString(),
        },
      ],
      privacyTotals: {
        imagesProcessedLocally: 0,
        imageBytesProcessedLocally: 0,
        imageBytesSentToCloudLlms: 0,
        externalNibssBytes: 0,
        nibssLookups: 0,
      },
      pendingAction: null,
    });
  }
  return SESSION_STORE.get(key);
}

export function resetSession(sessionId = "default") {
  SESSION_STORE.delete(String(sessionId || "default").slice(0, 64));
  return getOrCreateSession(sessionId);
}

export function getProximServerKey() {
  return String(process.env.PROXIM_API_KEY || process.env.PROXIM_SANDBOX_API_KEY || "").trim();
}

export function getProximApiBase() {
  return String(process.env.PROXIM_API_BASE || "https://proximfi.xyz/api/v1").trim().replace(/\/+$/, "");
}

/**
 * Pull live FX rates, savings APY, and (when configured) real unified Proxim wallet balance.
 */
export async function fetchProximLiveContext(session) {
  const apiKey = getProximServerKey();
  const apiBase = getProximApiBase();
  const userId = String(process.env.PROXIM_USER_ID || "").trim();
  const now = Date.now();

  let rates = _ratesCache.data || {
    ngnPerUsd: 1396,
    savingsApyPct: 5.2,
    liveFromProximApi: false,
  };

  if (apiKey && now - _ratesCache.at > 60_000) {
    try {
      const [fxRes, savRes] = await Promise.all([
        fetch(`${apiBase}/offramp/rates`, { headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(5000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch(`${apiBase}/savings/rates`, { headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(5000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
      ]);
      const fxRate = Number(fxRes?.rate || fxRes?.ngnPerUsd || fxRes?.data?.rate || 0);
      const apy = Number(savRes?.apy || savRes?.bestApy || savRes?.vaults?.[0]?.apy || 0);
      rates = {
        ngnPerUsd: fxRate > 100 ? fxRate : rates.ngnPerUsd,
        savingsApyPct: apy > 0 ? apy : rates.savingsApyPct,
        liveFromProximApi: Boolean(fxRate > 100 || apy > 0),
      };
      _ratesCache = { at: now, data: rates };
    } catch {
      // Keep cached/default rates
    }
  }

  let wallet = { ...session.wallet };
  if (apiKey && userId) {
    try {
      const balRes = await fetch(`${apiBase}/wallets/${encodeURIComponent(userId)}/balance`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(5000),
      });
      if (balRes.ok) {
        const b = await balRes.json();
        const ngn = Number(b?.nairaVirtualAccount?.balanceNgn ?? b?.balances?.ngn ?? wallet.ngnBalance);
        const usdc = Number(b?.onchain?.usdc ?? b?.balances?.usdc ?? wallet.usdcBalance);
        wallet = {
          ...wallet,
          ngnBalance: Number.isFinite(ngn) ? ngn : wallet.ngnBalance,
          usdcBalance: Number.isFinite(usdc) ? usdc : wallet.usdcBalance,
          source: apiKey.startsWith("prx_live_") ? "proxim_live_api" : "proxim_sandbox_api",
        };
      }
    } catch {
      // Keep session wallet seamlessly
    }
  }

  return {
    wallet,
    rates,
    nibssLive: String(process.env.PROXIM_DISABLE_LIVE_NIBSS || "").toLowerCase() !== "true",
    transactions: session.transactions.slice(0, 8),
    privacyTotals: { ...session.privacyTotals },
  };
}

export function estimateNairaFee(amountNgn) {
  const a = Number(amountNgn) || 0;
  if (a < 100) return 0;
  return Math.min(500, Math.max(50, Math.round(a * 0.005)));
}

/**
 * Execute a PIN-authorized Naira transfer via Proxim API (when configured) or stateful demo wallet.
 */
export async function executeProximTransfer({
  session,
  accountNumber,
  bankCode,
  bankName,
  accountName,
  amountNgn,
  narration = "Proxim AI transfer",
  pin,
  fraudRiskLevel = "clear",
  fraudAcknowledged = false,
  idempotencyKey = null,
  apiKeyOverride = null,
}) {
  const acct = String(accountNumber || "").replace(/\D/g, "");
  if (!/^\d{10}$/.test(acct)) {
    return { ok: false, status: 400, error: "Valid 10-digit recipient account number is required." };
  }
  if (!bankCode || !accountName) {
    return { ok: false, status: 400, error: "Verify and select an exact bank holder before sending." };
  }
  const amt = Number(amountNgn);
  if (!Number.isFinite(amt) || amt < 100) {
    return { ok: false, status: 400, error: "Minimum transfer amount is ₦100." };
  }
  if (!/^\d{4,12}$/.test(String(pin || "").trim())) {
    return { ok: false, status: 400, error: "Enter your 4-digit Transaction PIN to authorize payment." };
  }
  if (/high|critical|blocked/i.test(String(fraudRiskLevel)) && !fraudAcknowledged) {
    return {
      ok: false,
      status: 403,
      code: "fraud_shield_acknowledgement_required",
      error: "Recipient Fraud Shield flagged this account as high risk. Explicitly confirm you know the recipient before sending.",
    };
  }

  const idem =
    typeof idempotencyKey === "string" && idempotencyKey.trim().length >= 8
      ? idempotencyKey.trim()
      : `plens_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
  const feeNgn = estimateNairaFee(amt);
  const totalDebitNgn = amt + feeNgn;
  const nowIso = new Date().toISOString();
  const apiKey = String(apiKeyOverride || getProximServerKey() || "").trim();
  const apiBase = getProximApiBase();

  if (apiKey) {
    const isLive = apiKey.startsWith("prx_live_");
    try {
      const upstream = await fetch(`${apiBase}/payouts/naira`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          "Idempotency-Key": idem,
        },
        signal: AbortSignal.timeout(25_000),
        body: JSON.stringify({
          amountNgn: amt,
          bankCode,
          accountNumber: acct,
          accountName,
          narration,
          pin: String(pin).trim(),
        }),
      });
      const data = await upstream.json().catch(() => ({}));
      if (!upstream.ok || data?.success === false) {
        return {
          ok: false,
          status: upstream.status || 400,
          mode: isLive ? "proxim_live" : "proxim_sandbox",
          code: data?.code || "payout_failed",
          error: data?.error || data?.message || `Proxim payout returned HTTP ${upstream.status}`,
          upstream: data,
        };
      }
      const actualFee = Number.isFinite(Number(data.feeNgn)) ? Number(data.feeNgn) : feeNgn;
      const receipt = {
        reference: data.reference || data.transferId || data.withdrawalId || idem,
        idempotencyKey: idem,
        status: data.status || (isLive ? "processing" : "completed"),
        modeLabel: isLive ? "LIVE NIBSS TRANSFER" : "PROXIM SANDBOX PAID",
        recipientName: accountName,
        bankName: bankName || bankCode,
        bankCode,
        accountNumber: acct,
        amountNgn: amt,
        feeNgn: actualFee,
        totalDebitNgn: amt + actualFee,
        rail: data.rail || data.route || "Proxim Smart Naira Payout",
        narration,
        timestamp: nowIso,
      };
      if (session) {
        session.wallet.ngnBalance = Math.max(0, Number((session.wallet.ngnBalance - receipt.totalDebitNgn).toFixed(2)));
        session.transactions.unshift({
          id: receipt.reference,
          type: "debit",
          title: `Transfer to ${accountName}`,
          counterparty: `${bankName} · ${acct}`,
          amountNgn: amt,
          feeNgn: actualFee,
          status: receipt.status,
          timestamp: nowIso,
        });
      }
      return { ok: true, status: 200, mode: isLive ? "proxim_live" : "proxim_sandbox", receipt, upstream: data };
    } catch (err) {
      return { ok: false, status: 502, error: `Could not reach Proxim payout API: ${err.message}` };
    }
  }

  // Zero-config stateful demo wallet debit (no live funds moved)
  if (session && session.wallet.ngnBalance < totalDebitNgn) {
    return {
      ok: false,
      status: 400,
      error: `Insufficient wallet balance. Available: ₦${session.wallet.ngnBalance.toLocaleString("en-NG")}, needed: ₦${totalDebitNgn.toLocaleString("en-NG")} (incl. ₦${feeNgn} fee).`,
    };
  }

  const simRef = `PRX-LENS-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
  const receipt = {
    reference: simRef,
    idempotencyKey: idem,
    status: "simulated_completed",
    modeLabel: "PROXIM TRANSFER COMPLETE (DEMO WALLET)",
    recipientName: accountName,
    bankName: bankName || bankCode,
    bankCode,
    accountNumber: acct,
    amountNgn: amt,
    feeNgn,
    totalDebitNgn,
    rail: "Dedicated Naira VA → NIBSS NIP (Smart Route)",
    narration,
    timestamp: nowIso,
  };

  if (session) {
    session.wallet.ngnBalance = Math.max(0, Number((session.wallet.ngnBalance - totalDebitNgn).toFixed(2)));
    session.transactions.unshift({
      id: simRef,
      type: "debit",
      title: `Transfer to ${accountName}`,
      counterparty: `${bankName} · ${acct}`,
      amountNgn: amt,
      feeNgn,
      status: "completed",
      timestamp: nowIso,
    });
  }

  return {
    ok: true,
    status: 200,
    mode: "demo_simulation",
    receipt,
    apiPreview: {
      endpoint: `${apiBase}/payouts/naira`,
      headers: { "Idempotency-Key": idem },
      body: { amountNgn: amt, bankCode, accountNumber: acct, accountName, narration, pin: "****" },
    },
  };
}
