import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { runVisionPsy, checkVisionPsyHealth } from "./visionpsy_client.js";
import { evaluateStopBeforePay, verifyWithProximSandbox, predictLikelyBanksByNuban, NIGERIAN_BANKS } from "./stop_before_pay.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

// Zero-dependency .env loader so PROXIM_API_KEY / PROXIM_SANDBOX_API_KEY work automatically on `npm start`
function loadDotEnv() {
  const envPath = path.join(ROOT, ".env");
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith("\"") && val.endsWith("\"")) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key && !(key in process.env)) process.env[key] = val;
  }
}
loadDotEnv();

const PUBLIC_DIR = path.join(ROOT, "public");
const FIXTURES_DIR = path.join(ROOT, "eval", "fixtures");
const PORT = Number(process.env.PORT || 3090);

function sendJson(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

function readJsonBody(req, maxBytes = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("Payload too large (max 10 MB)"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function detectMime(base64OrUrl, fallback = "image/jpeg") {
  const m = String(base64OrUrl || "").match(/^data:(image\/[a-z0-9.+-]+);base64,/i);
  return m ? m[1].toLowerCase() : fallback;
}

function stripDataUrl(raw) {
  return String(raw || "").replace(/^data:image\/[a-z0-9.+-]+;base64,/i, "").trim();
}

export function createServer() {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = url.pathname;

    try {
      if (req.method === "GET" && pathname === "/api/health") {
        const vision = await checkVisionPsyHealth();
        if (vision?.model) vision.model = path.basename(vision.model);
        const keySet = String(process.env.PROXIM_API_KEY || process.env.PROXIM_SANDBOX_API_KEY || "").trim();
        const disabled = String(process.env.PROXIM_DISABLE_LIVE_NIBSS || "").trim().toLowerCase() === "true";
        return sendJson(res, 200, {
          ok: true,
          service: "proxim-lens-visionpsy",
          vision,
          sandboxConnected: Boolean(keySet) || !disabled,
          nibssMode: keySet.startsWith("prx_live_") ? "live_nibss" : keySet ? "sandbox" : disabled ? "local_only" : "public_live_nibss",
        });
      }

      if (req.method === "POST" && pathname === "/api/resolve-bank") {
        const body = await readJsonBody(req);
        const acct = String(body?.accountNumber || "").replace(/\D/g, "");
        if (!/^\d{10}$/.test(acct)) return sendJson(res, 400, { error: "Valid 10-digit accountNumber required" });
        const result = await verifyWithProximSandbox({
          bankCode: body?.bankCode || null,
          nipCode: body?.nipCode || null,
          accountNumber: acct,
          accountName: body?.accountName || null,
          apiKeyOverride: body?.proximApiKey || null,
        });
        return sendJson(res, 200, {
          success: true,
          accountNumber: acct,
          likelyBanks: predictLikelyBanksByNuban(acct),
          ...result,
        });
      }

      if (req.method === "POST" && pathname === "/api/payout") {
        const body = await readJsonBody(req);
        const accountNumber = String(body?.accountNumber || "").replace(/\D/g, "");
        const bankCode = String(body?.bankCode || "").trim();
        const bankName = String(body?.bankName || "").trim();
        const accountName = String(body?.accountName || "").trim();
        const amountNgn = Number(body?.amountNgn);
        const pin = String(body?.pin || "").trim();
        const narration = String(body?.narration || "Proxim Lens See-to-Pay transfer").trim().slice(0, 120);
        const fraudRiskLevel = String(body?.fraudRiskLevel || "clear").toLowerCase();
        const fraudAcknowledged = Boolean(body?.fraudAcknowledged);

        if (!/^\d{10}$/.test(accountNumber)) {
          return sendJson(res, 400, { success: false, error: "Valid 10-digit recipient accountNumber is required." });
        }
        if (!bankCode || !accountName) {
          return sendJson(res, 400, { success: false, error: "Verify and select a bank holder before sending." });
        }
        if (!Number.isFinite(amountNgn) || amountNgn < 100) {
          return sendJson(res, 400, { success: false, error: "Minimum transfer amount is NGN 100." });
        }
        if (!/^\d{4,12}$/.test(pin)) {
          return sendJson(res, 400, { success: false, error: "Enter your 4-digit Transaction PIN to authorize payment." });
        }
        if (/high|critical|blocked/.test(fraudRiskLevel) && !fraudAcknowledged) {
          return sendJson(res, 403, {
            success: false,
            code: "fraud_shield_acknowledgement_required",
            error: "Recipient Fraud Shield flagged this account as high risk. Explicitly acknowledge risk before proceeding.",
          });
        }

        const idempotencyKey =
          typeof body?.idempotencyKey === "string" && body.idempotencyKey.trim().length >= 8
            ? body.idempotencyKey.trim()
            : `plens_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;

        const apiKey = String(body?.proximApiKey || process.env.PROXIM_API_KEY || process.env.PROXIM_SANDBOX_API_KEY || "").trim();
        const apiBase = String(process.env.PROXIM_API_BASE || "https://proximfi.xyz/api/v1").trim().replace(/\/+$/, "");
        const feeNgn = Math.min(500, Math.max(50, Math.round(amountNgn * 0.005)));
        const nowIso = new Date().toISOString();

        // Real Live / Sandbox execution through Proxim Unified Smart Naira Payout when API key is present
        if (apiKey) {
          const isLive = apiKey.startsWith("prx_live_");
          try {
            const upstream = await fetch(`${apiBase}/payouts/naira`, {
              method: "POST",
              headers: {
                Authorization: `Bearer ${apiKey}`,
                "Content-Type": "application/json",
                "Idempotency-Key": idempotencyKey,
              },
              signal: AbortSignal.timeout(25000),
              body: JSON.stringify({
                amountNgn,
                bankCode,
                accountNumber,
                accountName,
                narration,
                pin,
              }),
            });
            const data = await upstream.json().catch(() => ({}));
            if (!upstream.ok || data?.success === false) {
              return sendJson(res, upstream.status || 400, {
                success: false,
                mode: isLive ? "proxim_live" : "proxim_sandbox",
                code: data?.code || "payout_failed",
                error: data?.error || data?.message || `Proxim payout returned HTTP ${upstream.status}`,
                upstream: data,
              });
            }
            return sendJson(res, 200, {
              success: true,
              mode: isLive ? "proxim_live" : "proxim_sandbox",
              receipt: {
                reference: data.reference || data.transferId || data.withdrawalId || idempotencyKey,
                idempotencyKey,
                status: data.status || (isLive ? "processing" : "completed"),
                modeLabel: isLive ? "LIVE NIBSS TRANSFER" : "PROXIM SANDBOX PAID",
                recipientName: accountName,
                bankName: bankName || bankCode,
                bankCode,
                accountNumber,
                amountNgn,
                feeNgn: Number.isFinite(Number(data.feeNgn)) ? Number(data.feeNgn) : feeNgn,
                totalDebitNgn: amountNgn + (Number.isFinite(Number(data.feeNgn)) ? Number(data.feeNgn) : feeNgn),
                rail: data.rail || data.route || "Proxim Smart Naira Payout",
                narration,
                timestamp: nowIso,
              },
              upstream: data,
            });
          } catch (err) {
            return sendJson(res, 502, { success: false, error: `Could not reach Proxim payout API: ${err.message}` });
          }
        }

        // Zero-config Judge / Demo Simulation (no live funds moved, mirrors exact POST /api/v1/payouts/naira contract)
        const simRef = `PRX-LENS-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
        return sendJson(res, 200, {
          success: true,
          mode: "demo_simulation",
          receipt: {
            reference: simRef,
            idempotencyKey,
            status: "simulated_completed",
            modeLabel: "DEMO SIMULATION · NO LIVE FUNDS MOVED",
            recipientName: accountName,
            bankName: bankName || bankCode,
            bankCode,
            accountNumber,
            amountNgn,
            feeNgn,
            totalDebitNgn: amountNgn + feeNgn,
            rail: "Dedicated Naira VA → NIBSS NIP (Smart Route)",
            narration,
            timestamp: nowIso,
          },
          apiPreview: {
            endpoint: `${apiBase}/payouts/naira`,
            headers: { "Idempotency-Key": idempotencyKey },
            body: { amountNgn, bankCode, accountNumber, accountName, narration, pin: "****" },
          },
        });
      }

      if (req.method === "GET" && pathname === "/api/banks") {
        return sendJson(res, 200, {
          banks: NIGERIAN_BANKS.map((b) => ({ name: b.name, code: b.code, nipCode: b.nipCode })),
        });
      }

      if (req.method === "GET" && pathname === "/api/fixtures") {
        const manifestPath = path.join(FIXTURES_DIR, "manifest.json");
        if (!fs.existsSync(manifestPath)) {
          return sendJson(res, 200, { fixtures: [], hint: "Run `npm run generate-fixtures` to create bundled Track 01 test fixtures." });
        }
        const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
        return sendJson(res, 200, { fixtures: manifest });
      }

      if (req.method === "GET" && pathname.startsWith("/fixtures/")) {
        const file = path.basename(pathname);
        const full = path.join(FIXTURES_DIR, file);
        if (!fs.existsSync(full)) {
          res.writeHead(404);
          return res.end("Fixture not found");
        }
        const ext = path.extname(full).toLowerCase();
        const ct = ext === ".png" ? "image/png" : ext === ".svg" ? "image/svg+xml" : "image/jpeg";
        res.writeHead(200, { "Content-Type": ct });
        return fs.createReadStream(full).pipe(res);
      }

      if (req.method === "POST" && pathname === "/api/analyze") {
        const body = await readJsonBody(req);
        const mode = ["store_sign", "invoice", "kyc_precheck"].includes(body?.mode) ? body.mode : "store_sign";
        let imageBuffer = null;
        let mimeType = body?.mimeType || "image/jpeg";

        if (body?.fixtureFile) {
          const safe = path.basename(String(body.fixtureFile));
          const full = path.join(FIXTURES_DIR, safe);
          if (!fs.existsSync(full)) return sendJson(res, 404, { error: "Fixture not found" });
          imageBuffer = fs.readFileSync(full);
          mimeType = safe.endsWith(".png") ? "image/png" : "image/jpeg";
        } else if (body?.imageBase64) {
          mimeType = detectMime(body.imageBase64, mimeType);
          imageBuffer = Buffer.from(stripDataUrl(body.imageBase64), "base64");
        } else {
          return sendJson(res, 400, { error: "Provide imageBase64 or fixtureFile" });
        }

        const modelOut = await runVisionPsy({ mode, imageBuffer, mimeType });
        const decision = await evaluateStopBeforePay({
          mode,
          extracted: modelOut.parsed,
          options: {
            requireExpiryDate: Boolean(body?.requireExpiryDate),
            proximApiKey: typeof body?.proximApiKey === "string" && body.proximApiKey.trim() ? body.proximApiKey.trim() : undefined,
          },
        });

        return sendJson(res, 200, {
          success: true,
          mode,
          vision: {
            runtime: modelOut.runtime,
            model: path.basename(String(modelOut.model || "VisionPsy2-850M")),
            latencyMs: modelOut.latencyMs,
          },
          rawExtraction: modelOut.parsed,
          decision,
        });
      }

      // Static frontend
      const safeFile = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
      const target = path.join(PUBLIC_DIR, safeFile);
      if (target.startsWith(PUBLIC_DIR) && fs.existsSync(target) && fs.statSync(target).isFile()) {
        const ext = path.extname(target).toLowerCase();
        const ct = ext === ".html" ? "text/html; charset=utf-8" : ext === ".js" ? "application/javascript" : ext === ".css" ? "text/css" : "application/octet-stream";
        res.writeHead(200, { "Content-Type": ct });
        return fs.createReadStream(target).pipe(res);
      }

      res.writeHead(404);
      res.end("Not found");
    } catch (err) {
      return sendJson(res, 500, { success: false, error: err.message });
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const srv = createServer();
  srv.listen(PORT, () => {
    console.log(`\n🟢 Proxim Lens (QVAC VisionPsy2) Playground running at http://127.0.0.1:${PORT}`);
    console.log(`   VisionPsy2 runtime: ${process.env.VISIONPSY_RUNTIME || "http"} -> ${process.env.VISIONPSY_BASE_URL || "http://127.0.0.1:8080/v1"}`);
  });
}
