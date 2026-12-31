import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { checkVisionPsyHealth } from "./visionpsy_client.js";
import { runAgentPipeline } from "./agent_pipeline.js";
import { handleChatTurn } from "./chat_agent.js";
import {
  getOrCreateSession,
  resetSession,
  fetchProximLiveContext,
  getProximAppApiBase,
  getProximServerKey,
  prepareLiveNairaPayout,
  confirmLiveProximAction,
  executeServerKeyPayout,
} from "./proxim_data.js";
import {
  transcribeWithTranscribePsy,
  checkTranscribePsyHealth,
  parseVoicePaymentIntent,
} from "./transcribepsy_client.js";
import { verifyWithProximSandbox, predictLikelyBanksByNuban, NIGERIAN_BANKS } from "./stop_before_pay.js";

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
const CHAT_JOBS = new Map(); // jobId -> { status, stage, startedAt, result, error }

function pruneOldChatJobs() {
  const cutoff = Date.now() - 15 * 60 * 1000;
  for (const [id, job] of CHAT_JOBS.entries()) {
    if (job.startedAt < cutoff) CHAT_JOBS.delete(id);
  }
}

async function waitForVisionReady(maxWaitMs = 30_000, onTick = null) {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    const h = await checkVisionPsyHealth().catch(() => ({ healthy: false }));
    if (h?.healthy) return true;
    if (onTick) onTick(Math.round((Date.now() - start) / 1000));
    await new Promise((r) => setTimeout(r, 1500));
  }
  return false;
}

function sendJson(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

function readJsonBody(req, maxBytes = 18 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("Payload too large (max 18 MB)"));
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
  const m = String(base64OrUrl || "").match(/^data:([a-z]+\/[a-z0-9.+-]+);base64,/i);
  return m ? m[1].toLowerCase() : fallback;
}

function stripDataUrl(raw) {
  return String(raw || "").replace(/^data:[a-z]+\/[a-z0-9.+-]+;base64,/i, "").trim();
}

