# Hidden History

A **zero-icon, completely silent, hands-free** Progressive Web App (PWA) for family members to wander around their house together, point their phone cameras at heirlooms, follow gentle visual close-up guidance, and read the stories and conversation questions behind each find.

> Resale price and collector market value are **never** shown or counted.
> **Coolness Points (1–100)** focus on age and authenticity first, then family conversation spark, then historical story. Reproductions with great stories can still score high!

## MVP Scope & Architecture

See [docs/mvp-scope.md](docs/mvp-scope.md) for the full record of what was kept and removed during the MVP audit.

- **No Icons, No Slang, Big Readable Text**: Plain everyday English buttons (`Look Around for Hidden History`, `Our Family's Hidden History List`, `Invite Family to This House`, `Close This Window`) in 20px+ `Atkinson Hyperlegible` with 64px+ full-width touch bars.
- **Silent, Slow, Never Disappearing**: Zero AI voice or sound effects. Bounding boxes and directional pointer arrows guide the eye on the live camera canvas. Story cards stay open until you press the bottom bar.
- **Hands-Free 4-Stage Quota-Safe AI Cascade** (`src/vision/frameAnalyzer.ts` + `src/services/aiCascade.ts`):
  - **Stage 0 (On-Device, 0 tokens)**: 3x3 Laplacian sharpness burst buffer (picks the least blurry shot internally), motion delta gate, 64-bit perceptual scene hash deduplication, and 90-second resting-phone sleep (camera pixel stillness + passive `devicemotion` gyro/accelerometer events when available).
  - **Stage 1 (`gemini-3.5-flash-lite`)**: Room scout with structured JSON bounding boxes and a pointer arrow guiding closer to distant single items.
  - **Hands-Free Lock-On & Cropped Picture Picker**: Walking closer until one item fills `>= 28%` of the frame locks on automatically. When multiple items share the frame (e.g., silverware in a drawer), large cropped photo cards appear instead of tiny boxes.
  - **Stage 2 (`gemini-helium`)**: Deduplicates against existing house finds and optionally guides the camera closer to a specific spot with a custom plain-English prompt and target box. Moving closer automatically captures another sharp photo of the item; staying put automatically researches with the photo(s) already captured (no manual capture or skip buttons).
  - **Stage 3 (`gemini-4-neon` + Google Search Grounding)**: Researches verifiable historical facts, maker/material details, and authenticity clues, shown alongside additional sharp item pictures, contributor credits, and grounding links.
  - Model names can be overridden via Firebase Remote Config without redeploying.
- **Zero-Neighbor-Peeking Vault** (`firestore.rules`, `storage.rules`, `functions/src/index.ts`):
  - Each Google account connects to one family house.
  - Houses use random opaque IDs and **never store or index street addresses**.
  - `houseSecrets/{houseId}` and `rateLimits/{key}` are strictly server-only (`allow read, write: if false`).
  - Joining a house and scanning/saving hidden history require **Google Sign-In + 6-digit code + GPS within 150 meters** (note: browser GPS coordinates are client-reported, so the location check is a proximity guardrail against casual mistakes while the 6-digit house code, App Check, atomic transactional rate limits, per-house failed-join lockouts, and server-side membership are the primary security barriers).
  - Verified family members can still read all saved stories after driving home.

## Tests & Builds

```bash
pnpm install
pnpm test -- --run
pnpm run build
npm --prefix functions install && npm --prefix functions run build
```

## Live Deployment (Zero-Lookup)

- **Firebase Project ID**: `vibe-coding-sandbox`
- **Firebase Web App ID**: `1:518158985522:web:d0492ad6e4dfb25ee6cf2b` (`Heirloom Treasure Hunt`)
- **Region**: `us-central1`
- **Hosting URL**: https://vibe-coding-sandbox.web.app

If `.env.local` is missing on a fresh VM, write it directly (all values are public client config, no secrets):

```bash
cat > .env.local <<'EOF'
VITE_FIREBASE_API_KEY=AIzaSyCpig_OdryOCc1mOEPPozIuNn98fhqDikg
VITE_FIREBASE_AUTH_DOMAIN=vibe-coding-sandbox.firebaseapp.com
VITE_FIREBASE_PROJECT_ID=vibe-coding-sandbox
VITE_FIREBASE_STORAGE_BUCKET=vibe-coding-sandbox.firebasestorage.app
VITE_FIREBASE_MESSAGING_SENDER_ID=518158985522
VITE_FIREBASE_APP_ID=1:518158985522:web:d0492ad6e4dfb25ee6cf2b
VITE_RECAPTCHA_SITE_KEY=6LdTTFAuAAAAAOl-ex8Q4n8Oklev9zGEcctiauf-
VITE_FUNCTIONS_REGION=us-central1
EOF
```

Deploy Hosting (no lockfile is committed, so use `--package-lock=false` if `node_modules` is missing):

```bash
npm install --package-lock=false # skip if node_modules exists
npm run build
npx -y firebase-tools@latest deploy --only hosting --project vibe-coding-sandbox --non-interactive
```

*(Only if `functions/`, `firestore.rules`, or `storage.rules` changed: `npm --prefix functions install --package-lock=false && npm --prefix functions run build`, then deploy `--only firestore,storage,functions,hosting`.)*

## Deploying to Your Own Firebase Blaze Project

1. Create a new Firebase project and attach the **Blaze** billing plan (required for Cloud Functions + `gemini-4-neon`).
2. Copy `.env.example` to `.env.local` and fill in your Firebase Web App keys + reCAPTCHA Enterprise App Check site key.
3. Copy `.firebaserc.example` to `.firebaserc` with your project ID.
4. Enable **Google Sign-In** in Firebase Authentication and run:
   ```bash
   npx -y firebase-tools@latest init ailogic
   chmod +x scripts/provision-firebase.sh
   ./scripts/provision-firebase.sh <your-firebase-project-id>
   ```
5. Store the server secret `HOUSE_CODE_PEPPER` (at least 16 random characters) in Firebase Functions secrets before deploying.
