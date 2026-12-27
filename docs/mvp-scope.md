# MVP Scope Audit Decisions

This document records the 25 scope-audit decisions made before connecting a live Firebase project. The goal is to keep the app strictly focused on the core family Hidden History experience without unasked-for buttons, simulators, or custom subsystems.

## Summary of Decisions

| # | Candidate Extra | Decision | Details |
|---|---|---|---|
| 1 | Practice Family House Mode | **Remove** | Deleted the simulator (`practiceSimulator.ts`), demo room pictures, `localStorage` persistence, and practice code hint (`482915`). |
| 2 | Practice location toggle buttons (`12m` / `240m`) | **Remove** | Removed from both the house join screen and camera hunt screen. Real browser GPS is always used. |
| 3 | QR code invite (`qrcode` package & `?join=` URL) | **Remove** | Uninstalled `qrcode` and `@types/qrcode`; invite dialog shows only the six-digit family code and plain-English instructions. |
| 4 | "Pause Camera" / "Start Camera Again" button | **Remove** | Removed the manual pause/resume button. |
| 5 | Picture clarity / sharpness numbers in UI | **Remove** | Sharpness scoring still runs internally to pick the least-blurry photo, but numbers are never shown on screen. |
| 6 | Score breakdown bars & "Why We Think This" section | **Remove** | Removed the three sub-score bars, weighting explanation blurb, and `authenticityExplanation` display/field. Only the single Coolness Points total is shown. |
| 7 | "Historical References" links list | **Keep** | Kept grounding source links on the story card when provided by research. |
| 8 | Extra story card items (photos, contributor notes, merged notice) | **Keep** | Kept additional item photos, `"Also checked by:"` credits, backup photos, and the merged-find notice banner. |
| 9 | Welcome page privacy section & long copy | **Remove** | Simplified to the title, one short sentence, and the Google Sign-In button. |
| 10 | Sign Out button, joined-houses list, multi-house support | **Partial (re-enabled multi-house)** | Sign Out remains removed; multi-house support (up to 10 houses per Google account with GPS auto-open and switching from History List) was later re-enabled by explicit user request for multiple sets of grandparents. |
| 11 | Leaderboard extras (nav count, contributor count line, duplicate hunt buttons) | **Remove** | Removed item count from the nav label, removed `"N family members helped verify"` from list rows, and removed duplicate `"Look Around for More Hidden History"` buttons. |
| 12 | Setup helper files (`provision-firebase.sh`, `.firebaserc.example`, `README.md`) | **Keep** | Kept and updated `README.md` to match the streamlined MVP. |
| 13 | "Look Closely at the X" button in single-item guide mode | **Remove** | Replaced with a bounding box and directional pointer arrow pointing directly at the item overlay (no button press needed). |
| 14 | "Step Closer" button (practice-only) | **Remove** | Deleted along with all other practice-mode leftovers. |
| 15 | Explicit "I Cannot Reach That Part" skip button | **Remove (implied)** | Handled automatically: moving closer captures the next sharp picture; staying put without reaching it automatically researches using the picture(s) already captured. |
| 16 | "None of These — Keep Looking Around" button on crop picker | **Keep** | Kept as a borderline escape hatch when multiple cropped photos appear together. |
| 17 | Resting-phone 90s auto-sleep | **Keep** | Uses both camera frame stillness (zero permission popups) and passive `devicemotion` (gyroscope/accelerometer) deltas when supplied by the browser. |
| 18 | Skipping repeat views via perceptual hash | **Keep** | Part of quota-safe frame deduplication so unchanged scenes are not re-sent to Gemini. |
| 19 | Remote Config model-name overrides | **Keep** | Lets Gemini model IDs be swapped without redeploying the web app. |
| 20 | App Check debug / test-mode setup | **Remove** | Deleted `FIREBASE_APPCHECK_DEBUG_TOKEN` / `VITE_APPCHECK_DEBUG_TOKEN`. Production reCAPTCHA Enterprise App Check remains. |
| 21 | Hosting extras (emulators config, headers, manifest, skip link, favicon) | **Keep** | Kept as lightweight web-app hygiene. |
| 22 | Separate `verifyScanProximity` check, rate limit, HMAC lookup pepper | **Keep** | Kept because they directly enforce the core "no peeking at your neighbor's house" rule (blocking brute-force 6-digit code guesses, avoiding plaintext codes/addresses, and warning users before scanning outside 150m). |
| 23 | Separate uploads for "clue" photos | **Remove** | Removed `cluePhotoUrl`, separate `_clue.jpg` uploads, and `hasNewClueEvidence`. All captured images are stored uniformly as item photos. |
| 24 | Custom "clue" coding & `clueKind` labels | **Remove** | Replaced with generic multi-photo collection ("lots of pictures of the item") paired with custom plain-English guidance and a target box from Gemini. |
| 25 | Custom "Top 5 in your house!" / "Number 1!" callouts | **Remove** | Deleted `formatRankCallout`. The list simply ranks hidden history items `#1`, `#2`, `#3`, etc., for as many items as the family finds. |

## How Hands-Free Close-Up Guidance Works Now

Instead of a custom "clue" photo model or explicit take/skip buttons:

1. When a single item fills the frame, the app captures a sharp clean picture and asks Stage 2 (`gemini-helium`) for two things: whether it matches existing hidden history, and whether moving closer to a specific spot would help tell the story.
2. If moving closer helps, the app draws a calm bounding box and pointer arrow with custom plain-English guidance (no buttons).
3. Moving closer to a new steady view automatically captures another sharp picture of the item. If the user does not move closer or cannot reach that spot after ~10–15 seconds, the app automatically proceeds to research using the picture(s) already captured.
4. All pictures captured for an item are stored uniformly: the sharpest photo becomes the main picture (`heroPhotoUrl`), and the remaining photos are kept in `additionalPhotos` (`"More Pictures of This Item"`).
