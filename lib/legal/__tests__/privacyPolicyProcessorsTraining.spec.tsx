/**
 * PR #342 release candidate (owner directive 2026-12-01, Track B). PROPOSED, not committed.
 * Each public statement is pinned to the code that makes it true, so the policy cannot drift from Production.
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

describe("own-use training commitment", () => {
  it("states ConvergePanel does not train or fine-tune on submitted content", () => {
    expect(privacy).toContain(
      "ConvergePanel does not use the content you submit, or the results, to train or fine-tune AI models. This is our own policy. It does not describe the AI providers"
    );
  });
  it("is backed by the absence of any training or fine-tuning code path", () => {
    for (const rel of ["lib/connectors/chatgpt.ts", "lib/connectors/claude.ts", "lib/connectors/gemini.ts", "lib/connectors/grok.ts", "lib/connectors/perplexity.ts"]) {
      expect(src(rel)).not.toMatch(/fine[_-]?tun|training_file|\/v1\/files/i);
    }
  });
});

describe("provider training wording (owner ruling B: qualified only)", () => {
  it("defers provider training and retention to each provider's terms and our account settings", () => {
    expect(privacy).toContain(
      "How each provider processes and retains it, and whether it may be used for training, is governed by that provider's terms and our account settings with that provider."
    );
    expect(privacy).toContain("These providers may log and retain requests under their own policies");
  });
  it("states only the verified Gemini and X.AI facts", () => {
    expect(privacy).toContain("For Google (Gemini), we use the paid service, under which Google states that it does not use prompts to improve its products.");
    expect(privacy).toContain("For X.AI, our account is not enrolled in data sharing, and zero data retention is not enabled, so X.AI's standard 30-day retention applies.");
  });
  it("makes no categorical claim about every provider account's training setting", () => {
    expect(privacy).not.toMatch(/not opted in to any provider/i);
    expect(privacy).not.toMatch(/(all|every|none of the) (five )?(AI )?providers?[^.]*(train|opt)/i);
    expect(privacy).not.toMatch(/providers? (do|will) not (use|train)/i);
  });
});

describe("processors match the deployed integrations", () => {
  it("names Sentry with the masking that the client config enforces", () => {
    expect(privacy).toContain("all on-screen text and inputs masked");
    const client = src("instrumentation-client.ts");
    expect(client).toMatch(/maskAllText:\s*true/);
    expect(client).toMatch(/maskAllInputs:\s*true/);
    expect(client).toMatch(/networkDetailAllowUrls:\s*\[\]/);
  });
  it("names PostHog as not recording sessions, matching the provider config", () => {
    expect(privacy).toContain("it does not record your sessions");
    const ph = src("components/PostHogProvider.tsx");
    expect(ph).toMatch(/disable_session_recording:\s*true/);
    expect(ph).toMatch(/mask_all_text:\s*true/);
  });
  it("names Vercel, Resend and Microsoft 365", () => {
    expect(privacy).toMatch(/Vercel: Hosting/);
    expect(privacy).toContain("Resend sends account and service emails");
    expect(privacy).toContain("Microsoft 365 handles email you send to support");
  });
});

describe("audit and backup accuracy (D-1)", () => {
  it("does not claim audit entries are kept only for a limited period", () => {
    expect(privacy).not.toMatch(/audit entries[^.]*limited period/i);
    expect(privacy).toContain("Audit entries kept for governance and security have no automatic expiry date and are not removed by these deletions.");
    expect(privacy).not.toMatch(/audit entries[^.]*(expire|deleted after|kept for (a|up to))/i);
  });
  it("the 200-character excerpt matches the pinned audit writer", () => {
    expect(privacy).toContain("a short excerpt (up to 200 characters) of what you submitted");
    expect(src("lib/governance/auditLog.ts")).toMatch(/substring\(0,\s*200\)/);
  });
});
