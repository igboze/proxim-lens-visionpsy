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

## Track 01 Evaluation & Honest Model Limitations

Per Track 01 requirements, Proxim Lens is evaluated across **6 real-world scenarios** including intentionally blurry, fluorescent-glared, multi-account, and conflicting-handwriting edge cases:

| Case | Scenario & Visual Challenge | Raw 850M Risk | Stop-Before-Pay Verdict |
| :--- | :--- | :--- | :--- |
| `case_01` | Sharp OPay counter placard (`08175802032`) | Leading `0` phone format | `PROCEED_WITH_CONFIRMATION` (auto-normalized to 10 digits) |
| `case_02` | Crowded wall board with 3 banks + `@handle` | Picking wrong account blindly | `DISAMBIGUATE_MULTIPLE_ACCOUNTS` |
| `case_03` | **Blurry / glared GTBank sign (1-digit OCR swap)** | Sending money to wrong recipient | `STOP_CHECKSUM_MISMATCH` (CBN mod-10 check catches error!) |
| `case_04` | **Severely motion-blurred night market photo** | Hallucinated account digits | `STOP_UNREADABLE` (safe refusal + retake prompt) |
| `case_05` | **Handwritten invoice with crossed-out total** | Paying wrong scratched-out amount | `STOP_AMOUNT_MISMATCH` (line-item sum != stated total) |
| `case_06` | **Glared National ID hiding expiry date** | Compliance rejection hours later | `STOP_RETAKE_DOCUMENT` (100% local, zero cloud PII) |

### Where VisionPsy2-850M Still Makes Mistakes (Transparent Limitations)
- **Extreme motion blur & specular flash glare on small digits:** At 850M parameters, VisionPsy2 can still transpose visually similar digits (`8`↔`B`, `0`↔`O`, `1`↔`7`) on laminated plastic POS signs under harsh overhead lighting.
- **Dense cursive handwriting with corrections:** Slashed-out Naira totals (`₦52,000` → `₦48,500`) can confuse pure VLM totals.
- **Why pairing VisionPsy2-850M with deterministic finance checks works:** VisionPsy2 provides fast, zero-cloud visual perception, while CBN NUBAN check digits, arithmetic auditing, Proxim live bank name enquiry, and Recipient Fraud Shield ensure **zero silent wrong-account payouts**.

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
