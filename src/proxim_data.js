/**
 * 100% Live Proxim Consumer & Banking API Client (Zero Dummy Values)
 *
 * Connects Proxim Zero-UI directly to live production Proxim (https://proximfi.xyz/api/app/v1):
 *   - Real Email OTP + 4-digit PIN Sign-In (existing Proxim users OR instant new wallet creation)
 *   - Automatic 15-minute access token rotation via /auth/refresh
 *   - Real unified balances (Nombank Paj VA Naira + Nuvion Global NGN/USD/GBP/EUR + On-Chain Arc/Solana USDC + Savings)
 *   - Real live NGN/USD FX rates & EarnKit USDC savings APY
 *   - Real live transaction history (also powers live Fake Bank Alert ledger cross-checking!)
 *   - Real live NIBSS multi-bank holder verification & Recipient Fraud Shield
 *   - Real live Naira payouts (POST /actions/payout.ngn/intent + POST /actions/confirm)
 *   - Real live @username P2P lookups & transfers
 *
 * ZERO hardcoded balances, ZERO hardcoded FX rates, ZERO simulated fake receipts.
 */

import crypto from "node:crypto";

const SESSION_STORE = new Map();

export function getProximAppApiBase() {
  return String(process.env.PROXIM_APP_API_BASE || "https://proximfi.xyz/api/app/v1").trim().replace(/\/+$/, "");
}

export function getProximApiBase() {
  return String(process.env.PROXIM_API_BASE || "https://proximfi.xyz/api/v1").trim().replace(/\/+$/, "");
}

export function getProximServerKey() {
  return String(process.env.PROXIM_API_KEY || process.env.PROXIM_SANDBOX_API_KEY || "").trim();
}

