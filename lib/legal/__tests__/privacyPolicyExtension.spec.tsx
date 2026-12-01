/**
 * PR #342 round 6 (R5-F1, R5-F2): the Privacy Policy must describe the browser extension that users actually have, not
 * unpublished repository code.
 *
 * Evidence recorded with this PR: version 1.0.0 was prepared for Chrome Web Store submission (commits 2a4c098b and
 * 0eef4dcb) and sends the selection as `?source=extension&text=…`. The address-fragment hand-off (bf782d2f) was added
 * later without a version bump, so it cannot be the distributed build. RELEASED_EXTENSION_VERSION below is the version
 * the policy describes. Bumping extension/manifest.json fails this suite until the policy is reviewed for the new release.
 */
import fs from "fs";
import path from "path";
import { renderToStaticMarkup } from "react-dom/server";
import PrivacyPage from "@/app/privacy/page";

const ROOT = path.resolve(__dirname, "../../..");
const src = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const code = (rel: string) => src(rel).replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
const text = (html: string) =>
  html.replace(/<[^>]+>/g, " ").replace(/&#x27;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const privacy = text(renderToStaticMarkup(<PrivacyPage />));

const RELEASED_EXTENSION_VERSION = "1.0.0";
/** extension/manifest.json is not strict JSON (trailing comma), so fields are read by pattern. */
const manifest = src("extension/manifest.json");
const manifestVersion = manifest.match(/"version"\s*:\s*"([^"]+)"/)?.[1];

describe("the policy describes the released extension, not unpublished code (R5-F1)", () => {
  it("the version the policy describes is still the manifest version (a version bump forces a policy review)", () => {
    expect(manifestVersion).toBe(RELEASED_EXTENSION_VERSION);
    expect(privacy).toContain(`In version ${RELEASED_EXTENSION_VERSION} of the extension`);
  });
  it("discloses the URL parameter, that it reaches our servers, browser history, telemetry scrubbing and the unverified log retention", () => {
    expect(privacy).toContain(
      'the highlighted text is placed in the web address of a new convergepanel.com tab as a URL parameter ("?text="). It therefore reaches our servers as part of that address and may be saved in your browser history.'
    );
    expect(privacy).toContain("Our analytics and error monitoring remove it from the address before they record the page.");
    expect(privacy).toContain("Whether our hosting provider's request logs keep it, and for how long, is not yet verified.");
  });
  it("mentions the address fragment only as an unreleased version", () => {
    const sentences = privacy.split(/(?<=[.;])\s+/).filter((s) => /fragment/i.test(s));
    expect(sentences.length).toBeGreaterThan(0);
    for (const s of sentences) expect(s).toMatch(/has not been released/);
    expect(privacy).not.toMatch(/text is passed in the address fragment/i);
  });
  it("the website still accepts the ?text= hand-off the released extension uses, and the repo code uses the fragment", () => {
    // /verify takes `text` from the query (the released extension) or the fragment (newer code) via the scrub rules.
    expect(src("lib/privacy/urlParamRules.ts")).toMatch(/\{ path: "\/verify", param: "text", fragment: true, kind: "pending" \}/);
    expect(src("lib/privacy/urlParamRules.ts")).toMatch(/CONTENT_PARAMS: readonly string\[\] = \["text",/);
    expect(code("extension/background.js")).toMatch(/\?source=extension#text=\$\{encodeURIComponent\(selectedText\)\}/);
  });
  it("telemetry scrubbing covers ?text= before analytics and monitoring start", () => {
    expect(src("lib/privacy/preTelemetryUrlScrub.ts")).toMatch(/`\?text=`/);
    expect(code("instrumentation-client.ts")).toMatch(/scrubUrlBeforeTelemetry\(\)/);
    expect(code("components/PostHogProvider.tsx")).toMatch(/scrubUrlBeforeTelemetry\(\);\s*[\s\S]{0,400}posthog\.init\(/);
  });
});

describe("local storage persistence (R5-F2)", () => {
  it("discloses that the latest selection persists until replaced or the extension is removed", () => {
    expect(privacy).toContain(
      "This copy stays in your browser until you select new text or remove the extension; signing out of ConvergePanel or closing the browser does not clear it."
    );
    expect(privacy).not.toMatch(/temporarily stores/i);
    expect(privacy).not.toMatch(/not stored by the extension/i);
  });
  it("the extension writes the selection to chrome.storage.local and never removes or clears it", () => {
    const files = fs.readdirSync(path.join(ROOT, "extension")).filter((f) => f.endsWith(".js"));
    expect(files.length).toBeGreaterThan(0);
    const all = files.map((f) => code(path.join("extension", f))).join("\n");
    expect(all).toMatch(/chrome\.storage\.local\.set\(\{\s*selectedText/);
    expect(all).not.toMatch(/chrome\.storage\.(local|session|sync)\.(remove|clear)\(/);
    expect(manifest).toMatch(/"permissions"\s*:\s*\[[^\]]*"storage"/);
  });
});
