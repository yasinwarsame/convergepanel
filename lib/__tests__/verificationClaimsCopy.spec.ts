/**
 * DH-84: customer-facing copy must not claim verification or fact-checking the product does not perform.
 *
 * ConvergePanel compares several AI models' answers, shows agreement and disagreement, and can show
 * the sources the models cite. It does not verify facts against primary sources (Terms,
 * app/terms/page.tsx). This spec reads the real source files (not a copy) so a reintroduced
 * overstatement in any of the corrected surfaces fails here.
 */
import { readFileSync } from "fs";
import { join } from "path";

const root = join(__dirname, "..", "..");
const src = (p: string) => readFileSync(join(root, p), "utf8");

const VERIFY_PAGE = "app/verify/page.tsx";
const VIDEO_VIEW = "components/verification/VideoVerificationResultView.tsx";
const USE_CASES = "app/use-cases/page.tsx";
const PSEO = "lib/pseo/pages.ts";
const EDITED = [VERIFY_PAGE, VIDEO_VIEW, USE_CASES, PSEO];

/** Returns every line (1-based) of `file` that matches `re`. */
function hits(file: string, re: RegExp): string[] {
  return src(file)
    .split("\n")
    .map((line, i) => [i + 1, line] as const)
    .filter(([, line]) => re.test(line))
    .map(([n, line]) => `${file}:${n}: ${line.trim().slice(0, 160)}`);
}

// Phrases removed by the DH-84 correction. Each attributes verification, fact-checking or a
// source check to the product. Disclaimers such as "not independent verification" stay allowed.
const BANNED_EVERYWHERE: Array<[string, RegExp]> = [
  ["'for independent verification' (product as verifier)", /for independent verification/i],
  ["'Verified via ConvergePanel' (share text)", /Verified via ConvergePanel/i],
  ["'independently verify with evidence'", /independently verify with evidence/i],
  ["'AI-verified' output", /\bAI-verified\b/i],
  ["'cross-verified' assessment", /cross-verified/i],
  ["'ConvergePanel checks … against …' (implies a source check)", /ConvergePanel checks\b[^."]*\bagainst\b/i],
  ["'checks … against the source data'", /checks\b[^."]*against the source data/i],
  ["'personal verification tool'", /personal verification tool/i],
  ["'briefs rest on verified data'", /rest on verified data/i],
  // The research variant (":18525", properties = visible disagreement + documented trail) is accurate and allowed.
  ["'ConvergePanel produces those properties' where the properties include verification", /ConvergePanel produces those properties rather than (relying on a single unverified answer|letting unverified)/i],
  ["'multi-source AI assessment'", /multi-source AI assessment/i],
  ["'Multi-model AI fact-checking' as the product step", /Multi-model AI fact-checking/i],
  ["'AI fact-checking' presented as the product step", /\b(Add|Using|Should|No\. ) ?AI fact-checking\b/],
];

// "Fact-Check" as a product capability in a page title, h1, CTA or link label. Reader-directed
// headings such as "How to Fact-Check …" and audience labels ("… for Fact-Checkers") stay allowed.
const FACT_CHECK_CAPABILITY: Array<[string, RegExp]> = [
  ["title/h1/label: '… Fact-Check(ing) … with … AI'", /\b(title|h1|label):\s*"[^"]*\bFact-Check(ing)?\b[^"]*\bwith\b[^"]*\bAI\b/],
  ["h1/title starting 'Fact-Check(ing) …' for a product page", /\b(title|h1):\s*"Fact-Check(ing)? (Threat|Your Sales|Investor)/],
  ["CTA starting 'Fact-Check'", /\bcta:\s*"Fact-Check/],
];

const USE_CASES_BANNED: Array<[string, RegExp]> = [
  ["'fact-check AI answers'", /fact-check AI answers/i],
  ["'AI answer fact-checking'", /AI answer fact-checking/i],
  ["'source verification'", /source verification/i],
  ["'verify claims and sources'", /verify claims and sources/i],
  ["'Generate and verify'", /Generate and verify/i],
  ["'validate security advisories'", /validate security advisories/i],
  ["'fact-check support content'", /fact-check support content/i],
  ["'Fact-check battlecards'", /Fact-check battlecards/i],
];

describe("DH-84: no unperformed verification claims in corrected copy", () => {
  it.each(EDITED.flatMap((f) => BANNED_EVERYWHERE.map(([name, re]) => [f, name, re] as const)))(
    "%s does not contain %s",
    (file, _name, re) => {
      expect(hits(file, re)).toEqual([]);
    },
  );

  it.each(FACT_CHECK_CAPABILITY)("pSEO pages do not use %s", (_name, re) => {
    expect(hits(PSEO, re)).toEqual([]);
  });

  it.each(USE_CASES_BANNED)("use-case index does not claim %s", (_name, re) => {
    expect(hits(USE_CASES, re)).toEqual([]);
  });

  it("the /verify footer states that answers are compared, not checked against primary sources", () => {
    const text = src(VERIFY_PAGE).replace(/\s+/g, " ");
    expect(text).toContain("ConvergePanel sends your text to multiple AI models and compares their answers.");
    expect(text).toContain("It does not check them against primary sources.");
  });

  it("the video share text no longer says 'Verified'", () => {
    expect(src(VIDEO_VIEW)).toContain("`Reviewed with ConvergePanel (AI model comparison) — convergepanel.com`");
  });
});

describe("DH-84: names and URLs that the copy correction must keep", () => {
  it("feature names stay as they are", () => {
    const uc = src(USE_CASES);
    expect(uc).toContain('label: "Claim Verification"');
    expect(uc).toContain('label: "Video Verification"');
  });

  it.each([
    "threat-report-fact-checking-with-ai-models",
    "sales-battlecard-fact-check-with-ai",
    "public-program-fact-checking-with-ai",
    "support-article-fact-check-with-multiple-ai-models",
    "investor-update-fact-check-with-ai-models",
  ])("pSEO slug %s is unchanged", (slug) => {
    expect(src(PSEO)).toContain(`slug: "${slug}"`);
    expect(src(USE_CASES)).toContain(`"${slug}"`);
  });
});

describe("DH-84: the Terms still disclaim primary-source verification", () => {
  it("app/terms/page.tsx says the Service does not verify facts against primary sources", () => {
    const terms = src("app/terms/page.tsx").replace(/\s+/g, " ");
    expect(terms).toMatch(/The Service is a software tool only\./);
    expect(terms).toMatch(/it does not verify facts against primary sources on your behalf\./);
  });

  it("use-cases index does not promise a fixed five-model panel (owner wording 2026-11-30)", () => {
    const uc = readFileSync(join(process.cwd(), "app/use-cases/page.tsx"), "utf8");
    expect(uc).not.toMatch(/across five AI models/);
    expect(uc).toContain("across multiple AI models, examine where their answers agree or differ, and review the supporting sources they provide");
  });
});
