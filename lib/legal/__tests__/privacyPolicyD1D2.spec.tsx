/**
 * PC-1 D-1 / D-2 (08 Addendum 1; owner CQ-2 ruling). PROPOSED, not committed.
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
  it("states the real scope of account deletion", () => {
    expect(privacy).toContain("Deleting an account removes your sign-in and your profile.");
    expect(privacy).toContain("It does not by itself remove research runs, verifications or review records you created");
  });
  it("the stated scope matches the staff deletion route (auth user + profile document only)", () => {
    const route = src("app/api/admin/users/[uid]/route.ts");
    expect(route).toMatch(/deleteUser\(/);
    expect(route).not.toMatch(/collection\(["']runs["']\)[\s\S]{0,200}\.delete\(/);
  });
  it("makes no fixed deletion period promise", () => {
    expect(privacy).not.toMatch(/within \d+ (days|hours)/i);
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
});
