/**
 * Dual-runtime QVAC VisionPsy2 client supporting:
 *   1. OpenAI-compatible HTTP servers: llama-server (llama.cpp GGUF), vLLM, or server/hf_server.py
 *   2. Direct in-process @qvac/sdk GGUF runtime (zero network calls)
 *
 * Strictly follows Tether AI Research's VisionPsy2 evaluation contract:
 *   - Image content block ALWAYS placed BEFORE text prompt
 *   - Non-thinking mode (enable_thinking: false / reasoning_budget: 0)
 *   - Greedy deterministic decoding (temperature: 0 / temp: 0, repeat_penalty: 1)
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const PROMPTS = Object.freeze({
  store_sign: `You are Proxim Lens, a private local payment-sign reader powered by QVAC VisionPsy2.

Inspect this photo of a store counter sign, POS stand, wall placard, menu, or chat screenshot and extract EVERY bank account number and @username visible.

Return ONLY valid JSON — no markdown, no commentary — in this exact shape:
{
  "store_name": "<shop or vendor name visible on the sign, or null>",
  "accounts": [
    {
      "account_number": "<exact digits printed on the sign>",
      "bank_name": "<bank, fintech, or virtual-account provider name next to this account, e.g. OPay, Moniepoint, GTBank, PalmPay, Kuda, Access, Zenith, UBA, Wema, Providus, Flutterwave, Nombank, SafeHaven, Paystack, Titan Trust — or JSON null>",
      "account_name": "<account holder or business name next to this account, or JSON null>",
      "legibility": "clear" | "partial" | "blurry"
    }
  ],
  "proxim_handles": ["<@username if visible>"],
  "amount": <numeric price/total if shown, else null>,
  "currency": "<NGN | USD | GBP | EUR | null>",
  "image_quality": "sharp" | "mild_blur" | "severe_blur" | "glare",
  "ambiguity_notes": ["<describe any smudged digits, glare, cropped text, or conflicting amounts>"],
  "confidence": "high" | "medium" | "low",
  "unreadable": false
}

Rules:
- ALWAYS use real JSON null (never the string "null") when a field is absent.
- NEVER invent digits or guess smudged numbers. If any digit is unclear, set legibility to "blurry", confidence to "low", and explain in ambiguity_notes.
- Extract ALL bank accounts shown (shop placards often list 2 to 4 banks).
- If no account numbers or @handles are readable, return { "unreadable": true, "accounts": [], "proxim_handles": [], "confidence": "low", "image_quality": "severe_blur", "ambiguity_notes": ["Text is unreadable"] }.`,

  invoice: `You are Proxim Lens, a private local invoice & WhatsApp payment reader powered by QVAC VisionPsy2.

Inspect this invoice, handwritten bill, utility notice, or chat transfer screenshot and extract structured payment fields.

Return ONLY valid JSON — no markdown, no commentary — in this exact shape:
{
  "document_type": "invoice" | "handwritten_bill" | "bank_transfer" | "receipt" | "unknown",
  "recipient_name": "<person or business to pay, or null>",
  "recipient_account": "<bank account number if visible, or null>",
  "recipient_bank": "<bank name if visible, or null>",
  "amount": <final payable numeric total, or null>,
  "currency": "<NGN | USD | GBP | EUR | null>",
  "line_items": [
    { "description": "<item>", "quantity": <number>, "unit_price": <number>, "line_total": <number> }
  ],
  "reference": "<invoice or order reference, or null>",
  "has_crossed_out_or_conflicting_totals": false,
  "image_quality": "sharp" | "mild_blur" | "severe_blur" | "glare",
  "ambiguity_notes": ["<note any scratched-out numbers, math mismatch, or blurred digits>"],
  "confidence": "high" | "medium" | "low",
  "unreadable": false
}

Rules:
- NEVER invent figures or silently resolve crossed-out totals — flag them in has_crossed_out_or_conflicting_totals and ambiguity_notes.
- Default currency to "NGN" if ₦ or NGN is visible.`,

  kyc_precheck: `You are Proxim Lens, a 100% local zero-cloud KYC document quality inspector powered by QVAC VisionPsy2.

Inspect this ID card, passport, or proof-of-address photo BEFORE upload so the user avoids compliance rejections.

Return ONLY valid JSON — no markdown, no commentary — in this exact shape:
{
  "document_type_detected": "passport" | "national_id" | "drivers_license" | "residence_permit" | "proof_of_address" | "unknown",
  "side_detected": "front" | "back" | "single_page" | "unknown",
  "blur_level": "sharp" | "mild_blur" | "severe_blur",
  "glare_detected": false,
  "cropped_edges": false,
  "face_visible": true,
  "full_name_readable": true,
  "id_number_readable": true,
  "expiry_date_visible": true,
  "expiry_date": "<YYYY-MM-DD if clearly printed, else null>",
  "issues": ["<exact actionable fix for the user>"],
  "confidence": "high" | "medium" | "low",
  "ready_for_submission": true
}

Rules:
- Be conservative: flash glare, blur, missing expiry date, or cropped corners MUST set ready_for_submission to false.
- NEVER fabricate an expiry_date that is not clearly visible.`,
});

export function extractJsonFromModelOutput(rawText) {
  let s = String(rawText || "").trim();
  if (!s) throw new Error("VisionPsy2 returned an empty response");
  s = s.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  s = s.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  const tryParse = (candidate) => {
    try {
      return JSON.parse(candidate);
    } catch {
      // Repair trailing commas before } or ] emitted occasionally by compact 850M models
      const repaired = candidate.replace(/,\s*([}\]])/g, "$1");
      return JSON.parse(repaired);
    }
  };
  try {
    return tryParse(s);
  } catch {
    const start = s.indexOf("{");
    const end = s.lastIndexOf("}");
    if (start !== -1 && end > start) {
      return tryParse(s.slice(start, end + 1));
    }
    throw new Error(`Could not parse JSON from VisionPsy2 output: ${s.slice(0, 180)}`);
  }
}

let _qvacModelId = null;
let _qvacSdk = null;

async function callViaQvacSdk({ imageBuffer, mimeType, prompt, maxTokens }) {
  const sdk = _qvacSdk || (await import("@qvac/sdk"));
  _qvacSdk = sdk;

  const modelSrc = path.resolve(process.env.VISIONPSY_GGUF_PATH || "./models/VisionPsy2-850M-q4_k_m-imat.gguf");
  const mmprojSrc = path.resolve(process.env.VISIONPSY_MMPROJ_PATH || "./models/mmproj-VisionPsy2-850M-q8.gguf");

  if (!_qvacModelId) {
    _qvacModelId = await sdk.loadModel({
      modelSrc,
      modelType: "llamacpp-completion",
      modelConfig: {
        projectionModelSrc: mmprojSrc,
        device: process.env.VISIONPSY_DEVICE || "cpu",
        ctx_size: 16384,
        "image-min-tokens": 64,
        "image-max-tokens": 16384,
        "image-max-megapixels": 1000,
        image_tile_mode: "disabled",
        verbosity: sdk.VERBOSITY?.ERROR ?? 0,
      },
    });
  }

  const ext = mimeType === "image/png" ? "png" : mimeType === "image/webp" ? "webp" : "jpg";
  const tmpFile = path.join(os.tmpdir(), `proxim-lens-${Date.now()}-${Math.random().toString(36).slice(2)}.${ext}`);
  fs.writeFileSync(tmpFile, imageBuffer);

  const startedAt = Date.now();
  try {
    const run = sdk.completion({
      modelId: _qvacModelId,
      history: [
        {
          role: "user",
          content: [
            { type: "media", path: tmpFile },
            { type: "text", text: prompt },
          ],
        },
      ],
      stream: true,
      generationParams: {
        temp: 0,
        repeat_penalty: 1,
        predict: maxTokens,
        reasoning_budget: 0,
      },
    });

    let rawText = "";
    for await (const ev of run.events) {
      if (ev.type === "contentDelta") rawText += ev.text;
    }

    return {
      parsed: extractJsonFromModelOutput(rawText),
      rawText,
      runtime: "qvac_sdk",
      model: path.basename(modelSrc),
      latencyMs: Date.now() - startedAt,
    };
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
}

async function callViaHttpServer({ imageBuffer, mimeType, prompt, maxTokens }) {
  const baseUrl = String(process.env.VISIONPSY_BASE_URL || "http://127.0.0.1:8080/v1").trim().replace(/\/+$/, "");
  const endpoint = /\/chat\/completions$/i.test(baseUrl) ? baseUrl : `${baseUrl}/chat/completions`;
  const model = String(process.env.VISIONPSY_MODEL || "qvac/VisionPsy2-850M").trim();
  const apiKey = String(process.env.VISIONPSY_API_KEY || "local-visionpsy").trim();
  const timeoutMs = Number(process.env.VISIONPSY_TIMEOUT_MS || 180_000);

  const base64 = Buffer.isBuffer(imageBuffer) ? imageBuffer.toString("base64") : String(imageBuffer);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(5_000, timeoutMs));
  const startedAt = Date.now();

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      signal: controller.signal,
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: maxTokens,
        response_format: { type: "json_object" },
        chat_template_kwargs: { enable_thinking: false },
        messages: [
          {
            role: "user",
            content: [
              // VisionPsy2 requirement: image BEFORE text
              { type: "image_url", image_url: { url: `data:${mimeType};base64,${base64}` } },
              { type: "text", text: prompt },
            ],
          },
        ],
      }),
    });

    const textBody = await res.text();
    if (!res.ok) {
      throw new Error(`VisionPsy2 HTTP ${res.status}: ${textBody.slice(0, 240)}`);
    }
    const json = JSON.parse(textBody);
    const msg = json?.choices?.[0]?.message || {};
    const rawText = String(msg.content || "").trim() || String(msg.reasoning_content || "").trim();
    return {
      parsed: extractJsonFromModelOutput(rawText),
      rawText,
      runtime: "http",
      model: json?.model || model,
      latencyMs: Date.now() - startedAt,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function runVisionPsy({ mode = "store_sign", imageBuffer, mimeType = "image/jpeg", maxTokens = 1024 } = {}) {
  const prompt = PROMPTS[mode];
  if (!prompt) throw new Error(`Unknown mode '${mode}'. Use: ${Object.keys(PROMPTS).join(", ")}`);

  const runtime = String(process.env.VISIONPSY_RUNTIME || "http").trim().toLowerCase();
  if (runtime === "qvac_sdk") {
    return callViaQvacSdk({ imageBuffer, mimeType, prompt, maxTokens });
  }
  return callViaHttpServer({ imageBuffer, mimeType, prompt, maxTokens });
}

export async function checkVisionPsyHealth() {
  const runtime = String(process.env.VISIONPSY_RUNTIME || "http").trim().toLowerCase();
  if (runtime === "qvac_sdk") {
    const modelSrc = path.resolve(process.env.VISIONPSY_GGUF_PATH || "./models/VisionPsy2-850M-q4_k_m-imat.gguf");
    const mmprojSrc = path.resolve(process.env.VISIONPSY_MMPROJ_PATH || "./models/mmproj-VisionPsy2-850M-q8.gguf");
    return {
      runtime: "qvac_sdk",
      healthy: fs.existsSync(modelSrc) && fs.existsSync(mmprojSrc),
      model: path.basename(modelSrc),
      details: fs.existsSync(modelSrc) ? "GGUF weights ready on disk" : `Missing GGUF weights at ${modelSrc}`,
    };
  }
  const baseUrl = String(process.env.VISIONPSY_BASE_URL || "http://127.0.0.1:8080/v1").trim().replace(/\/+$/, "");
  const rootUrl = baseUrl.replace(/\/v1$/i, "");
  try {
    const r = await fetch(`${baseUrl}/models`, { signal: AbortSignal.timeout(2500) });
    if (r.ok) {
      const d = await r.json().catch(() => ({}));
      const firstModel = d?.data?.[0]?.id || process.env.VISIONPSY_MODEL || "qvac/VisionPsy2-850M";
      return { runtime: "http", healthy: true, endpoint: baseUrl, model: firstModel };
    }
    const h = await fetch(`${rootUrl}/health`, { signal: AbortSignal.timeout(2500) });
    return { runtime: "http", healthy: h.ok, endpoint: baseUrl, model: process.env.VISIONPSY_MODEL || "qvac/VisionPsy2-850M" };
  } catch (err) {
    return {
      runtime: "http",
      healthy: false,
      endpoint: baseUrl,
      model: process.env.VISIONPSY_MODEL || "qvac/VisionPsy2-850M",
      details: err.message,
    };
  }
}
