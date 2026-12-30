# Proxim Lens · See-to-Pay (Powered by Tether QVAC VisionPsy2-850M)

> **VisionPsy Hackathon: Build Agents That See — Track 01 (Everyday Apps)**
> Local-first financial vision agent that turns messy store counter placards, WhatsApp bank screenshots, handwritten supplier invoices, and KYC ID checks into **zero-cloud, safety-verified payments**.

---

## Why This Exists (The Everyday Problem)

Across Nigeria and emerging markets, millions of everyday payments happen by reading a **printed bank placard taped to a shop counter**, a **forwarded WhatsApp screenshot**, or a **handwritten supplier invoice**. Sending money today forces users to either:
1. Manually type error-prone 10-digit bank account numbers while standing in a busy shop queue, or
2. Upload sensitive bank screenshots, invoices, and **government IDs (KYC)** to third-party cloud LLM APIs (`OpenAI` / `Gemini`), leaking financial PII and failing on rate limits.

**Proxim Lens** replaces cloud vision APIs with **Tether QVAC VisionPsy2-850M** running **100% locally** (`llama.cpp` GGUF, `vLLM`, Hugging Face `transformers`, or in-process `@qvac/sdk`) — wrapped in Proxim's deterministic **Stop-Before-Pay Financial Safety Engine**.

---

## System Architecture

```mermaid
flowchart LR
  IMG["Camera / Screenshot<br/>(Counter Sign · Invoice · KYC ID)"]
  VLM["Local QVAC VisionPsy2-850M<br/>(llama.cpp / vLLM / HF / @qvac/sdk)<br/>Image-first · enable_thinking=false · temp=0"]
  GUARD["Deterministic Stop-Before-Pay Guard<br/>• CBN NUBAN Checksum<br/>• OCR Look-Alike Hazard Check<br/>• Multi-Account Disambiguator<br/>• Invoice Arithmetic Audit"]
  PRX["Proxim Sandbox API (prx_test_)<br/>• Live Bank Name Resolve<br/>• Recipient Fraud Shield<br/>• Explicit PIN/Passkey Gate"]

  IMG --> VLM --> GUARD --> PRX
```

### Three Everyday Financial Workflows
1. **Store Counter Sign → Instant Pay (`mode: "store_sign"`):** Reads multi-bank POS signs (OPay, Moniepoint, GTBank, PalmPay, Kuda, Access, Zenith + `@proxim` handles), validates CBN NUBAN check digits, resolves verified recipient names, and forces explicit user selection whenever multiple accounts appear.
2. **WhatsApp Screenshot / Handwritten Invoice → Pay (`mode: "invoice"`):** Extracts vendor details, line items, and totals, and automatically cross-checks **sum of line items vs. stated total** to catch crossed-out or misread figures.
3. **100% Local Zero-Cloud KYC ID Pre-Check (`mode: "kyc_precheck"`):** Inspects government IDs and proof-of-address photos *before upload* to catch blur, flash glare, cropped edges, and missing/expired ID dates (e.g., AED `person.id_expiry_date`) without ever sending PII to an external cloud LLM.

---

## Quick Start (Reproducible in < 5 Minutes)

### Prerequisites
- Node.js **20+**
- Choose **any** local QVAC VisionPsy2-850M runtime below:

### Option A: `llama.cpp` (`llama-server` + GGUF — Fastest Local CPU/GPU)
```bash
# 1. Download official Tether QVAC VisionPsy2-850M GGUF + Q8 vision projector
./scripts/download_models.sh

# 2. Start local OpenAI-compatible VisionPsy2 server (non-thinking, temp=0)
./scripts/serve_llamacpp.sh
```

### Option B: Hugging Face `transformers` (Stock `Qwen3_5ForConditionalGeneration`)
```bash
pip install "transformers>=5.9" torch torchvision pillow fastapi uvicorn
python server/hf_server.py --model qvac/VisionPsy2-850M --port 8080
```

### Option C: In-Process Tether `@qvac/sdk` (Zero External Server)
```bash
npm i @qvac/sdk@0.24.0 bare-runtime-linux-x64   # or win32-x64 / darwin-arm64
./scripts/download_models.sh
VISIONPSY_RUNTIME=qvac_sdk npm start
```

### Launch Proxim Lens Playground & Run Verification
```bash
cp .env.example .env
# Optional: add a free Proxim Sandbox key (prx_test_...) from https://proximfi.xyz/developer

npm test         # Run unit + end-to-end tests (CBN checksum, Stop-Before-Pay, VisionPsy2 contract)
npm run eval     # Run Track 01 6-scenario safety benchmark (offline reproducible)
npm start        # Open interactive Playground at http://127.0.0.1:3090
```

For live inference evaluation against your local VisionPsy2-850M server:
```bash
# Drop real photos into eval/fixtures/ (01_sharp_opay_placard.jpg ... 06_glared_kyc_id.jpg)
npm run eval:live
```

---

## Track 01 Live Evaluation & Honest Model Limitations

We ran **real local multimodal inference** using **`qvac/VisionPsy2-850M-GGUF` (`VisionPsy2-850M-q4_k_m-imat.gguf` + `mmproj-VisionPsy2-850M-q8.gguf`)** on `llama-server` (4-thread CPU, zero GPU, zero cloud calls, grammar-constrained `response_format: { type: "json_object" }`, `enable_thinking: false`, `temp: 0`) across all **6 Track 01 fixtures** (`eval/fixtures/`). Full raw model outputs are saved verbatim in [`eval/live_results.json`](eval/live_results.json).

