/**
 * Order 6 / S-E.2 boundaries (X-10, X-12): files the change must not touch are byte-identical to main 0249a4e5 (content
 * sha256, captured from the unchanged base worktree), and the files it does touch add no data read, network call,
 * authorization or flag dependency. Also pins an inherited defect the fixtures exposed, unchanged by S-E.2.
 */
jest.mock("firebase-admin/firestore", () => ({ FieldValue: class FieldValue {}, Timestamp: class Timestamp {} }));

import { createHash } from "crypto";
import { readFileSync } from "fs";
import path from "path";
import { dsOutput, dsStates, GOVERNANCE_VARIANTS } from "./dsExportFixtures";
import { buildExportSnapshot } from "@/lib/adaptiveSchema/exportSnapshot";
import { reverseNx16AsyncParams } from "@/lib/__tests__/nx16AsyncParamsReversal";

const ROOT = path.resolve(__dirname, "../../../..");
const sha = (file: string) => createHash("sha256").update(readFileSync(path.join(ROOT, file))).digest("hex");

/** Content sha256 at 0249a4e5: export routes, JSON export, render dispatchers, persistence, audit, receipt builder,
 * matcher, consensus/grounding calculations, status labels, Firestore rules, env/flags, provenance adapters. */
/**
 * NX16 (Next.js 16 migration, owner-authorized Phase 0b 2026-12-19): the ONLY change to these route files is the
 * mechanical async-params rewrite. Their UNCHANGED pin below is KEPT and verified on the reversed source
 * (lib/__tests__/nx16AsyncParamsReversal.ts); the new content is pinned here.
 *   …/runs/[runId]/export/route.ts:              71893e7656ab0537… → e8c93190bb6a6ec8…
 *   …/runs/[runId]/exports/[exportId]/route.ts:  921dbc8c9eb47495… → 68953f8451667441…
 *   …/runs/[runId]/exports/route.ts:             b154a3baba388617… → 8110e349fe20a301…
 */