export function getOrCreateSession(sessionId = "default") {
  const key = String(sessionId || "default").slice(0, 64);
  if (!SESSION_STORE.has(key)) {
    SESSION_STORE.set(key, {
      id: key,
      deviceId: `plens_web_${crypto.randomBytes(12).toString("hex")}`,
      accountType: "personal",
      auth: null, // { accessToken, refreshToken, expiresAtMs, user }
      authFlow: null, // { stage, email, signupId, pinChallengeId, mode, userName, resumeAfterLogin }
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

async function appApiFetch(pathname, { method = "GET", body = null, token = null, accountType = null, timeoutMs = 25_000 } = {}) {
  const base = getProximAppApiBase();
  const url = `${base}${pathname.startsWith("/") ? pathname : `/${pathname}`}`;
  const headers = {
    Accept: "application/json",
    Origin: "https://proximfi.xyz",
  };
  if (body !== null) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  if (accountType) headers["X-Proxim-Account"] = accountType;

  const res = await fetch(url, {
    method,
    headers,
    ...(body !== null ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const errObj = data?.error;
    const msg =
      (typeof errObj === "string" ? errObj : errObj?.message) ||
      data?.message ||
      `Proxim API returned HTTP ${res.status}`;
    const err = new Error(msg);
    err.status = res.status;
    err.code = (typeof errObj === "object" ? errObj?.code : null) || data?.code || `http_${res.status}`;
    err.data = data;
    throw err;
  }
  return data;
}

async function ensureFreshToken(session) {
  if (!session?.auth?.accessToken) return null;
  // Refresh 60s before expiry
  if (session.auth.expiresAtMs && Date.now() < session.auth.expiresAtMs - 60_000) {
    return session.auth.accessToken;
  }
  if (!session.auth.refreshToken) return session.auth.accessToken;
  try {
    const refreshed = await appApiFetch("/auth/refresh", {
      method: "POST",
      body: { refreshToken: session.auth.refreshToken, deviceId: session.deviceId },
    });
    if (refreshed?.session?.accessToken) {
      session.auth.accessToken = refreshed.session.accessToken;
      if (refreshed.session.refreshToken) session.auth.refreshToken = refreshed.session.refreshToken;
      session.auth.expiresAtMs = Date.now() + Number(refreshed.session.expiresIn || 900) * 1000;
      return session.auth.accessToken;
    }
  } catch {
    session.auth = null;
    return null;
  }
  return session.auth.accessToken;
}

async function authedAppFetch(session, pathname, opts = {}) {
  const token = await ensureFreshToken(session);
  if (!token) {
    const err = new Error("Sign in to your Proxim account first.");
    err.status = 401;
    err.code = "auth_required";
    throw err;
  }
  try {
    return await appApiFetch(pathname, { ...opts, token, accountType: opts.accountType || session.accountType });
  } catch (err) {
    if (err.status === 401 && session.auth?.refreshToken) {
      session.auth.expiresAtMs = 0;
      const retryTok = await ensureFreshToken(session);
      if (retryTok) {
        return appApiFetch(pathname, { ...opts, token: retryTok, accountType: opts.accountType || session.accountType });
      }
    }
    throw err;
  }
}

// ── Live Consumer Auth Flows (Email OTP + Existing/New 4-Digit PIN) ──────────

export async function startProximEmailAuth(session, email) {
  const cleanEmail = String(email || "").trim().toLowerCase();
  const data = await appApiFetch("/auth/signup/start", {
    method: "POST",
    body: {
      email: cleanEmail,
      deviceId: session.deviceId,
      platform: "web",
      deviceName: "Proxim Zero-UI Web",
    },
  });
  return {
    signupId: data.signupId,
    mode: data.mode || "signup", // "existing_account" | "signup"
    email: cleanEmail,
    otpExpiresInSec: data.otpExpiresInSec || 600,
  };
}

export async function verifyProximEmailOtp(session, signupId, code) {
  const data = await appApiFetch("/auth/signup/verify-otp", {
    method: "POST",
    body: {
      signupId: String(signupId).trim(),
      code: String(code).trim(),
    },
  });
  return data;
}

export async function finishProximExistingPinLogin(session, pinChallengeId, pin) {
  const data = await appApiFetch("/auth/login/pin", {
    method: "POST",
    body: {
      pinChallengeId: String(pinChallengeId).trim(),
      pin: String(pin).trim(),
      deviceId: session.deviceId,
      platform: "web",
      deviceName: "Proxim Zero-UI Web",
    },
  });
  if (data?.session?.accessToken) {
    session.auth = {
      accessToken: data.session.accessToken,
      refreshToken: data.session.refreshToken || null,
      expiresAtMs: Date.now() + Number(data.session.expiresIn || 900) * 1000,
      user: data.user || null,
    };
  }
  return data;
}

export async function finishProximNewSignupPin(session, signupId, pin, displayName = null) {
  const data = await appApiFetch("/auth/signup/finish-pin", {
    method: "POST",
    body: {
      signupId: String(signupId).trim(),
      pin: String(pin).trim(),
      acceptTerms: true,
      ...(displayName ? { displayName: String(displayName).trim().slice(0, 64) } : {}),
      deviceName: "Proxim Zero-UI Web",
    },
  });
  if (data?.session?.accessToken) {
    session.auth = {
      accessToken: data.session.accessToken,
      refreshToken: data.session.refreshToken || null,
      expiresAtMs: Date.now() + Number(data.session.expiresIn || 900) * 1000,
      user: data.user || null,
    };
  }
  return data;
}

export async function logoutProximSession(session) {
  if (session?.auth?.accessToken) {
    try {
      await appApiFetch("/auth/logout", { method: "POST", token: session.auth.accessToken });
    } catch { }
  }
  session.auth = null;
  session.authFlow = null;
  session.pendingAction = null;
}

// ── Live Proxim Wallet, Rates, Transactions & KYC Context ────────────────────

export async function fetchProximLiveContext(session, { includeTransactions = false, includeKyc = false } = {}) {
  const nibssLive = String(process.env.PROXIM_DISABLE_LIVE_NIBSS || "").toLowerCase() !== "true";
  const baseOut = {
    authenticated: false,
    accountType: session.accountType || "personal",
    user: null,
    wallet: null,
    rates: null,
    kyc: null,
    transactions: [],
    nibssLive,
    privacyTotals: { ...session.privacyTotals },
  };

  if (session?.auth?.accessToken) {
    try {
      const reqs = [
        authedAppFetch(session, `/balances?account=${encodeURIComponent(session.accountType || "personal")}`),
        authedAppFetch(session, "/banks/rates").catch(() => null),
        authedAppFetch(session, "/savings").catch(() => null),
        includeTransactions ? authedAppFetch(session, `/transactions?limit=15&account=${encodeURIComponent(session.accountType || "personal")}`).catch(() => null) : Promise.resolve(null),
        includeKyc ? authedAppFetch(session, "/kyc/status").catch(() => null) : Promise.resolve(null),
      ];
      const [bal, ratesRes, savRes, txRes, kycRes] = await Promise.all(reqs);

      const u = session.auth.user || {};
      const ngnAccounts = Array.isArray(bal?.ngnAccounts) ? bal.ngnAccounts : [];
      const fiatBalances = Array.isArray(bal?.fiatBalances) ? bal.fiatBalances : [];
      const txList = Array.isArray(txRes?.transactions) ? txRes.transactions : (Array.isArray(txRes) ? txRes : []);

      const offRate = Number(ratesRes?.offRampRate || bal?.usdToNgnRate || 0) || null;
      const onRate = Number(ratesRes?.onRampRate || 0) || null;
      const bestApy = Number(
        savRes?.pools?.[0]?.userApy ??
        savRes?.pools?.[0]?.apy ??
        savRes?.position?.currentApy ??
        savRes?.position?.apy ??
        savRes?.apy ??
        savRes?.bestApy ??
        savRes?.vaults?.[0]?.apy ??
        0
      ) || null;

      const normalizedTxs = txList.map((t) => {
        const isIn = String(t.direction || "").toLowerCase() === "in" || /deposit|receive|inflow|credit|onramp/i.test(String(t.type || ""));
        const cpObj = t.counterparty && typeof t.counterparty === "object" ? t.counterparty : null;
        const cpLabel = cpObj ? [cpObj.name, cpObj.detail].filter(Boolean).join(" · ") : (typeof t.counterparty === "string" ? t.counterparty : "");
        const fiatAmt = t.fiatAmount != null ? Number(t.fiatAmount) : (t.sourceAmount != null ? Number(t.sourceAmount) : (t.amountNgn != null ? Number(t.amountNgn) : null));
        const rawAmt = Number(t.amount || 0);
        const dec = Number(t.decimals ?? 18);
        const usdcAmt = t.amountUsdc != null ? Number(t.amountUsdc) : (rawAmt > 0 && /^\d+$/.test(String(t.amount || "")) ? rawAmt / (10 ** dec) : (rawAmt > 0 ? rawAmt : null));
        return {
          ...t,
          direction: isIn ? "in" : "out",
          title: t.title || t.narration || t.category || String(t.type || "Transaction").replace(/_/g, " "),
          counterpartyLabel: cpLabel || t.narration || t.chain || "Proxim",
          fiatAmount: fiatAmt,
          fiatCurrency: t.fiatCurrency || (fiatAmt != null ? "NGN" : null),
          amountUsdc: usdcAmt,
          timestamp: t.createdAt || t.timestamp || null,
        };
      });

      return {
        authenticated: true,
        source: "proxim_live_app_api",
        accountType: bal?.accountType || session.accountType || "personal",
        user: {
          name: u.displayName || u.senderName || u.username || u.email || "Proxim User",
          username: u.username || null,
          email: u.email || null,
          hasBusiness: Boolean(u.hasBusinessAccount || u.businessAddress),
        },
        wallet: {
          totalNgn: bal?.totalNgn != null ? Number(bal.totalNgn) : null,
          totalUsdc: Number(bal?.totalUsdc || 0),
          onchainUsdc: Number(bal?.onchainUsdc ?? bal?.totalUsdc ?? 0),
          nairaVaBalanceNgn: Number(bal?.nairaVaBalanceNgn || 0),
          nairaVaEligibleOnrampNgn: Number(bal?.nairaVaEligibleOnrampNgn || 0),
          nairaVaNairaOnlyNgn: Number(bal?.nairaVaNairaOnlyNgn || 0),
          nuvionTotalNgn: bal?.nuvionTotalNgn != null ? Number(bal.nuvionTotalNgn) : 0,
          nuvionTotalUsd: Number(bal?.nuvionTotalUsd || 0),
          savingsUsdc: Number(bal?.savingsUsdc || 0),
          netWorthUsdc: Number(bal?.netWorthUsdc || bal?.totalUsdc || 0),
          fiatBalances,
          ngnAccounts,
          depositAddress: bal?.depositAddress || null,
        },
        rates: {
          offRampRate: offRate,
          onRampRate: onRate,
          usdToNgnRate: offRate || Number(bal?.usdToNgnRate || 0) || null,
          savingsApyPct: bestApy,
        },
        kyc: kycRes || null,
        transactions: normalizedTxs,
        nibssLive,
        privacyTotals: { ...session.privacyTotals },
      };
    } catch (err) {
      if (err.status === 401) {
        session.auth = null;
      } else {
        return { ...baseOut, authenticated: Boolean(session.auth), apiError: err.message };
      }
    }
  }

  // Optional server-side Proxim API key enrichment (if configured in .env)
  const apiKey = getProximServerKey();
  const userId = String(process.env.PROXIM_USER_ID || "").trim();
  if (apiKey && userId) {
    try {
      const apiBase = getProximApiBase();
      const headers = { Authorization: `Bearer ${apiKey}` };
      const [balRes, fxRes] = await Promise.all([
        fetch(`${apiBase}/wallets/${encodeURIComponent(userId)}/balance`, { headers, signal: AbortSignal.timeout(8000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch(`${apiBase}/offramp/rates`, { headers, signal: AbortSignal.timeout(6000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
      ]);
      if (balRes) {
        const rate = Number(fxRes?.rate || fxRes?.ngnPerUsd || fxRes?.data?.rate || 0) || null;
        const nairaVa = Number(balRes?.nairaVirtualAccount?.balanceNgn ?? balRes?.balances?.ngn ?? 0);
        const onchain = Number(balRes?.onchain?.usdc ?? balRes?.balances?.usdc ?? 0);
        return {
          authenticated: true,
          source: apiKey.startsWith("prx_live_") ? "proxim_live_key" : "proxim_sandbox_key",
          accountType: session.accountType || "personal",
          user: { name: `Proxim Account ${userId}`, username: null, email: null, hasBusiness: false },
          wallet: {
            totalNgn: rate ? Math.round(nairaVa + onchain * rate) : nairaVa,
            totalUsdc: onchain,
            onchainUsdc: onchain,
            nairaVaBalanceNgn: nairaVa,
            nuvionTotalNgn: Number(balRes?.heldFiat?.ngn || 0),
            nuvionTotalUsd: Number(balRes?.heldFiat?.totalUsd || 0),
            savingsUsdc: 0,
            netWorthUsdc: onchain,
            fiatBalances: [],
            ngnAccounts: [],
          },
          rates: { offRampRate: rate, onRampRate: null, usdToNgnRate: rate, savingsApyPct: null },
          kyc: null,
          transactions: [],
          nibssLive,
          privacyTotals: { ...session.privacyTotals },
        };
      }
    } catch { }
  }

  return baseOut;
}

// ── Live Proxim Ledger Cross-Check for Anti-Scam Fake Bank Alert Auditing ────

export async function crossCheckReceiptAgainstLiveLedger(session, receiptAudit) {
  if (!session?.auth?.accessToken) {
    return {
      checked: false,
      reason: "not_signed_in",
      note: "Sign in to your Proxim account to also cross-check this alert against your live incoming transaction ledger.",
    };
  }
  try {
    const txRes = await authedAppFetch(session, `/transactions?limit=40&account=${encodeURIComponent(session.accountType || "personal")}`);
    const txs = Array.isArray(txRes?.transactions) ? txRes.transactions : (Array.isArray(txRes) ? txRes : []);
    const claimed = Number(receiptAudit?.claimedAmount || 0);
    const ref = String(receiptAudit?.reference || "").trim().toLowerCase();

    const inbound = txs.filter((t) =>
      String(t.direction || "").toLowerCase() === "in" ||
      /deposit|receive|inflow|credit|onramp|payment_received/i.test(String(t.type || ""))
    );
    const match = inbound.find((t) => {
      const txRef = String(t.reference || t.txHash || t.id || "").toLowerCase();
      if (ref && ref.length >= 6 && txRef && (txRef.includes(ref) || ref.includes(txRef))) return true;
      const amtNgn = Number(t.fiatAmount ?? t.sourceAmount ?? t.amountNgn ?? 0);
      if (claimed > 0 && amtNgn > 0 && Math.abs(amtNgn - claimed) <= Math.max(50, claimed * 0.015)) return true;
      return false;
    });

    if (match) {
      const matchedAmt = Number(match.fiatAmount ?? match.sourceAmount ?? match.amountNgn ?? claimed);
      return {
        checked: true,
        matched: true,
        matchedTx: {
          reference: match.reference || match.txHash || match.id || null,
          amountNgn: matchedAmt,
          status: match.status || "confirmed",
          timestamp: match.createdAt || match.timestamp || null,
        },
        note: `Verified in your live Proxim ledger: matching credit of ₦${matchedAmt.toLocaleString("en-NG")} (${match.status || "confirmed"}).`,
      };
    }
    return {
      checked: true,
      matched: false,
      checkedCount: inbound.length,
      note: `Checked your last ${inbound.length} live Proxim incoming credits — NO matching deposit of ₦${claimed.toLocaleString("en-NG")} has settled in your account.`,
    };
  } catch (err) {
    return { checked: false, error: err.message, note: `Could not query live Proxim ledger right now (${err.message}).` };
  }
}

// ── Live Proxim User Lookup & Real-Money Action Intent / Confirm ─────────────

export async function lookupLiveProximUser(session, query) {
  const clean = String(query || "").replace(/^@/, "").trim();
  if (!clean) return null;
  const data = await authedAppFetch(session, `/users/lookup?query=${encodeURIComponent(clean)}`);
  return data?.user || data || null;
}

export async function prepareLiveNairaPayout(session, {
  amountNgn,
  bankCode,
  bankName,
  accountNumber,
  accountName,
  narration,
}) {
  return authedAppFetch(session, "/actions/payout.ngn/intent", {
    method: "POST",
    body: {
      accountType: session.accountType || "personal",
      amountNgn: Number(Number(amountNgn).toFixed(2)),
      bankCode: String(bankCode),
      bankName: bankName || undefined,
      accountNumber: String(accountNumber),
      accountName: accountName || undefined,
      narration: narration || undefined,
    },
  });
}

export async function prepareLiveUserTransfer(session, { recipient, amountNgn, narration }) {
  return authedAppFetch(session, "/actions/transfer.user/intent", {
    method: "POST",
    body: {
      accountType: session.accountType || "personal",
      recipient: String(recipient).replace(/^@/, "").trim(),
      amountNgn: Number(Number(amountNgn).toFixed(2)),
      narration: narration || undefined,
    },
  });
}

export async function confirmLiveProximAction(session, { challengeId, pin }) {
  return authedAppFetch(session, "/actions/confirm", {
    method: "POST",
    body: {
      challengeId: String(challengeId),
      pin: String(pin).trim(),
    },
  });
}

/**
 * Direct server-key fallback payout (ONLY when user/server explicitly supplied a real Proxim API key).
 * Never returns fake/simulated receipts!
 */
export async function executeServerKeyPayout({
  accountNumber,
  bankCode,
  bankName,
  accountName,
  amountNgn,
  narration = "Proxim AI transfer",
  pin,
  idempotencyKey = null,
  apiKeyOverride = null,
}) {
  const apiKey = String(apiKeyOverride || getProximServerKey() || "").trim();
  if (!apiKey) {
    const err = new Error("Sign in to your Proxim account to send live payouts.");
    err.status = 401;
    err.code = "auth_required";
    throw err;
  }
  const idem =
    typeof idempotencyKey === "string" && idempotencyKey.trim().length >= 8
      ? idempotencyKey.trim()
      : `plens_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
  const apiBase = getProximApiBase();
  const isLive = apiKey.startsWith("prx_live_");
  const upstream = await fetch(`${apiBase}/payouts/naira`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "Idempotency-Key": idem,
    },
    signal: AbortSignal.timeout(30_000),
    body: JSON.stringify({
      amountNgn: Number(amountNgn),
      bankCode: String(bankCode),
      accountNumber: String(accountNumber),
      accountName: String(accountName),
      narration,
      pin: String(pin).trim(),
    }),
  });
  const data = await upstream.json().catch(() => ({}));
  if (!upstream.ok || data?.success === false) {
    const err = new Error(data?.error || data?.message || `Proxim payout returned HTTP ${upstream.status}`);
    err.status = upstream.status || 400;
    err.code = data?.code || "payout_failed";
    throw err;
  }
  const feeNgn = Number.isFinite(Number(data.feeNgn)) ? Number(data.feeNgn) : 0;
  return {
    mode: isLive ? "proxim_live" : "proxim_sandbox",
    receipt: {
      reference: data.reference || data.transferId || data.withdrawalId || idem,
      idempotencyKey: idem,
      status: data.status || (isLive ? "processing" : "completed"),
      modeLabel: isLive ? "LIVE PROXIM NIBSS TRANSFER" : "PROXIM SANDBOX TRANSFER",
      recipientName: accountName,
      bankName: bankName || bankCode,
      bankCode,
      accountNumber,
      amountNgn: Number(amountNgn),
      feeNgn,
      totalDebitNgn: Number(amountNgn) + feeNgn,
      rail: data.rail || data.selectedRail || "Proxim Smart Naira Router",
      narration,
      timestamp: new Date().toISOString(),
    },
    upstream: data,
  };
}
