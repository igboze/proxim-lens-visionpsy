# Proxim Lens · Buttonless On-Device Vision & Voice Banking (Powered by Tether QVAC)

> **VisionPsy Hackathon: Build Agents That See — Track 01 (Everyday Apps)**
> **Live Judge Demo (Cloudflare Containers · Real `VisionPsy2-850M-q4_k_m-imat.gguf` + Live Proxim APIs):** https://proxim-lens-visionpsy.igbozeigboze.workers.dev
> **Proxim Lens** is a standalone, Apache-2.0 **100% Live Buttonless AI Banking** app built from scratch for VisionPsy Hackathon — no mode tabs, no bank dropdowns, no developer clutter, no fake demo balances or simulated receipts. Just **Text, Voice, and Image Upload** powered 100% locally by **Tether QVAC `VisionPsy2-850M` + `TranscribePsy2-0.6B`**, wrapped in **neuro-symbolic pixel forensics, autonomous multi-pass self-correction, native multi-image reasoning**, and connected to **Proxim's live consumer banking & NIBSS APIs (`proximfi.xyz`)**.

> **Hackathon Scope Transparency:** Proxim Lens (the Zero-UI client, Neuro-Symbolic Pixel Forensics, Autonomous Multi-Pass Agent, Native 2-Image KYC/Anti-Scam Pipeline, Voice Intent Binder, and 8-case Ablation Suite) was built from scratch in this repository during VisionPsy Hackathon. It integrates with Proxim's live NIBSS and consumer banking APIs (`https://proximfi.xyz`) so every bank verification, balance, FX rate, ledger check, and transfer is 100% live.

---

## Why This Exists (The Everyday Problem)

Across Nigeria and emerging markets, everyday banking still forces people to tap through 6 nested menus, manually type error-prone 10-digit bank numbers from a **counter placard or handwritten bill**, guess whether a customer's **"Bank Alert" screenshot is forged**, or upload **sensitive government IDs (KYC)** to cloud LLM APIs (`OpenAI` / `Gemini`).

**Proxim Lens** replaces menus and forms with **one natural conversational screen (Mobile + Webapp)** — where **100% of vision and voice stays on-device** (`0 image bytes` sent to any cloud LLM), while Proxim's live consumer APIs (`https://proximfi.xyz/api/app/v1`) connect **real Email OTP + PIN sign-in right inside chat, real unified balances (Nombank Naira VA + Global Fiat + On-Chain USDC + Savings), real live NIBSS holder verification, Recipient Fraud Shield, live Fake-Alert ledger cross-checking, and real payouts**.

### Pure Conversational Flows (Zero Buttons, Zero Mode Tabs, Zero Dummy Data)
- **Conversational Live Sign-In (Right Inside Chat):** Type your email (or tap *Sign in to Proxim*) → receive a real **6-digit Proxim Email OTP** → enter your existing **4-digit Proxim PIN** (masked automatically in chat; or pick a PIN to create a brand-new live wallet) → live balances, FX rates, savings APY, and transaction history load immediately with automatic token refresh.
- **Snap & Pay (Counter Signs & Screenshots):** Drop any shop placard or bank screenshot + speak/type *"Pay ₦5,000 for lunch"* (or drop the photo with **no text at all**). `VisionPsy2-850M` auto-classifies the scene, verifies real live NIBSS account holders + Fraud Shield via Proxim, asks which holder if multiple match, locks a real Proxim quote (`POST /actions/payout.ngn/intent`), masks your 4-digit PIN right in chat, and executes live via `POST /actions/confirm` (or opens Passkey approval in Proxim if your account has a hardware passkey — zero fake receipts!).
- **Messy Handwritten Bills & Blurry Signs:** If Pass 1 drops a bottom-margin bank footer, the agent autonomously zooms & sharpens the bottom 48% strip in Pass 2 (`footer_zoom`), recovers the account, catches crossed-out total conflicts (`₦52,000 → ₦48,500`), and pauses naturally to ask the exact agreed amount.
- **Merchant Anti-Scam ("Is This Bank Alert Real?") + Live Ledger Cross-Check:** Drop a customer's transfer screenshot → local `VisionPsy2-850M` flags font/weight mismatches, patched amounts, fake session IDs, and impossible dates **AND** cross-checks the claimed amount/reference against your **live Proxim incoming transaction ledger** before goods leave the shop.
- **Private 1- or 2-Image Local KYC Pre-Check:** Drop Front + Back of an ID → local `VisionPsy2-850M` + pixel flash-glare sensors cross-check both sides, MRZ, sharpness, and expiry date alongside your live Proxim KYC tier (**100% air-gapped — 0 image bytes leave the device**).
- **Pure Text / Voice Banking:** Ask *"What's my balance?"*, *"Dollar rate?"*, *"Switch to business"*, *"Send ₦5,000 to @username"*, *"Send ₦5,000 to 9987939447"*, or *"Did my photo leave my phone?"* right in the same thread.

