import http from "node:http";
import fs from "node:fs";
import path from "node:path";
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
