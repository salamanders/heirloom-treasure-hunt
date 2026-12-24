#!/usr/bin/env bash
set -euo pipefail

# Non-interactive Firebase Blaze setup helper for Family Heirloom Treasure Hunt.
# Never hardcode secrets or print $FIREBASE_TOKEN.

PROJECT_ID="${1:-}"
if [[ -z "$PROJECT_ID" ]]; then
  echo "Usage: ./scripts/provision-firebase.sh <new-or-existing-firebase-project-id>"
  exit 1
fi

echo "1) Checking Firebase CLI version..."
npx -y firebase-tools@latest --version

echo "2) Switching to project: $PROJECT_ID"
npx -y firebase-tools@latest use "$PROJECT_ID" --non-interactive

echo "3) Reminder: In the Firebase Console, attach the Blaze billing plan (required for Cloud Functions + Gemini 4 Neon),"
echo "   enable Google Sign-In under Authentication, register reCAPTCHA Enterprise App Check for your Hosting domain,"
echo "   and run: npx -y firebase-tools@latest init ailogic"

echo "4) Setting server secret HOUSE_CODE_PEPPER (you will be prompted securely by Firebase CLI if running interactively):"
echo "   npx -y firebase-tools@latest functions:secrets:set HOUSE_CODE_PEPPER"

echo "5) Building frontend and Cloud Functions..."
pnpm run build
npm --prefix functions install
npm --prefix functions run build

echo "6) Deploying Firestore rules, indexes, Storage rules, Functions, and Hosting..."
echo "   Note: When running with --non-interactive, ensure service-<PROJECT_NUMBER>@gcp-sa-firebasestorage.iam.gserviceaccount.com"
echo "   has roles/firebaserules.firestoreServiceAgent so storage.rules can evaluate firestore.exists(...)."
npx -y firebase-tools@latest deploy --only firestore,storage,functions,hosting --project "$PROJECT_ID" --non-interactive
