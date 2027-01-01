# Hidden History

**Hidden History** is a silent, zero-icon, hands-free web app for families to wander a parent's or grandparent's house together, point a phone at shelves and drawers, and uncover the history and family stories behind everyday heirlooms.

### Key Features

- **Hands-Free "Magic Glasses" Camera (or Photo Upload)**: Spots multiple items at once on live video; lean closer (or upload up to 20 photos) and it auto-captures sharp frames, survives hand shake while you flip an item over, and coaches where hidden maker's marks live.
- **Built for Older Eyes, Ears, and Hands**: Completely silent, zero icons or slang, large plain-English buttons, and nothing that disappears before you finish reading.
- **Stories Over Dollar Signs**: Grounded historical research (facts, maker/era clues, and how items were used), ranked `#1`, `#2`, `#3` by age, authenticity, and story spark — resale value is **never** shown or counted (and reproductions with great stories can still rank high).
- **Private Physical-House List**: Shared family History List gated by Google Sign-In, a 6-digit house code, and a 150-meter on-site GPS check (no street addresses stored; readable anywhere after driving home).

### Why Not Just Teach Grandparents the Gemini App?

- **Zero prompting, shutter tapping, or voice chatter**: No typing questions, snapping one photo at a time, or having AI voice talk over a living-room conversation (or trip up low hearing).
- **One shared family keepsake, not a buried chat log**: Every find lands on a persistent house list the whole family builds together and keeps after going home, instead of vanishing into one person's private chat thread.
- **No awkward estate-sale vibe**: General AI chats default to antique appraisals and eBay prices; Hidden History strips out dollar values and sticks to real history without guessing your family's memories.
- **Grandparent-proof UX**: No cryptic icons, no chat boxes, and no mode traps if someone never reads instructions.

## MVP Scope & Architecture

See [docs/mvp-scope.md](docs/mvp-scope.md) for the full record of what was kept and removed during the MVP audit.

- **No Icons, No Slang, Big Readable Text**: Plain everyday English, intent-oriented 1–3 word buttons (`Look Around`, `History List`, `Add Photos`, `Invite Family`, `Back to List`) in 20px+ `Atkinson Hyperlegible` with `56px+` single-row bottom bar buttons and `64px+` full-width touch targets.
- **Silent, Zero-Mode "Magic Glasses" UX**: Zero AI voice, zero sound effects, and zero mode traps — built assuming the user may have low vision, low hearing, and never read prompts. The live camera stays continuously open while floating callouts light up potential finds (even small knick-knacks in a drawer) and pin `#1`, `#2` inline with finished titles directly onto objects in the room.
- **Hands-Free Exploring <-> Focusing AI Cascade** (`src/vision/frameAnalyzer.ts` + `src/hooks/useHistoryScanner.ts` + `src/services/aiCascade.ts`):
  - **Stage 0 (On-Device, 0 tokens)**: 3x3 Laplacian sharpness burst buffer at 960px, blank-scene detail gate, calm stationary-anchor pinning (holds world tags steady while ignoring people moving in front of a still lens, fades tags smoothly when the camera pans, and re-pins on the next steady view), 64-bit perceptual hash deduplication, and 90-second resting-phone sleep (pixel stillness + passive `devicemotion`).
  - **Exploring -> Focusing (`gemini-helium`, fallback `gemini-3.5-flash-lite`)**: Multiple items in a shelf or drawer stay lit up simultaneously on the live video (already-captured items never hijack focus from unfound items beside them). Physically leaning in to one item (or touching its floating world tag) switches smoothly into **Focusing**: captures `#1`, shows crisp captured-still thumbnails (`#1`, `#2`, ...) in the bottom bar so you see the exact frames AI received, starts background research immediately, and coaches where hidden marks live (such as flipping for an underside stamp).
  - **Shake-Resilient Multimodal Mind-Reading (`gemini-helium`)**: Active focus survives hand/camera movement while lifting and flipping an item over. On the next steady view, `gemini-helium` compares the active item's 512px reference frame against the live view to automatically attach flipped undersides or clearer portraits to the same item — or glide straight back to Exploring when you pull back wide or aim at something new.
  - **Stage 3 (`gemini-4-neon` + Google Search Grounding)**: Researches verifiable historical facts, maker/material details, and authenticity clues across the item's photo cluster, automatically picking `bestHeroPhotoIndex` (the clearest full-item cover portrait) and curating `keepPhotoIndices` so smooth-porcelain underside stamps stay in `additionalPhotos` while blurred duplicates drop out.
  - Model names can be overridden via Firebase Remote Config without redeploying.
- **Zero-Neighbor-Peeking Vault** (`firestore.rules`, `storage.rules`, `functions/src/index.ts`):
  - Each Google account can connect to multiple family houses (auto-opening whichever house you are standing in within 150 meters, and switching from home in History List).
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
- **Firebase Web App ID**: `1:518158985522:web:d0492ad6e4dfb25ee6cf2b` (`Hidden History`)
- **Region**: `us-central1`
- **Hosting URL**: https://vibe-coding-sandbox.web.app
- **Vision test pages**: `/test-vision` and `/test-ar` ship from `public/` with every deploy — see [docs/vision-lab.md](docs/vision-lab.md).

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