const CHANGED_BY_NX16_ASYNC_PARAMS: Record<string, string> = {
  "app/api/workspaces/[workspaceId]/runs/[runId]/export/route.ts": "e8c93190bb6a6ec8f19e7aa57f9b46cdc1e6d8d8d18ac4c633a4704cb1422ab4",
  "app/api/workspaces/[workspaceId]/runs/[runId]/exports/[exportId]/route.ts": "68953f8451667441823cf45fe097cd56d0d3df22222db07c6fd7e21d770fc15a",
  "app/api/workspaces/[workspaceId]/runs/[runId]/exports/route.ts": "8110e349fe20a301354bcf124ced548d86e0e169dc833a1c1c9656c170c2308b",
};
const UNCHANGED: [string, string][] = [
  // REVIEW-BINDING-REPIN app/api/user/runs/[runId]/export/route.ts: 898a5a9124fb15da1b1bc56c7f2fb6d6230a09dfe30b404f9fb028c5a782e0b9 → 812c2e1332b2eeb7826c0791728fa8a39042312a10c9786657d29a54b0f4e996. the snapshot records the legacy decision basis; the record stores reportContentAtExport.
  ["app/api/user/runs/[runId]/export/route.ts", "812c2e1332b2eeb7826c0791728fa8a39042312a10c9786657d29a54b0f4e996"],
  // REVIEW-BINDING-REPIN app/api/user/runs/[runId]/exports/[exportId]/route.ts: f7d50b1b92537eac2268a395074ab2b4d2ebc6143d252147c7ec75283161a5e8 → 07bfb763ec1bb1b050dab0d6aa98a6a1dfbf82c36e0604b85b698edd729d65ea. a re-download is served as the original only when the faithful re-render reproduces the stored issuance SHA-256; otherwise as a marked new rendition (exportIssuanceIntegrity.ts) with integrity headers; the stored record is never rewritten.
  ["app/api/user/runs/[runId]/exports/[exportId]/route.ts", "07bfb763ec1bb1b050dab0d6aa98a6a1dfbf82c36e0604b85b698edd729d65ea"],
  ["app/api/user/runs/[runId]/exports/route.ts", "0e7fae26a0f1350036ee7a65e82fb4c536f77d773f5d14bc90e505fdf1436949"],
  // REVIEW-BINDING-REPIN app/api/workspaces/[workspaceId]/runs/[runId]/export/route.ts: 47126e77a577c2c0a6cc7d367c9ced0c941e6bd79964726f084ab59eb4f81aef → 71893e7656ab053755fac1e8db89f55b023426f1bd0d80a21e047db4f24f281c. the snapshot records the legacy decision basis; the record stores reportContentAtExport.
  ["app/api/workspaces/[workspaceId]/runs/[runId]/export/route.ts", "71893e7656ab053755fac1e8db89f55b023426f1bd0d80a21e047db4f24f281c"],
  // REVIEW-BINDING-REPIN app/api/workspaces/[workspaceId]/runs/[runId]/exports/[exportId]/route.ts: ad9bee82d655d17d13cc3032242f06eff81d944d2881ee87da17760bc54799a5 → 921dbc8c9eb4749598efb047b9b7831ec47d343c921788b8f9fc72621ded6c2a. a re-download is served as the original only when the faithful re-render reproduces the stored issuance SHA-256; otherwise as a marked new rendition (exportIssuanceIntegrity.ts) with integrity headers; the stored record is never rewritten.
  ["app/api/workspaces/[workspaceId]/runs/[runId]/exports/[exportId]/route.ts", "921dbc8c9eb4749598efb047b9b7831ec47d343c921788b8f9fc72621ded6c2a"],
  ["app/api/workspaces/[workspaceId]/runs/[runId]/exports/route.ts", "b154a3baba388617a01d91e882458ae9a50afab19874cc0df05306fac94f8edf"],
  // ITEM6A-REPIN lib/adaptiveSchema/jsonExport.ts: sha256 5619af6ce06c319a6e91821d3b92108d81c78fce74fad384b01f21ee4dad827c → 8170a0a3f24e95e139e2e450938c8bdd009174be2d61fca0e4a76e413b93dde0. Item 6A F2 (owner-authorized frozen-renderer exception 2026-11-23): read-only legacy-provenance disclosure only (PDF/DOCX notice when a stored Receipt basis carries the retired (user-provided) suffix; JSON additive derived disclosure field); no other change.
  // ITEM7A-REPIN lib/adaptiveSchema/jsonExport.ts: sha256 8170a0a3f24e95e139e2e450938c8bdd009174be2d61fca0e4a76e413b93dde0 → 373c4b4fb5c0368edd28d790a317dab19d004761f4e4f40ce9e0c783aacdaa8a. Item 7A (owner-authorized
  // correction round, 2026-11-24): ONLY the optional, additive derivedStructuredOutputDisclosure, derived at render time and only for a run carrying the per-slot record.
  // REVIEW-BINDING-REPIN lib/adaptiveSchema/jsonExport.ts: 373c4b4fb5c0368edd28d790a317dab19d004761f4e4f40ce9e0c783aacdaa8a → a47eed68257c764c0a4e42817a875e1cdae41b1f010dc274cad78fd9088d5f3f. ONLY approval.versionStateAtExport (derived at render time, only when the export recorded its decision basis) and export.rendition with kind / governanceStatusBasis / currentAuthorization (present only on a marked rendition); an export without them renders byte-identically.
  ["lib/adaptiveSchema/jsonExport.ts", "a47eed68257c764c0a4e42817a875e1cdae41b1f010dc274cad78fd9088d5f3f"],
  // ITEM6A-REPIN lib/adaptiveSchema/jsonExportSchema.ts: sha256 e50f144b619e0c81faf78bbc61adc71ac27ab944795649cb9fdbc864bb6aeacb → 464993af33e23b81d11f00d1c6a686a8614649457f3fcf7c3bfe53661664af07. Item 6A F2 (owner-authorized frozen-renderer exception 2026-11-23): read-only legacy-provenance disclosure only (PDF/DOCX notice when a stored Receipt basis carries the retired (user-provided) suffix; JSON additive derived disclosure field); no other change.
  // ITEM7A-REPIN lib/adaptiveSchema/jsonExportSchema.ts: sha256 464993af33e23b81d11f00d1c6a686a8614649457f3fcf7c3bfe53661664af07 → a796f6c5137e302a669f1b0c74cc34d03b752235f58ca14cf1a5bc303bfa94b8. Item 7A: ONLY the optional
  // derivedStructuredOutputDisclosure object.
  // ITEM7A-REPIN lib/adaptiveSchema/jsonExportSchema.ts: sha256 a796f6c5137e302a669f1b0c74cc34d03b752235f58ca14cf1a5bc303bfa94b8 → 36f6c2b226fa0af343fcf8656fa8e9ea6359f6868933c4eb5d8ae1bc925e2681. Item 7A final correction round
  // (owner-authorized 2026-11-24): ONLY the material-rule fields of the same optional derivedStructuredOutputDisclosure object.
  // ITEM7B-REPIN lib/adaptiveSchema/jsonExportSchema.ts: sha256 36f6c2b226fa0af343fcf8656fa8e9ea6359f6868933c4eb5d8ae1bc925e2681 → 0b569ce8d50f8db14525cb577f3b6242b291da6ef7548d40f82bdc3fb76bc143. Item 7B (owner D1, 2026-11-24): ONLY the optional `cause` enum on derivedStructuredOutputDisclosure.affected[]; a record without a cause exports exactly as before.
  // REVIEW-BINDING-REPIN lib/adaptiveSchema/jsonExportSchema.ts: 0b569ce8d50f8db14525cb577f3b6242b291da6ef7548d40f82bdc3fb76bc143 → 0f79f6b5093e1cc83a1e6beba3bc5b9c661055dba858939582f933faf6f4f008. ONLY the optional legacy approval object (with its versionStateAtExport enum) and the optional export.rendition object.
  ["lib/adaptiveSchema/jsonExportSchema.ts", "0f79f6b5093e1cc83a1e6beba3bc5b9c661055dba858939582f933faf6f4f008"],
  ["lib/pdf/renderAdaptiveResearchPdf.ts", "efc6da0857c4a3734cf0eb97f5387d1eadd6319330e4b61202d5c3ca46f266fd"],
  ["lib/docx/renderAdaptiveResearchDocx.ts", "80fb811d7df16b2c303f1583b748f68d98e0b283c300d128a9ffd87ce575fec1"],
  // OWNER EXACT-FILE EXCEPTION (2026-11-03, research deletion integrity). This file was byte-identical to 0249a4e5,
  // sha256 4385a42a3d447ccd846fa1b2e08a5816c8120e3be66e99e9191ab8a0d661bf1f, git blob d081edb861da7b89c260a3847b54706c37db0235.
  // The only change is the deletion barrier in its four writers; see
  // docs/workspaces/research-deletion-integrity.md §4. It is re-pinned to the exact new content (git blob 2c75ea17).
  // No other frozen file changes.
  ["lib/firestore/adaptiveExports.ts", "8e3a4199885f339d308abeb9555858a92681b59ef2ce7ce8b400c0160325aecf"],
  ["lib/firestore/sanitizeForFirestore.ts", "323a430eab2314603ca4c878df5b29f1bc310f9f86c92dee96cb847bb17ba28a"],
  // ITEM6A-REPIN lib/adaptiveSchema/decisionReceiptBuilder.ts: sha256 6a5f8c1e2830611dfa59b24152a3ddbf2da1b915a2c14c199c01753f0a3402d7 → 0c8e06fba67884fd4bea1b862f946463fa30ee6e98705a2e470dec7a7c11634d. Item 6A (owner-authorized 2026-11-22): authoritative user-criterion provenance from the original request only, one shared accessor (criterionProvenance.ts), Receipt suffixes, legacy unverified disclosure; no other change. Option A structural correction (owner 2026-11-23): criterion labels written verbatim as escaped, quoted data; assessment lines line-safety escaped; no other change. Fail-closed fallback (owner 2026-11-23): option labels quoted/escaped in assessment lines (R4 M1); no other change.
  ["lib/adaptiveSchema/decisionReceiptBuilder.ts", "0c8e06fba67884fd4bea1b862f946463fa30ee6e98705a2e470dec7a7c11634d"],
  // ITEM6A-REPIN lib/adaptiveSchema/decisionSupportAlignment.ts: sha256 792f32ebd5fbe43881a34466e8dc8cae1c083caee6af19f712c70bbe43bd9462 → fde22be28c10d920d9708110f18298320d6f4f7bef8f5b210499c2cf8e14a69b. Item 6A (owner-authorized 2026-11-22): authoritative user-criterion provenance from the original request only, one shared accessor (criterionProvenance.ts), Receipt suffixes, legacy unverified disclosure; no other change. Fail-closed fallback (owner 2026-11-23): new criteria never attributed to the user (source = NEW_RESULT_CRITERION_SOURCE); no other change.
  ["lib/adaptiveSchema/decisionSupportAlignment.ts", "fde22be28c10d920d9708110f18298320d6f4f7bef8f5b210499c2cf8e14a69b"],
  ["lib/adaptiveSchema/reportSummary.ts", "3acc265a3cc1ddf994d94bc09a48666b5a366980d7fe6e1f399778bbc12e948d"],
  // REVIEW-BINDING-REPIN lib/adaptiveSchema/exportContentDerivation.ts: 4f520bf8c61cba47e8508da6211f155dd281886d624037239f746bd215e4d298 → 724884d7768eb5bfd95a9e3b1a9b369dd5da3551c88e29e8e48515ff73b0a736. legacy label from the shared wording (the fail-closed wording on a marked rendition); exportRenditionRows added.
  ["lib/adaptiveSchema/exportContentDerivation.ts", "724884d7768eb5bfd95a9e3b1a9b369dd5da3551c88e29e8e48515ff73b0a736"],
  ["lib/adaptiveSchema/reportStatus.ts", "88dc403ded11dc7a52811d9a7102aa7f697abb69ccc5a19d52e639369ca5d957"],
  // OWNER-AUTHORIZED EXCEPTION (2026-11-09, SEC-2 / S4 provider-key boundary). Was byte-identical to 0249a4e5, sha256
  // 7edff7ebf3a32fb3d646c53c5e9898718bc559aa94a969880af40e0bf2a594ed. The only change: `isAdminClaim()` and the
  // `appConfig/modelKeys` admin-claim grant removed, replaced by a deny-only `match /appConfig/{doc=**}`. Re-pinned to
  // the exact new content (git blob 747ccef5). No other frozen file changes.
  ["firestore.rules", "7cf97ec939cd9b88dc605fa950fd117a7ff815457cd930a87fa63a6cf8d58a1d"],
  ["lib/governance/auditLog.ts", "dc235b536961127e58af1c95c22e6ffd78b301a694b11f4668ec2973588d68db"],
  ["lib/env.ts", "8c824e1ef193bb13a128edecddfef1665564bb76a97a734d4bd913711386688a"],
  ["lib/adaptiveSchema/dsProvenanceRouteAdapter.ts", "0c8c4050a8ec1011471053d09a616326955e8ff4b6084474e32063091562f2c5"],
  ["lib/adaptiveSchema/dsProvenanceViewMin.ts", "c069937e471802bba242da41b17857c30fc1058784cb14379738e28eca5b03df"],
  ["lib/adaptiveSchema/exportGeneratedBy.ts", "dfd7e1dfe4d7f635962d8bdacbbc013394ca0c61770b055638397964f19fbc6c"],
  // Order 29 (C-a closeout, M-1 / m-1; owner Option (a)): frozen provenance version 2 — every entry also freezes the
  // slot's recorded call outcome (exact persisted-status match) and the D-5 class of its persisted text, plus the
  // version marker. The identity facts, the JSON export's provenance.run and the display lines are unchanged
  // (readFrozenRunProvenance is the version-1 projection; exportRunProvenance.spec.ts and exportOutcomeIndependence.spec.tsx).
  // Was eed9dd40aab626daa2aa88aaef16f707a05643d432505bb6b2adb8cbd34a5028 (byte-identical to 0249a4e5).
  // Order 30 (A3 / n-4): the map is the ONE shared module lib/panel/persistedStatusOutcome.ts (same object, re-exported)
  // and a recorded outcome is read back only inside a value carrying the literal version marker 2. Freeze output, the
  // identity projection and the display lines are unchanged. Was 360550c46acd9b280810d2aa11e8e65dc5b7c39d6fe0a5a70ce89ce7d1c29edb.
  ["lib/adaptiveSchema/exportRunProvenance.ts", "e43b5a67df2ec0d4dbc09fd1915f96c8267577e8723c50a7940bd231c9b5e333"],
];