export function createServer() {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = url.pathname;

    try {
      // Fast liveness probe for container orchestrators (Cloudflare Containers / Docker)
      if (req.method === "GET" && pathname === "/health") {
        return sendJson(res, 200, { ok: true, service: "proxim-lens-visionpsy" });
      }

      if (req.method === "GET" && pathname === "/api/health") {
        const [vision, transcribePsy] = await Promise.all([
          checkVisionPsyHealth(),
          checkTranscribePsyHealth(),
        ]);
        if (vision?.model) vision.model = path.basename(vision.model);
        const keySet = String(process.env.PROXIM_API_KEY || process.env.PROXIM_SANDBOX_API_KEY || "").trim();
        const disabled = String(process.env.PROXIM_DISABLE_LIVE_NIBSS || "").trim().toLowerCase() === "true";
        return sendJson(res, 200, {
          ok: true,
          service: "proxim-lens-visionpsy",
          liveMode: true,
          hostedContainer: String(process.env.PROXIM_LENS_CLOUDFLARE_CONTAINER || "").toLowerCase() === "true",
          proximAppApiBase: getProximAppApiBase(),
          vision,
          transcribePsy,
          sandboxConnected: Boolean(keySet) || !disabled,
          nibssMode: keySet.startsWith("prx_live_") ? "live_nibss" : keySet ? "sandbox" : disabled ? "local_only" : "public_live_nibss",
        });
      }

      if (req.method === "GET" && pathname === "/api/wallet") {
        const sessionId = url.searchParams.get("sessionId") || "default";
        const session = getOrCreateSession(sessionId);
        const context = await fetchProximLiveContext(session, { includeTransactions: true });
        return sendJson(res, 200, { success: true, ...context });
      }

      if (req.method === "POST" && pathname === "/api/chat/reset") {
        const body = await readJsonBody(req);
        const session = resetSession(body?.sessionId || "default");
        const context = await fetchProximLiveContext(session);
        return sendJson(res, 200, { success: true, context });
      }

      if (req.method === "GET" && pathname.startsWith("/api/chat/job/")) {
        const jobId = decodeURIComponent(pathname.slice("/api/chat/job/".length)).trim();
        const job = CHAT_JOBS.get(jobId);
        if (!job) return sendJson(res, 404, { success: false, error: "Chat job not found or expired." });
        const elapsedMs = Date.now() - job.startedAt;
        if (job.status === "done") {
          return sendJson(res, 200, { success: true, jobId, status: "done", stage: job.stage, elapsedMs, result: job.result });
        }
        if (job.status === "error") {
          return sendJson(res, 200, { success: false, jobId, status: "error", stage: job.stage, elapsedMs, error: job.error });
        }
        return sendJson(res, 200, { success: true, jobId, status: "running", stage: job.stage, elapsedMs });
      }

      if (req.method === "POST" && pathname === "/api/chat") {
        const body = await readJsonBody(req);
        const images = [];

        const pushFixture = (fname) => {
          const safe = path.basename(String(fname));
          const full = path.join(FIXTURES_DIR, safe);
          if (!fs.existsSync(full)) return false;
          images.push({
            buffer: fs.readFileSync(full),
            mimeType: safe.endsWith(".png") ? "image/png" : "image/jpeg",
          });
          return true;
        };

        if (Array.isArray(body?.fixtureFiles) && body.fixtureFiles.length > 0) {
          for (const f of body.fixtureFiles.slice(0, 4)) {
            if (!pushFixture(f)) return sendJson(res, 404, { success: false, error: `Fixture not found: ${f}` });
          }
        } else if (body?.fixtureFile) {
          if (!pushFixture(body.fixtureFile)) return sendJson(res, 404, { success: false, error: "Fixture not found" });
          if (body?.secondaryFixtureFile && !pushFixture(body.secondaryFixtureFile)) {
            return sendJson(res, 404, { success: false, error: "Secondary fixture not found" });
          }
        } else if (Array.isArray(body?.images) && body.images.length > 0) {
          for (const item of body.images.slice(0, 4)) {
            const raw = typeof item === "string" ? item : item?.base64 || item?.imageBase64;
            if (!raw) continue;
            const mt = detectMime(raw, (typeof item === "object" && item?.mimeType) || "image/jpeg");
            images.push({ buffer: Buffer.from(stripDataUrl(raw), "base64"), mimeType: mt });
          }
        } else if (body?.imageBase64) {
          const mt1 = detectMime(body.imageBase64, body?.mimeType || "image/jpeg");
          images.push({ buffer: Buffer.from(stripDataUrl(body.imageBase64), "base64"), mimeType: mt1 });
          if (body?.secondaryImageBase64) {
            const mt2 = detectMime(body.secondaryImageBase64, body?.secondaryMimeType || "image/jpeg");
            images.push({ buffer: Buffer.from(stripDataUrl(body.secondaryImageBase64), "base64"), mimeType: mt2 });
          }
        }

        const turnArgs = {
          sessionId: body?.sessionId || "default",
          message: body?.message || "",
          images,
          multiPass: body?.multiPass !== false,
          hintMode: body?.hintMode || null,
        };

        const wantAsync = Boolean(body?.async) || url.searchParams.get("async") === "1";
        if (wantAsync) {
          pruneOldChatJobs();
          const jobId = `job_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
          const job = {
            status: "running",
            stage: images.length > 0
              ? "Running local pixel forensics + QVAC VisionPsy2-850M (0 cloud bytes)..."
              : "Verifying via live Proxim...",
            startedAt: Date.now(),
            result: null,
            error: null,
          };
          CHAT_JOBS.set(jobId, job);

          (async () => {
            try {
              if (images.length > 0 && String(process.env.PROXIM_LENS_CLOUDFLARE_CONTAINER || "").toLowerCase() === "true") {
                const healthyNow = (await checkVisionPsyHealth().catch(() => ({ healthy: false })))?.healthy;
                if (!healthyNow) {
                  job.stage = "Warming up QVAC VisionPsy2-850M container...";
                  await waitForVisionReady(45_000, (sec) => {
                    job.stage = `Warming up QVAC VisionPsy2-850M container (${sec}s)...`;
                  });
                }
                job.stage = "Running pixel forensics + QVAC VisionPsy2-850M + live Proxim verification...";
              }
              const turn = await handleChatTurn(turnArgs);
              job.result = { success: true, ...turn };
              job.stage = "Complete";
              job.status = "done";
            } catch (err) {
              job.error = err?.message || String(err);
              job.stage = "Failed";
              job.status = "error";
            }
          })();

          return sendJson(res, 202, { success: true, async: true, jobId, status: "running", stage: job.stage });
        }

        const turn = await handleChatTurn(turnArgs);
        return sendJson(res, 200, { success: true, ...turn });
      }

      if (req.method === "POST" && pathname === "/api/transcribe") {
        const body = await readJsonBody(req);
        if (body?.transcript && String(body.transcript).trim()) {
          const transcript = String(body.transcript).trim();
          return sendJson(res, 200, {
            success: true,
            runtime: "client_speech_local",
            transcript,
            intent: parseVoicePaymentIntent(transcript),
            audioBytesSentToCloud: 0,
          });
        }
        if (!body?.audioBase64) {
          return sendJson(res, 400, { success: false, error: "Provide audioBase64 or transcript" });
        }
        const mimeType = detectMime(body.audioBase64, body.mimeType || "audio/webm");
        const audioBuffer = Buffer.from(stripDataUrl(body.audioBase64), "base64");
        const tx = await transcribeWithTranscribePsy({
          audioBuffer,
          mimeType,
          filename: body.filename || "voice.webm",
        });
        if (!tx.ok) {
          return sendJson(res, 503, { success: false, ...tx });
        }
        return sendJson(res, 200, {
          success: true,
          ...tx,
          intent: parseVoicePaymentIntent(tx.transcript),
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

        // 1. Live signed-in Proxim consumer session (Email OTP + PIN) -> POST /actions/payout.ngn/intent + /confirm
        const sessionId = body?.sessionId ? String(body.sessionId) : null;
        const session = sessionId ? getOrCreateSession(sessionId) : null;
        if (session?.auth?.accessToken) {
          try {
            const intent = await prepareLiveNairaPayout(session, {
              amountNgn,
              bankCode,
              bankName,
              accountNumber,
              accountName,
              narration,
            });
            if (intent?.approvalMode === "passkey") {
              return sendJson(res, 403, {
                success: false,
                code: "passkey_required",
                error: "Your Proxim account has a hardware Passkey registered. Confirm this live payout inside the Proxim App.",
                intent: {
                  challengeId: intent.challengeId,
                  summary: intent.summary,
                  fraudCheck: intent.fraudCheck || null,
                },
              });
            }
            const confirmed = await confirmLiveProximAction(session, {
              challengeId: intent.challengeId,
              pin,
            });
            const feeNgn = Number(confirmed.feeNgn ?? 0);
            return sendJson(res, 200, {
              success: true,
              mode: "proxim_live",
              receipt: {
                reference: confirmed.orderId || confirmed.transferId || confirmed.withdrawalId || confirmed.txHash || intent.challengeId,
                idempotencyKey,
                status: confirmed.status || "submitted",
                modeLabel: confirmed.status === "consolidating_to_naira"
                  ? "LIVE PROXIM SMART SPLIT · TOPPING UP & SENDING"
                  : "LIVE PROXIM TRANSFER",
                recipientName: confirmed.recipientName || accountName,
                bankName: confirmed.bankName || bankName || bankCode,
                bankCode,
                accountNumber: confirmed.accountNumber || accountNumber,
                amountNgn: Number(confirmed.amountNgn || amountNgn),
                feeNgn,
                totalDebitNgn: Number(confirmed.totalDeductedNgn || (Number(confirmed.amountNgn || amountNgn) + feeNgn)),
                rail: confirmed.fundingMode || confirmed.rail || "Proxim Smart Router",
                narration: confirmed.narration || narration,
                timestamp: new Date().toISOString(),
              },
              upstream: confirmed,
            });
          } catch (err) {
            return sendJson(res, err.status || 400, {
              success: false,
              mode: "proxim_live",
              code: err.code || "payout_failed",
              error: err.message,
            });
          }
        }

        // 2. Direct live/sandbox Proxim API key execution (zero dummy simulation!)
        const apiKey = String(body?.proximApiKey || getProximServerKey() || "").trim();
        if (apiKey) {
          try {
            const out = await executeServerKeyPayout({
              accountNumber,
              bankCode,
              bankName,
              accountName,
              amountNgn,
              narration,
              pin,
              idempotencyKey,
              apiKeyOverride: apiKey,
            });
            return sendJson(res, 200, { success: true, ...out });
          } catch (err) {
            return sendJson(res, err.status || 502, {
              success: false,
              code: err.code || "payout_failed",
              error: err.message,
            });
          }
        }

        // 3. ZERO dummy/simulated receipts — require real Proxim authentication
        return sendJson(res, 401, {
          success: false,
          code: "auth_required",
          error: "Sign in to your Proxim account (or configure PROXIM_API_KEY) to send live payouts. Dummy/simulated payouts are disabled.",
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
        const allowedModes = ["store_sign", "invoice", "kyc_precheck", "kyc_front_back", "receipt_audit"];
        const mode = allowedModes.includes(body?.mode) ? body.mode : "store_sign";
        const images = [];

        const pushFixture = (fname) => {
          const safe = path.basename(String(fname));
          const full = path.join(FIXTURES_DIR, safe);
          if (!fs.existsSync(full)) return false;
          images.push({
            buffer: fs.readFileSync(full),
            mimeType: safe.endsWith(".png") ? "image/png" : "image/jpeg",
          });
          return true;
        };

        if (Array.isArray(body?.fixtureFiles) && body.fixtureFiles.length > 0) {
          for (const f of body.fixtureFiles.slice(0, 4)) {
            if (!pushFixture(f)) return sendJson(res, 404, { error: `Fixture not found: ${f}` });
          }
        } else if (body?.fixtureFile) {
          if (!pushFixture(body.fixtureFile)) return sendJson(res, 404, { error: "Fixture not found" });
          if (body?.secondaryFixtureFile && !pushFixture(body.secondaryFixtureFile)) {
            return sendJson(res, 404, { error: "Secondary fixture not found" });
          }
        } else if (Array.isArray(body?.images) && body.images.length > 0) {
          for (const item of body.images.slice(0, 4)) {
            const raw = typeof item === "string" ? item : item?.base64 || item?.imageBase64;
            if (!raw) continue;
            const mt = detectMime(raw, (typeof item === "object" && item?.mimeType) || "image/jpeg");
            images.push({ buffer: Buffer.from(stripDataUrl(raw), "base64"), mimeType: mt });
          }
        } else if (body?.imageBase64) {
          const mt1 = detectMime(body.imageBase64, body?.mimeType || "image/jpeg");
          images.push({ buffer: Buffer.from(stripDataUrl(body.imageBase64), "base64"), mimeType: mt1 });
          if (body?.secondaryImageBase64) {
            const mt2 = detectMime(body.secondaryImageBase64, body?.secondaryMimeType || "image/jpeg");
            images.push({ buffer: Buffer.from(stripDataUrl(body.secondaryImageBase64), "base64"), mimeType: mt2 });
          }
        }

        if (images.length === 0) {
          return sendJson(res, 400, { error: "Provide imageBase64, images[], or fixtureFile" });
        }

        const result = await runAgentPipeline({
          mode,
          images,
          multiPass: body?.multiPass !== false,
          voiceTranscript: typeof body?.voiceTranscript === "string" ? body.voiceTranscript.trim() : null,
          options: {
            requireExpiryDate: Boolean(body?.requireExpiryDate),
            proximApiKey: typeof body?.proximApiKey === "string" && body.proximApiKey.trim() ? body.proximApiKey.trim() : undefined,
          },
        });

        return sendJson(res, 200, {
          success: true,
          ...result,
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
  const HOST = process.env.HOST || "0.0.0.0";
  const srv = createServer();
  srv.listen(PORT, HOST, () => {
    console.log(`\n🟢 Proxim Lens (QVAC VisionPsy2) running at http://${HOST === "0.0.0.0" ? "127.0.0.1" : HOST}:${PORT}`);
    console.log(`   VisionPsy2 runtime: ${process.env.VISIONPSY_RUNTIME || "http"} -> ${process.env.VISIONPSY_BASE_URL || "http://127.0.0.1:8080/v1"}`);
  });
}
