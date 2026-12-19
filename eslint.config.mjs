// ESLint 9 flat config (Next.js 16 removed `next lint` and the legacy .eslintrc format for eslint-config-next).
// Ported 1:1 from .eslintrc.json: `next/core-web-vitals` + the adaptiveSchema import restriction (unchanged).
import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";

const eslintConfig = defineConfig([
  ...nextVitals,
  {
    // Next.js 16 migration (NX16 Phase 0b): eslint-config-next 16 ships eslint-plugin-react-hooks v7, which adds
    // React Compiler rules that did not exist under `next lint` 14. On main@10332f20 they report 97 errors in 51
    // files of existing, unchanged code. Fixing them is a refactor outside this upgrade's scope, so they are
    // WARNINGS here (reported, not silenced). Every rule main already enforced keeps its severity.
    // Follow-up: fix the findings and restore these to "error" in a separate PR.
    rules: {
      "react-hooks/set-state-in-effect": "warn",
      "react-hooks/refs": "warn",
      "react-hooks/immutability": "warn",
      "react-hooks/preserve-manual-memoization": "warn",
      "react-hooks/purity": "warn",
      "react-hooks/globals": "warn",
    },
  },
  {
    files: ["lib/adaptiveSchema/**/*.ts","lib/adaptiveSchema/**/*.tsx","components/adaptive/**/*.ts","components/adaptive/**/*.tsx"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          "patterns": [
            {
              "group": [
                "@/lib/video",
                "@/lib/video/*",
                "@/app/api/verify-video",
                "@/app/api/verify-video/*",
                "@/components/VideoVerificationResult",
                "@/app/api/verify-claim",
                "@/app/api/verify-claim/*",
                "@/components/ClaimVerificationResult",
                "@/lib/verification/runClaimVerificationPanel",
                "@/lib/verification/claimVerificationPrompt",
                "@/lib/verification/claimVerdict",
                "@/lib/verification/claimVerificationClientPayload",
                "@/lib/verification/cleanJsonResponse",
                "@/lib/verification/parseVerificationJson",
                "@/lib/verification/agreementDigest",
                "@/lib/verification/auditBundle"
              ],
              "message": "lib/adaptiveSchema and components/adaptive must never depend on the dedicated Claim Verification / Video Verification implementations — those are protected, out-of-scope features (query-routing redesign). Use the handoff intents (claim_verification / media_authenticity_review) and routeClassifiedQuery instead. Note: lib/verificationGate/* and cross-feature shared utilities in lib/verification/ (generateMemo.ts, shareText.ts, consensusScoring.ts) are fine — they're shared infrastructure the adaptive UI already legitimately reuses, not claim-verification-internal."
            }
          ]
        }
      ]
    },
  },
  globalIgnores([".next/**", "out/**", "build/**", "next-env.d.ts"]),
]);

export default eslintConfig;