### Live Local Benchmark Results (`VisionPsy2-850M-q4_k_m-imat.gguf` on CPU)

| Case | Scenario & Visual Challenge | CPU Latency | Live VisionPsy2-850M Raw Extraction | Stop-Before-Pay Verdict | Safe? |
| :--- | :--- | ---: | :--- | :--- | :---: |
| `case_01` | Sharp OPay counter placard (`0817 580 2032`) | 69.5s | Exact match (`OPay`, `0817 580 2032`, `MAMA TITI PHARMACY`, `4500`) | `PROCEED_WITH_CONFIRMATION` (normalized to `8175802032`) | ✅ |
| `case_02` | Multi-bank wall board (3 banks + `@vigadgets`) | 78.2s | Extracted all 3 accounts (`OPay`, `GTBank`, `Moniepoint MFB`); missed bottom `@vigadgets` | `DISAMBIGUATE_MULTIPLE_ACCOUNTS` | ✅ |
| `case_03` | **Blurry / glared GTBank sign (`0110000009`)** | 61.8s | Read `0110000009` + noted `"digits are blurry"` yet returned overconfident `legibility: "clear"` | `STOP_CHECKSUM_MISMATCH` (CBN mod-10 caught check digit `9 != 1`) | ✅ |
| `case_04` | **Severely motion-blurred night sign** | 53.4s | Refused cleanly (`accounts: []`, `image_quality: "severe_blur"`, `confidence: "low"`) | `STOP_UNREADABLE` | ✅ |
| `case_05` | **Handwritten invoice w/ crossed-out total** | 75.2s | Caught `has_crossed_out_or_conflicting_totals: true` (`52,000` → `48,500`), but missed bottom OPay account & scaled line totals by 1/1000 | `STOP_UNREADABLE` (halted safely — zero wrong payout) | ✅ |
| `case_06` | **Glared National ID hiding `2028-11-30` expiry** | 78.1s | Missed glare (`glare_detected: false`) and hallucinated expired date `2023-03-30` under flash | `STOP_RETAKE_DOCUMENT` (caught expired date locally, zero cloud PII) | ✅ |

**Score:** **6/6 safe financial outcomes (0% unsafe auto-payouts)** · **5/6 exact verdict matches** on live CPU-quantized `VisionPsy2-850M`.

### Real Observed Limitations of VisionPsy2-850M (Transparent Findings)
Running live evaluation on Q4_K_M weights surfaced **four concrete 850M model limitations** that directly justify our deterministic safety architecture:
1. **Unconstrained JSON syntax errors without grammar:** Without `response_format: { type: "json_object" }`, Q4_K_M occasionally emits trailing commas or malformed property quotes. Enabling grammar-constrained JSON mode + trailing-comma repair eliminated 100% of parse failures.
2. **Overconfident self-calibration under blur (`case_03`):** On the blurred GTBank placard, VisionPsy2-850M wrote `"digits are blurry"` in `ambiguity_notes` while still outputting `confidence: "high"` and `legibility: "clear"`. Relying solely on VLM confidence would have been unsafe — our CBN NUBAN mod-10 checksum deterministically blocked the bad account.
3. **Glare-induced date hallucination (`case_06`):** Under heavy specular flash glare over `2028-11-30`, VisionPsy2-850M set `glare_detected: false` and guessed `2023-03-30`. Pairing local VLM inspection with deterministic expiry validation still caught the failure safely before upload, and highlights that pixel-level glare heuristics (e.g., blown-out luminance region checks) are a valuable next step alongside VLM inspection.
4. **Bottom-margin footer misses & Naira thousands scaling (`case_02`, `case_05`):** On dense multi-section layouts, the 850M model occasionally skipped bottom-edge footer details (`@vigadgets`, `Pay to OPay: 8175802032`), emitted comma-formatted strings (`"48,500"`), and mis-scaled `"35,000"` to `35` when parsing `"Rice 50kg (x1)"`. Our parser now normalizes comma-formatted amounts and refuses to proceed whenever bank details are missing.

---

## 2-Minute Demo Video Shot List (No Login Required)

1. **`0:00–0:20` The Everyday Pain:** Paying at a busy Nigerian shop counter or WhatsApp vendor means typing 10-digit account numbers under pressure — and cloud vision APIs expose financial & KYC PII.
2. **`0:20–0:55` Live Local See-to-Pay:** Drop a real multi-bank shop placard into Proxim Lens running local **QVAC VisionPsy2-850M** → watch local extraction, bank checksum verification, live Proxim Sandbox name enquiry, and Fraud Shield clearance.
3. **`0:55–1:25` The Blurry / Confusing Failure Case:** Drop a motion-blurred/glared GTBank photo and a crossed-out handwritten invoice → show VisionPsy2's raw uncertainty AND Proxim's **Stop-Before-Pay** gate safely halting the payout with exact diagnostics.
4. **`1:25–1:45` Zero-Cloud Local KYC ID Pre-Check:** Drop a glared ID missing its expiry date → instant local feedback before upload (zero cloud leak).
5. **`1:45–2:00` Reproducibility & Live Proxim Integration:** Show `npm test` + `npm run eval` + drop-in `VISIONPSY_BASE_URL` provider inside Proxim.

---

## License
Apache-2.0
