/**
 * Tether QVAC TranscribePsy2 Local Audio Transcription & Voice-to-Payment Intent Binder
 *
 * Connects to a local QVAC TranscribePsy2 server (qvac/TranscribePsy2-0.6B-ggufs via
 * qvac-fabric-speech.cpp / OpenAI-compatible /v1/audio/transcriptions) when configured
 * via TRANSCRIBEPSY_BASE_URL, and also parses transcripts captured locally by browser
 * SpeechRecognition so judges can demo Voice + Vision ("Snap + Speak") immediately!
 *
 * Example spoken commands:
 *   - "Pay 5,000 naira to the Flutterwave account for groceries"
 *   - "Send 10k to OPay for lunch"
 *   - "Transfer 25000 to GTBank account"
 */

import { matchBankByHint } from "./stop_before_pay.js";

export async function transcribeWithTranscribePsy({ audioBuffer, mimeType = "audio/webm", filename = "voice.webm" } = {}) {
  const baseUrl = String(process.env.TRANSCRIBEPSY_BASE_URL || "").trim().replace(/\/+$/, "");
  if (!baseUrl) {
    return {
      ok: false,
      runtime: "unconfigured",
      error: "Set TRANSCRIBEPSY_BASE_URL (e.g. http://127.0.0.1:8081/v1 running qvac/TranscribePsy2-0.6B-ggufs) or use browser local voice input.",
    };
  }
  const endpoint = /\/audio\/transcriptions$/i.test(baseUrl) ? baseUrl : `${baseUrl}/audio/transcriptions`;
  const model = String(process.env.TRANSCRIBEPSY_MODEL || "qvac/TranscribePsy2-0.6B").trim();

  const form = new FormData();
  const blob = new Blob([audioBuffer], { type: mimeType });
  form.append("file", blob, filename);
  form.append("model", model);

  const startedAt = Date.now();
  const res = await fetch(endpoint, {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(30_000),
  });
  const textBody = await res.text();
  if (!res.ok) {
    throw new Error(`TranscribePsy HTTP ${res.status}: ${textBody.slice(0, 200)}`);
  }
  let text = "";
  try {
    const json = JSON.parse(textBody);
    text = String(json.text || json.transcript || "").trim();
  } catch {
    text = textBody.trim();
  }
  return {
    ok: true,
    runtime: "transcribepsy_local",
    model,
    transcript: text,
    audioBytesProcessedLocally: Buffer.isBuffer(audioBuffer) ? audioBuffer.length : 0,
    audioBytesSentToCloud: 0,
    latencyMs: Date.now() - startedAt,
  };
}

export async function checkTranscribePsyHealth() {
  const baseUrl = String(process.env.TRANSCRIBEPSY_BASE_URL || "").trim().replace(/\/+$/, "");
  if (!baseUrl) {
    return { configured: false, healthy: false, mode: "browser_speech_fallback", model: "qvac/TranscribePsy2-0.6B" };
  }
  const root = baseUrl.replace(/\/v1$/i, "");
  try {
    const r = await fetch(`${root}/health`, { signal: AbortSignal.timeout(2000) });
    return { configured: true, healthy: r.ok, endpoint: baseUrl, mode: "transcribepsy_local", model: process.env.TRANSCRIBEPSY_MODEL || "qvac/TranscribePsy2-0.6B" };
  } catch (err) {
    return { configured: true, healthy: false, endpoint: baseUrl, mode: "browser_speech_fallback", error: err.message };
  }
}

/**
 * Deterministically parse a spoken payment command into structured intent fields:
 *   "Pay 5,000 naira to the Flutterwave account for lunch"
 *   -> { amountNgn: 5000, bankHint: "Flutterwave MFB", bankCode: "090567", narration: "lunch" }
 */
export function parseVoicePaymentIntent(rawTranscript) {
  const text = String(rawTranscript || "").trim();
  if (!text) return null;

  // 1. Parse numeric amount (handles "5,000", "5000", "₦5,000", "5k", "2.5k", "10 thousand")
  let amountNgn = null;
  const kMatch = text.match(/(?:₦|ngn|naira)?\s*(\d+(?:\.\d+)?)\s*(k|thousand)\b/i);
  const plainMatch = text.match(/(?:₦|ngn|\bpay\b|\bsend\b|\btransfer\b)\s*(?:₦|ngn)?\s*(\d{1,3}(?:,\d{3})+|\d{3,7})(?:\.\d{1,2})?/i)
    || text.match(/\b(\d{1,3}(?:,\d{3})+|\d{3,7})\s*(?:naira|ngn)\b/i);

  if (kMatch) {
    amountNgn = Math.round(Number(kMatch[1]) * 1000);
  } else if (plainMatch) {
    amountNgn = Math.round(Number(String(plainMatch[1]).replace(/,/g, "")));
  }

  // 2. Match any mentioned Nigerian bank name
  const bankMatch = matchBankByHint(text);

  // 3. Extract optional narration after "for ..."
  let narration = null;
  const forMatch = text.match(/\bfor\s+([a-z0-9\s,&'#-]{2,60}?)(?:\.|$|\bvia\b|\busing\b|\bon\b|\bto\b)/i);
  if (forMatch) {
    narration = forMatch[1].trim();
  }

  return {
    transcript: text,
    amountNgn: Number.isFinite(amountNgn) && amountNgn >= 100 ? amountNgn : null,
    bankHint: bankMatch?.name || null,
    bankNipCode: bankMatch?.nipCode || null,
    narration,
  };
}

/**
 * Bind a parsed voice intent to the best verified NIBSS recipient match from VisionPsy2!
 */
export function bindVoiceIntentToHolders(voiceIntent, candidates = []) {
  if (!voiceIntent) return null;
  const allHolders = [];
  for (const c of candidates) {
    const matches = Array.isArray(c.resolvedMatches) && c.resolvedMatches.length > 0
      ? c.resolvedMatches
      : (c.bankName && c.accountNumber ? [{ bankName: c.bankName, bankCode: c.bankCode, accountNumber: c.accountNumber, accountName: c.verifiedName || c.extractedName, verified: Boolean(c.nibssVerified) }] : []);
    for (const m of matches) allHolders.push(m);
  }

  let matchedHolder = null;
  if (voiceIntent.bankHint && allHolders.length > 0) {
    const target = voiceIntent.bankHint.toLowerCase();
    matchedHolder = allHolders.find((h) =>
      String(h.bankName || "").toLowerCase().includes(target.split(" ")[0]) ||
      (voiceIntent.bankNipCode && String(h.bankCode || "") === voiceIntent.bankNipCode)
    ) || null;
  } else if (allHolders.length === 1) {
    matchedHolder = allHolders[0];
  }

  return {
    ...voiceIntent,
    matchedHolder,
    autoSelected: Boolean(matchedHolder),
    note: matchedHolder
      ? `Voice matched ${matchedHolder.accountName || matchedHolder.accountNumber} (${matchedHolder.bankName})${voiceIntent.amountNgn ? ` · ₦${voiceIntent.amountNgn.toLocaleString()}` : ""}${voiceIntent.narration ? ` · "${voiceIntent.narration}"` : ""} — stopped at PIN gate.`
      : `Voice parsed${voiceIntent.amountNgn ? ` ₦${voiceIntent.amountNgn.toLocaleString()}` : ""}${voiceIntent.bankHint ? ` for ${voiceIntent.bankHint}` : ""}; select the exact verified recipient below.`,
  };
}