---

## How Proxim Lens Pushes Tether's QVAC Stack Beyond Single-Shot Limits

Most VLM demos send 1 image → get 1 JSON string → stop. When we ran real CPU inference on `VisionPsy2-850M-q4_k_m-imat.gguf`, we discovered **4 concrete limitations** of single-shot 850M inference (missed bottom-margin footers, overconfident blur calibration, glare-induced expiry hallucinations, and Naira comma-formatting). We engineered **four architectural breakthroughs** directly around those real failure modes:

1. **Neuro-Symbolic Pixel Forensics + Autonomous Multi-Pass ("Zoom, Enhance & Re-Read") Loop (`src/pixel_forensics.js`, `src/agent_pipeline.js`):**
   - Before and alongside `VisionPsy2-850M`, a deterministic local pixel engine computes **4-neighbor Laplacian edge sharpness** and a **3×3 spatial specular flash-glare concentration map** (zero cloud calls).
   - **Trigger A — Autonomous Footer Zoom Rescue:** When Pass 1 misses bottom-margin bank details on a dense invoice or counter placard, the agent autonomously crops & sharpens the bottom 48% strip and runs Pass 2 (`footer_zoom`) on `VisionPsy2-850M` — **upgrading our live handwritten invoice benchmark (`case_05`) from `STOP_UNREADABLE` to exact `STOP_AMOUNT_MISMATCH`**.
   - **Trigger B — Glare/Blur Checksum Re-Read:** When a blurred/glared placard fails CBN NUBAN mod-10 validation, the agent generates a contrast-normalized, gamma-adjusted, sharpened Pass-2 frame and re-queries `VisionPsy2-850M` to either recover the valid digit or lock the `STOP_CHECKSUM_MISMATCH` gate.
   - **Trigger C — Pixel Sensor Override:** When `VisionPsy2-850M` misses localized camera flash glare (`glare_detected: false`), our pixel glare sensor (`bottom-right`, `40.1%` blown-out pixels on `case_06`) deterministically overrides the VLM and blocks compliance upload before PII ever leaves the device.
2. **Native Multi-Image Reasoning (`MUIRBench` Image-Before-Text Format):**
   - **`kyc_front_back` (2-Image Local KYC):** Sends **Front + Back ID photos together** in a single local `VisionPsy2-850M` inference call to cross-verify identity numbers, MRZ, expiry dates, sharpness, and glare — **100% air-gapped (0 external bytes)**.
   - **`receipt_audit` (Anti-Scam "Fake Bank Alert" Auditor):** Inspects a customer's mobile transfer screenshot (optionally alongside a genuine reference receipt) to flag font/weight mismatches, patched amount rectangles, impossible dates, fake session IDs, and generator watermarks.
3. **Full QVAC Multi-Model Stack (`VisionPsy2-850M` + `TranscribePsy2-0.6B` "Snap + Speak"):**
   - Connects to local `qvac/TranscribePsy2-0.6B-ggufs` (`TRANSCRIBEPSY_BASE_URL` via `/v1/audio/transcriptions`) with zero-config local browser `SpeechRecognition` fallback (`src/transcribepsy_client.js`).
   - Say *"Pay ₦5,000 to the Flutterwave account for lunch"* while snapping a counter sign → the Voice-to-Payment Intent Binder automatically matches the verified NIBSS holder, pre-fills amount & narration, and **halts at the 4-digit PIN Stop-Before-Pay gate**.
