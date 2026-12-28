#!/usr/bin/env bash
# Gate C (ZCA R3) — production build of a COMMITTED tree for the Server Component behavioural harness
# (__tests__/gateC/serverRenderBehavioural.spec.ts). TEST-ONLY tooling; never part of a deployment.
#
#   scripts/gate-c/build-app.sh <commit-ish> <out-dir> [<falsification.patch>]
#
# - builds `git archive <commit-ish>` (never the working tree), so the build is exactly a committed SHA;
#   an optional patch (the falsification gate's mutant) is applied to that disposable copy ONLY, and the
#   build refuses to continue unless the patch changed at least one file;
# - the copy has NO `.env*` file (only `.env.local.example`), so nothing real can be loaded by `next build`
#   or by the later `next start`;
# - the environment is EMPTY apart from synthetic, public-only demo values (project `demo-gatec`, which the
#   Firebase emulators accept and which can never be the Production project): no PostHog key, no Sentry DSN or
#   auth token, no Stripe or AI provider key, no Firebase credential;
# - no network: the egress guard (__tests__/helpers/egressGuard.cjs) refuses any non-loopback socket and the
#   build FAILS if anything even tried; `next/font/google` is answered offline by Next's own test hook
#   (scripts/gate-c/next-font-google-mock.cjs) and the Sentry bundler plugin's telemetry goes to its local test
#   sink (SENTRY_TEST_OUT_DIR) instead of sentry.io.
# Synthetic values only. Prints the BUILD_ID on success.
set -euo pipefail
REF="${1:?usage: build-app.sh <commit-ish> <out-dir> [<patch>]}"
OUT="${2:?usage: build-app.sh <commit-ish> <out-dir> [<patch>]}"
PATCH="${3:-}"
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
SHA="$(git -C "$REPO" rev-parse --verify "${REF}^{commit}")"
if [ -e "$OUT" ]; then echo "refusing: $OUT exists (use a fresh directory)" >&2; exit 2; fi
mkdir -p "$OUT"
git -C "$REPO" archive "$SHA" | tar -x -C "$OUT"
echo "$SHA" > "$OUT/.gatec-source-sha"
if [ -n "$PATCH" ]; then
  PATCH="$(cd "$(dirname "$PATCH")" && pwd)/$(basename "$PATCH")"
  (cd "$OUT" && git init -q . && git add -A && git -c user.name=gatec -c user.email=gatec@example.invalid commit -qm base)
  (cd "$OUT" && git apply --whitespace=nowarn "$PATCH")
  CHANGED="$(cd "$OUT" && git diff --name-only)"
  if [ -z "$CHANGED" ]; then echo "refusing: the patch changed nothing" >&2; exit 5; fi
  (cd "$OUT" && git diff --stat && rm -rf .git)
  echo "$CHANGED" > "$OUT/.gatec-mutant-files"
  shasum -a 256 "$PATCH" | cut -d' ' -f1 > "$OUT/.gatec-mutant-patch-sha256"
fi
ln -s "$REPO/node_modules" "$OUT/node_modules"
if ls -a "$OUT" | grep -E '^\.env' | grep -qv '\.example$'; then echo "refusing: an .env file is present in the archive" >&2; exit 3; fi
GUARD_LOG="$OUT/.gatec-build-egress.log"; : > "$GUARD_LOG"
cd "$OUT"
env -i PATH="$PATH" HOME="$HOME" \
  NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 \
  NODE_OPTIONS="--require $HERE/../../__tests__/helpers/egressGuard.cjs --max-old-space-size=6144" CP_EGRESS_GUARD_LOG="$GUARD_LOG" \
  NEXT_FONT_GOOGLE_MOCKED_RESPONSES="$HERE/next-font-google-mock.cjs" SENTRY_TEST_OUT_DIR="$OUT/.gatec-sentry-telemetry-sink" \
  NEXT_PUBLIC_FIREBASE_API_KEY=demo-gatec-public-key NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN=demo-gatec.firebaseapp.com \
  NEXT_PUBLIC_FIREBASE_PROJECT_ID=demo-gatec NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET=demo-gatec.appspot.com \
  NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID=1 NEXT_PUBLIC_FIREBASE_APP_ID=1:1:web:1 \
  bash -c 'node scripts/pdfjs-worker/materialize.js && node node_modules/next/dist/bin/next build && node scripts/pdfjs-worker/materialize.js --verify'
if [ -s "$GUARD_LOG" ]; then echo "FAIL: the build attempted non-loopback egress (refused):" >&2; cat "$GUARD_LOG" >&2; exit 4; fi
echo "BUILD_ID $(cat "$OUT/.next/BUILD_ID") from $SHA${PATCH:+ + mutant $(cat "$OUT/.gatec-mutant-patch-sha256")} in $OUT"