/**
 * The production files S-E.2 changes (owner §9 scope), with their complete import lists. The lists are the 0249a4e5
 * lists plus only the wording module, which itself imports nothing but types: no data access, network, authorization,
 * environment or flag module can enter through these files.
 */
const CHANGED_IMPORTS: Record<string, string[]> = {
  "lib/adaptiveSchema/researchExport.ts": ["../types", "./exportGeneratedBy", "./governanceRecord", "./persistedOutput", "./reportStatus", "./reportSummary", "./types"],
  "lib/adaptiveSchema/exportSnapshot.ts": ["../types", "./decisionReceiptBuilder", "./dsLabelWording", "./exportRunProvenance", "./gatePresentation", "./governanceRecord", "./persistedOutput", "./reportStatus", "./reportSummary", "./researchExport", "server-only"],
  // Item 7A (owner-authorized 2026-11-23): the shared structured-output disclosure every export format renders; it
  // imports only "./types".
  "lib/adaptiveSchema/structuredOutputDisclosure.ts": ["./types"],
  "lib/adaptiveSchema/dsLabelWording.ts": ["./types"],
  // Item 6A F2 (owner-authorized 2026-11-23): + "@/lib/adaptiveSchema/criterionProvenance" for the read-only legacy-provenance notice only.
  // Item 7A (owner-authorized 2026-11-24): + "@/lib/adaptiveSchema/structuredOutputDisclosure" for the structured-output section only.
  "lib/pdf/AdaptiveResearchDocument.tsx": ["./theme", "@/lib/adaptiveSchema/agreementNarrative", "@/lib/adaptiveSchema/criterionProvenance", "@/lib/adaptiveSchema/dsLabelWording", "@/lib/adaptiveSchema/exportContentDerivation", "@/lib/adaptiveSchema/exportPositionView", "@/lib/adaptiveSchema/exportRunProvenance", "@/lib/adaptiveSchema/positionPresentation", "@/lib/adaptiveSchema/reportPresentation", "@/lib/adaptiveSchema/reportSummary", "@/lib/adaptiveSchema/researchExport", "@/lib/adaptiveSchema/schemaRegistry", "@/lib/adaptiveSchema/structuredOutputDisclosure", "@/lib/adaptiveSchema/types", "@react-pdf/renderer", "react"],
  // Item 6A F2 (owner-authorized 2026-11-23): + "@/lib/adaptiveSchema/criterionProvenance" for the read-only legacy-provenance notice only.
  // Item 7A (owner-authorized 2026-11-24): + "@/lib/adaptiveSchema/structuredOutputDisclosure" for the structured-output section only.
  "lib/docx/AdaptiveResearchDocxDocument.ts": ["@/lib/adaptiveSchema/agreementNarrative", "@/lib/adaptiveSchema/criterionProvenance", "@/lib/adaptiveSchema/dsLabelWording", "@/lib/adaptiveSchema/exportContentDerivation", "@/lib/adaptiveSchema/exportPositionView", "@/lib/adaptiveSchema/exportRunProvenance", "@/lib/adaptiveSchema/positionPresentation", "@/lib/adaptiveSchema/reportPresentation", "@/lib/adaptiveSchema/reportSummary", "@/lib/adaptiveSchema/researchExport", "@/lib/adaptiveSchema/schemaRegistry", "@/lib/adaptiveSchema/structuredOutputDisclosure", "@/lib/adaptiveSchema/types", "docx"],
};
const importsOf = (file: string) => Array.from(new Set(Array.from(readFileSync(path.join(ROOT, file), "utf8").matchAll(/(?:from|import)\s+"([^"]+)"/g), (m) => m[1]))).sort();

describe("S-E.2 boundaries", () => {
  it.each(UNCHANGED)("%s is byte-identical to main 0249a4e5", (file, expected) => {
    if (file in CHANGED_BY_NX16_ASYNC_PARAMS) {
      // NX16: the pin stays; it is checked on the source with the mechanical async-params rewrite reversed.
      const src = readFileSync(path.join(ROOT, file), "utf8");
      expect(createHash("sha256").update(reverseNx16AsyncParams(src), "utf8").digest("hex")).toBe(expected);
      return;
    }
    expect(sha(file)).toBe(expected);
  });

  it.each(Object.entries(CHANGED_BY_NX16_ASYNC_PARAMS))("%s (NX16 async params only, pinned to its new content)", (file, expected) => {
    expect(sha(file)).toBe(expected);
    expect(UNCHANGED.map(([f]) => f)).toContain(file);
    const src = readFileSync(path.join(ROOT, file), "utf8");
    expect(reverseNx16AsyncParams(src)).not.toBe(src);
  });

  it.each(Object.keys(CHANGED_IMPORTS))("%s imports exactly its 0249a4e5 modules plus the wording module", (file) => {
    expect(importsOf(file)).toEqual([...CHANGED_IMPORTS[file]].sort());
  });

  it("Item 6A: the provenance module the renderers import stays free of side effects (no process.env, fetch, storage, flags, server-only)", () => {
    // Comments are stripped first: the module's own doc comment says it must stay free of server-only dependencies.
    const src = readFileSync(path.join(ROOT, "lib/adaptiveSchema/criterionProvenance.ts"), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    for (const forbidden of [/process\.env/, /\bfetch\(/, /adminDb/, /firebase/i, /DS_PROVENANCE/, /server-only/, /localStorage|sessionStorage/]) expect([String(forbidden), forbidden.test(src)]).toEqual([String(forbidden), false]);
    expect(Array.from(src.matchAll(/(?:from|import)\s+"([^"]+)"/g), (m) => m[1])).toEqual(["./types"]);
  });

  it("the wording module stays free of side effects: no process.env, fetch, storage or flag access", () => {
    const src = readFileSync(path.join(ROOT, "lib/adaptiveSchema/dsLabelWording.ts"), "utf8");
    for (const forbidden of [/process\.env/, /\bfetch\(/, /adminDb/, /firebase/i, /DS_PROVENANCE/]) expect(forbidden.test(src)).toBe(false);
  });

  it("the marker is written in exactly one place: the snapshot builder's Decision Support branch", () => {
    const writers = Object.keys(CHANGED_IMPORTS).filter((f) => /dsLabelWordingVersion\s*:/.test(readFileSync(path.join(ROOT, f), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "")));
    expect(writers).toEqual(["lib/adaptiveSchema/exportSnapshot.ts"]);
    const builder = readFileSync(path.join(ROOT, "lib/adaptiveSchema/exportSnapshot.ts"), "utf8");
    expect(builder).toContain('...(output.schemaId === "decision_support" ? { presentation: { dsLabelWordingVersion: DS_LABEL_WORDING_VERSION } } : {})');
  });
});

describe("inherited defect, unchanged by S-E.2 (reported, not fixed: the receipt builder is out of scope)", () => {
  it("a Decision Support result without a `sources` field cannot get a receipt: buildExportSnapshot throws with a governance record", () => {
    const legacy = dsStates().find((s) => s.name === "legacy_no_sources_field")!;
    const input = { question: "q", selectedModels: [], runDocument: undefined, milestone2: { output: dsOutput(legacy), governanceRecord: GOVERNANCE_VARIANTS[0].record } };
    expect(() => buildExportSnapshot(input as never)).toThrow(TypeError);
    // Without a governance record (no receipt) it builds.
    expect(() => buildExportSnapshot({ ...input, milestone2: { output: dsOutput(legacy) } } as never)).not.toThrow();
  });
});