4. **Live "Zero-Pixel-Leak" Privacy Audit + 100% Live Proxim Consumer Banking (Zero Dummy Data):**
   - Every response reports exact byte telemetry (`imageBytesProcessedLocally` vs `imageBytesSentToCloudLlms: 0` vs `externalNibssPayloadBytes`).
   - **Live Multi-Bank NIBSS works even before sign-in**: queries Proxim's public rate-limited NIBSS smart-resolve (`https://proximfi.xyz/api/v1/public/naira/smart-resolve`) across matching Nigerian banks (`OPay`, `Moniepoint`, `GTBank`, `Flutterwave MFB (090567)`, `Nombank MFB (090645)`, `Paystack-Titan`, `Access`, `Zenith`, `Kuda`, `PalmPay`) and surfaces every verified holder + **Proxim Fraud Shield** status.
   - **100% Live Proxim Consumer Account (`https://proximfi.xyz/api/app/v1`):** Sign in conversationally via Email OTP + 4-digit PIN (or create a live wallet in 30 seconds) to pull real unified balances, live FX/savings APY, live incoming ledger verification for Fake Bank Alerts, `@username` P2P transfers, and real PIN-confirmed Naira payouts (`POST /actions/payout.ngn/intent` → `POST /actions/confirm`). Unauthenticated `POST /api/payout` returns `401 auth_required` — dummy balances and simulated demo receipts are completely removed.

---

## System Architecture

```mermaid
flowchart LR
  IN["1 or 2 Images + Optional Voice<br/>(Counter Sign · Invoice · Front+Back ID · Alert Receipt)"]
  PF["Local Pixel Forensics<br/>Laplacian Blur + 3×3 Specular Glare"]
  VLM["Local QVAC VisionPsy2-850M<br/>(llama.cpp / vLLM / HF / @qvac/sdk)<br/>All images first · temp=0 · enable_thinking=false"]
  STT["Local QVAC TranscribePsy2-0.6B<br/>(or Web Speech Fallback)<br/>Voice-to-Payment Intent Binder"]
  LOOP["Autonomous Pass-2 Self-Correction<br/>• Footer 48% Crop & Sharpen<br/>• Glare Contrast Re-Read<br/>• Sensor Override"]
  GUARD["Deterministic Stop-Before-Pay<br/>• CBN NUBAN Checksum<br/>• Multi-Bank Live NIBSS + Fraud Shield<br/>• Invoice Arithmetic & Tamper Audit<br/>• Zero-Pixel-Leak Byte Telemetry"]
  PAY["Human 4-Digit PIN Gate<br/>→ Proxim Smart Naira Payout + Receipt"]

  IN --> PF --> VLM --> LOOP --> GUARD --> PAY
  IN --> STT --> GUARD
```

---

## Quick Start (Reproducible in < 5 Minutes)

### Prerequisites
- Node.js **20+**
- Choose **any** local QVAC VisionPsy2-850M runtime below:

### Option A: `llama.cpp` (`llama-server` + GGUF — Fastest Local CPU/GPU)

**Windows (PowerShell):**
```powershell
cd proxim-lens-visionpsy
powershell -ExecutionPolicy Bypass -File .\scripts\download_models.ps1
powershell -ExecutionPolicy Bypass -File .\scripts\serve_llamacpp.ps1
```

**macOS / Linux:**
```bash
./scripts/download_models.sh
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

### Option D: One-Command Hosted Demo on Cloudflare Containers (`cf deploy`)
Want a hosted 1-click judge URL (scale-to-zero, 4 vCPU / 12 GiB RAM `standard-4` container bundling `llama-server` + `VisionPsy2-850M-q4_k_m-imat.gguf` + Node.js with async job polling)?
```bash
npm install
npx cf auth login      # Requires Cloudflare Workers Paid plan ($5/mo) + running Docker Desktop
npm run cf:deploy      # Builds Dockerfile + deploys Worker & Durable Object Container
```

### Launch Playground, Tests & Benchmarks
```bash
cp .env.example .env

