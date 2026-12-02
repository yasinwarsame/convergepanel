/**
 * PC-1 D-1 / D-2 (08 Addendum 1; owner CQ-2 ruling), extended by the PR #342 review rounds of 2026-12-01.
 * D-1: no promise that deleting an account deletes "associated data"; the account-deletion scope is stated, backed by
 *      the real staff deletion route (sign-in + profile only).
 * D-2: Google (Gemini) is named among the AI providers, with its privacy link.
 */
import fs from "fs";
import path from "path";
import { renderToStaticMarkup } from "react-dom/server";
import PrivacyPage from "@/app/privacy/page";

const ROOT = path.resolve(__dirname, "../../..");
const src = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const text = (html: string) =>
  html.replace(/<[^>]+>/g, " ").replace(/&#x27;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const privacy = text(renderToStaticMarkup(<PrivacyPage />));

describe("PC-1 D-1 account deletion", () => {
  it("no longer promises that account deletion removes associated data", () => {
    expect(privacy).not.toMatch(/Delete your account and associated data/i);
    expect(privacy).toContain("Ask us to delete your account, or specific content you have stored");
  });
  it("states the real scope of account deletion and every material record it leaves (MINOR-3)", () => {
    // R2-MAJOR-2 (owner ruling): a general rule plus non-exhaustive examples, in ConvergePanel's systems and at providers.
    expect(privacy).toContain(
      "Deleting an account removes your sign-in and your account profile. It does not automatically delete the other content, history and records linked to your account, whether held by ConvergePanel or by the service providers in section 6."
    );
    expect(privacy).toContain("In ConvergePanel's systems these include, for example,");
    for (const item of ["research runs", "claim verifications", "video verifications and failure records", "personal and team workspaces", "projects", "invitations and workspace activity records", "review and governance records", "audit entries", "deletion records"]) {
      expect(privacy).toContain(item);
    }
    expect(privacy).toContain("Service providers keep their own copies, for example the customer and payment records held by Stripe");
    expect(privacy).toContain("some, such as research runs, have a separate deletion process");
    expect(src("lib/firestore/researchDeletion.ts")).toMatch(/export async function deleteResearchRun\(/);
    expect(privacy).not.toMatch(/delet\w* (your )?account[^.]*(removes|deletes|erases) (all|everything|associated)/i);
  });
  it("the stated scope matches the deletion route exactly: the auth user and users/{uid}, nothing else", () => {
    const route = src("app/api/admin/users/[uid]/route.ts");
    expect(route.match(/adminAuth\.deleteUser\(uid\)/g)).toHaveLength(1);
    const deletes = route.match(/\.delete\(\)/g) ?? [];
    expect(deletes).toHaveLength(1);
    expect(route).toMatch(/adminDb\.collection\("users"\)\.doc\(uid\)\.delete\(\)/);
    expect(route).not.toMatch(/recursiveDelete|stripe\.customers\.del|collection\("(runs|verifications|videoVerifications|workspaceMemberships|workspaceMembershipEvents|admin_audit_logs)"\)[\s\S]{0,200}\.delete\(/);
  });
  it("makes no fixed deletion period promise (digits or words, days/hours/weeks/months)", () => {
    expect(privacy).not.toMatch(
      /\b(deleted|removed|erased|purged)\s+(within|after|in)\s+(\d+|a|an|one|two|seven|thirty)\s*-?\s*(days?|hours?|weeks?|months?)\b/i
    );
    expect(privacy).not.toMatch(/within (\d+|a|one|seven|thirty) (days?|hours?|weeks?|months?)/i);
  });
});

describe("PC-1 D-2 AI model providers", () => {
  it("names Google (Gemini) among the providers questions are sent to", () => {
    expect(privacy).toContain("OpenAI, Anthropic, Google (Gemini), X.AI and Perplexity");
    expect(privacy).not.toMatch(/sent to OpenAI, Anthropic, X\.AI, and Perplexity/);
  });
  it("links Google's privacy policy", () => {
    expect(src("app/privacy/page.tsx")).toContain("https://policies.google.com/privacy");
  });
  it("the claim panel really includes Gemini", () => {
    expect(src("lib/connectors/index.ts")).toMatch(/gemini:\s*callGemini/);
  });
  it("the Deep Research adaptive path really calls Gemini whatever models were selected", () => {
    expect(src("lib/adaptiveSchema/classifier.ts")).toMatch(/callGemini\(trimmedQuery, null, GEMINI_API_KEY/);
    expect(src("app/api/run-panel/route.ts")).toMatch(/if \(adaptiveSchemasAdmission\.admitted\) \{[\s\S]{0,200}planAdaptiveRun\(trimmedQuestion, selectedModels/);
  });
});
