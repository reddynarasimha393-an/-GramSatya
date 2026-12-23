# GramSatya — Tamper-Proof Citizen Village Ledger

**Live Web App:** https://gramsatya.onrender.com *(installable as a mobile/desktop app via **Install App** / **Add to Home Screen**)*

An independent, offline-first Progressive Web App (PWA) for reporting village problems to state governments where **no official or admin can silently edit, delete, or fake-close complaints**.

Zero external npm dependencies are required — built with Node.js standard library + browser Web Crypto API + Service Worker + IndexedDB.

## Run Locally

```bash
cd "C:\Users\NARASIMHA REDDY\.gemini\antigravity\scratch\gramsatya"
node server.js
```

Then open **http://127.0.0.1:3456** in your browser (or install it as an app via your browser's "Add to Home Screen / Install App" option).

## What's Included

1. **Tamper-Proof Append-Only Ledger (`server.js` + `data/ledger.jsonl`)**
   - Every complaint, upvote, official update, verification, dispute, and escalation appends a SHA-256 hash-chained block.
   - `PUT` / `PATCH` / `DELETE` routes on `/api/issues` are strictly blocked (`405 Method Not Allowed`).
   - Uploaded evidence photos are stored by SHA-256 content hash under `data/uploads/`.
   - **Independent Browser Verification**: The **Audit & Verify** tab recomputes every block hash directly in the browser via Web Crypto API — without trusting the server.
   - Includes a live **Simulate Rogue Official Edit** button so you can see tamper detection catch altered records and restore the verified snapshot.

2. **Community-Verified Closures (No Fake Fixes)**
   - Officials can only append `ACKNOWLEDGED`, `IN_PROGRESS`, or `PENDING_VERIFICATION` (with a required "After" proof photo).
   - Direct closure (`VERIFIED_CLOSED`) by officials is blocked (`403 Forbidden`).
   - A complaint only closes after **3 independent villagers** verify it on the ground.
   - Any villager can **Dispute** an incomplete fix, flagging it in red and automatically escalating it.

3. **Auto-Escalation, Scorecards & RTI Generator**
   - Escalation ladder: **Gram Panchayat → Mandal / Block Office → District Collector → State Grievance Portal**.
   - Public department trust scorecards penalize disputed closures and SLA breaches.
   - One-click printable **RTI Act, 2005 / State Grievance Notice** embedding exact block hash, photo hash, and GPS proof.
   - One-click **WhatsApp Alert Share**, **Audit CSV Export**, and **Raw JSON Ledger Export**.

4. **Accessible to Every Villager**
   - **5 Languages**: English, తెలుగు (Telugu), हिन्दी (Hindi), தமிழ் (Tamil), ಕನ್ನಡ (Kannada).
   - **Voice-to-Text Reporting** via Web Speech API in the selected regional language.
   - **Offline-First Mode**: Service Worker caches the app shell; IndexedDB queues reports submitted with no signal (with an **Offline Mode** toggle in the header for testing).
   - **2G/3G Low-Bandwidth Photo Compression**: Resizes & compresses photos client-side before hashing and upload.
   - **Interactive Village Map & GPS Pin Picker** + **Anonymous Whistleblower Mode** + **Volunteer / Sahayak Mode** ("Report on behalf of a villager").

## Demo Walkthrough

Use the **Acting as** role switcher at the top of the app to test the entire lifecycle:
1. Open **GS-1001** (Road) to see a **Disputed** fake closure.
2. Open **GS-1003** (Drainage, 2/3 verified) as **Villager #3 (Kiran)** and click **Verify Fixed** to watch it become `VERIFIED_CLOSED`.
3. Switch to **Govt Official** and open **GS-1004** — notice there is no Edit or Delete button.
4. Open **Audit & Verify**, click **Simulate Rogue Official Edit**, and watch both the server and your browser catch the broken SHA-256 chain.

## Next Steps for Real-World Deployment

### Option A: Deploy Online With Docker (Any Cloud / VPS)
A ready-to-use `Dockerfile` is included:
```bash
docker build -t gramsatya .
docker run -d -p 3456:3456 -v gramsatya-data:/app/data gramsatya
```

### Option B: Wrap Into an Android APK (Capacitor)
A ready-to-use `capacitor.config.json` is included:
```bash
npm install @capacitor/core @capacitor/cli @capacitor/android
npx cap add android
npx cap sync android
npx cap open android   # Build & sign APK in Android Studio
```

### Option C: Production Hardening
- Mirror daily **Merkle Root Snapshots** automatically to a public GitHub repo, IPFS, or blockchain testnet.
- Add privacy-preserving OTP / verified civic-group keys (prevents Sybil/fake villager votes while keeping whistleblower names hidden).
- Connect `/api/ingest/sms` to an actual SMS / WhatsApp Business / IVR missed-call webhook provider (e.g., Twilio, Exotel, Gupshup).

## Expanded Capabilities (v2)
- **External Merkle Root Anchoring** (`GET /api/merkle`, `POST /api/merkle/anchor`, `GET /api/merkle/proof/:issueId`) with **Citizen Proof Receipt** modal.
- **Automatic SLA Watchdog Sweep** (`POST /api/system/auto-escalate`) climbing overdue complaints to Mandal / District / State levels.
- **Interactive Before/After Comparison Slider** in issue detail modals to visually expose fake repairs.
- **Feature-Phone SMS Gateway Simulator** (`POST /api/ingest/sms`) for villagers without smartphones.
- **Printable Gram Sabha Notice-Board Agenda** (`GET /api/export/gram-sabha`).