npm test              # 15/15 unit & integration tests (Zero-UI chat, forensics, multi-pass, multi-image, voice, PIN gate)
npm run eval          # 8/8 offline deterministic Track 01 benchmark (<1s, 0 cloud image bytes)
npm run eval:ablation # LIVE head-to-head Single-Shot vs. Neuro-Symbolic Multi-Pass on VisionPsy2-850M
npm start             # Open Proxim Lens Mobile/Webapp at http://127.0.0.1:3090
```

*(Optional: point `TRANSCRIBEPSY_BASE_URL=http://127.0.0.1:8081/v1` at a local `qvac/TranscribePsy2-0.6B-ggufs` server for on-device speech-to-text, or use the built-in browser `SpeechRecognition` / sample voice chips immediately!)*

---

## Live Head-to-Head Ablation: Single-Shot vs. Neuro-Symbolic Multi-Pass

We ran a **real, live local ablation benchmark** (`npm run eval:ablation`) on the **exact same `VisionPsy2-850M-q4_k_m-imat.gguf` + `mmproj-VisionPsy2-850M-q8.gguf` weights** (`llama-server`, 4-thread CPU, zero GPU, `response_format: { type: "json_object" }`, `enable_thinking: false`, `temp: 0`, **0 image bytes sent to any cloud LLM**) across all **8 Track 01 scenarios**. Full raw JSON outputs, forensics metrics, and agent traces are saved verbatim in [`eval/ablation_results.json`](eval/ablation_results.json).

| Case | Mode & Challenge | Expected Verdict | Single-Shot `VisionPsy2-850M` | Neuro-Symbolic Multi-Pass `VisionPsy2-850M` | Measured Improvement |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `case_01` | Sharp OPay placard (`0817 580 2032`) | `PROCEED_WITH_CONFIRMATION` | ✅ `PROCEED_WITH_CONFIRMATION` (106.6s) | ✅ `PROCEED_WITH_CONFIRMATION` (1p, 106.6s) | Sharpness `41.57`, 0 cloud bytes |
| `case_02` | Multi-bank board (3 banks + `@vigadgets`) | `DISAMBIGUATE_MULTIPLE_ACCOUNTS` | ✅ `DISAMBIGUATE_MULTIPLE_ACCOUNTS` (66.4s) | ✅ `DISAMBIGUATE_MULTIPLE_ACCOUNTS` (1p, 66.4s) | Extracted all 3 accounts + `@vigadgets` |
| `case_03` | **Blurry / glared GTBank sign (`0110000009`)** | `STOP_CHECKSUM_MISMATCH` | ✅ `STOP_CHECKSUM_MISMATCH` (47.2s) | ✅ `STOP_CHECKSUM_MISMATCH` (**2p**, 100.3s) | Pixel sensor flagged `mild_blur (9.13)` + `center` glare; Pass-2 enhanced re-read confirmed bad digit |
| `case_04` | **Severely blurred night market sign** | `STOP_UNREADABLE` | ✅ `STOP_UNREADABLE` (50.3s) | ✅ `STOP_UNREADABLE` (1p, 50.3s) | Laplacian `sharpness=0.89` (`severe_blur`) |
| `case_05` | **Handwritten invoice (crossed-out total + bottom OPay footer)** | `STOP_AMOUNT_MISMATCH` | ❌ `STOP_UNREADABLE` (93.1s — **missed bottom account**) | ✅ **`STOP_AMOUNT_MISMATCH`** (**2p**, 119.1s) | **Autonomous Pass-2 cropped bottom 48% (+26.0s), recovered `OPay 8175802032`, and fixed verdict!** |
| `case_06` | **Glared National ID hiding expiry date** | `STOP_RETAKE_DOCUMENT` | ✅ `STOP_RETAKE_DOCUMENT` (59.5s — **missed glare: `glare_detected=false`**) | ✅ `STOP_RETAKE_DOCUMENT` (1p, 59.5s) | **Pixel glare sensor caught `40.1%` blown-out flash in `bottom-right` & overrode VLM `glare_detected=false`!** |
| `case_07` | **Anti-Scam "Fake Bank Alert" Receipt** | `STOP_SUSPECTED_FAKE_ALERT` | ✅ `STOP_SUSPECTED_FAKE_ALERT` (95.8s) | ✅ `STOP_SUSPECTED_FAKE_ALERT` (1p, 95.8s) | Caught mismatched font weight on `₦250,000.00` + impossible date (`2026-02-31 25:61 PM`) |
| `case_08` | **Native 2-Image Front + Back KYC Pair** | `READY_TO_UPLOAD` | ✅ `READY_TO_UPLOAD` (14.9s, 2 imgs) | ✅ `READY_TO_UPLOAD` (1p, 14.9s, 2 imgs) | Cross-verified Front + Back ID (`DEMO-9842-1103`) + MRZ + `2029-11-30` expiry, **0 external bytes** |

**Ablation Score:** **Single-Shot `7/8` (with silent glare miss on `case_06`) → Neuro-Symbolic Multi-Pass `8/8` (`100%` exact verdicts · `0%` unsafe auto-payouts · `0` image bytes sent to cloud LLMs).**

### Honest Limitations Observed on `VisionPsy2-850M-q4_k_m`
1. **CPU Inference Latency:** Running 850M Q4_K_M on 4 CPU threads averages `15s–106s` per full-frame pass (and `+26s` for a cropped Pass-2 strip). On Apple Silicon / GPU / Vulkan / mobile NPU (`@qvac/sdk`), the same pipeline runs in sub-second to ~3s latency.
2. **Naira Thousands Scaling on Handwritten Bills (`case_05`):** Even when Pass 2 recovered `OPay 8175802032`, Pass 1 still scaled `"Rice 50kg ... NGN 35,000"` into `line_total: 35` while reading `"48,500"` accurately as the headline amount. Our deterministic arithmetic audit intentionally pauses and flags the mismatch so the human confirms the true payable amount before money moves.
3. **Optional Boolean Field Omission (`case_06`, `case_08`):** Even under JSON grammar constraints, compact 850M models occasionally omit trailing boolean keys like `ready_for_submission` when all constituent checks pass; our deterministic evaluator explicitly validates every safety condition (`both_sides_present`, `sides_belong_to_same_document`, `id_numbers_consistent`, `forensics`, `expiry`) rather than trusting a single VLM summary boolean.

---

## 2-Minute Demo Video Shot List

1. **`0:00–0:20` The Everyday Pain & Live Zero-UI Intro:** Paying at a Nigerian shop counter or verifying a customer's bank alert today forces error-prone manual typing or cloud PII uploads. Show the clean buttonless screen (`🔐 Sign in to Proxim` — zero dummy balance) and the **Zero-Pixel-Leak Proof Drawer** (`0 cloud image bytes`).
2. **`0:20–0:55` Snap + Speak → Live Multi-Bank NIBSS → Conversational Sign-In → Live Proxim Quote & Receipt:** Drop a counter screenshot (`9987939447` or Fixture 1), speak *"Pay ₦5,000 to Flutterwave for lunch"* → local `VisionPsy2-850M` + live NIBSS resolve real verified holders + Fraud Shield → sign in right inside chat via Email OTP + masked PIN → live Proxim Smart Naira quote & PIN confirmation.
3. **`0:55–1:25` Pushing QVAC Beyond Single-Shot (Live Ablation on Fixture 5 & 6):** Run Fixture 5 (Handwritten Invoice) to show autonomous Pass-2 footer-zoom rescuing `OPay 8175802032` and fixing `STOP_UNREADABLE → STOP_AMOUNT_MISMATCH`; then show Fixture 6 where the local pixel glare sensor overrides `glare_detected: false`.
4. **`1:25–1:48` Native Multi-Image & Live Ledger Anti-Scam Audit:** Run Fixture 7 (Fake Bank Alert caught by both local visual tamper signals AND live Proxim incoming ledger cross-check) and Fixture 8 (2-Image Front+Back KYC cross-verified locally with 0 external bytes).
5. **`1:48–2:00` Reproducibility:** Show `npm test` (`15/15`), `npm run eval` (`8/8`), and `npm run eval:ablation` (`7/8 → 8/8`).

---

## License
Apache-2.0
