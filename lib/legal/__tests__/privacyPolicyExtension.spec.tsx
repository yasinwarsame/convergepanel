/**
 * PR #342 round 6 (R5-F1, R5-F2): the Privacy Policy must describe the browser extension that users actually have, not
 * unpublished repository code.
 *
 * Evidence recorded with this PR: version 1.0.0 was prepared for Chrome Web Store submission (commits 2a4c098b and
 * 0eef4dcb) and sends the selection as `?source=extension&text=…`. The address-fragment hand-off (bf782d2f) was added
 * later without a version bump, so it cannot be the distributed build. RELEASED_EXTENSION_VERSION below is the version
 * the policy describes. Bumping extension/manifest.json fails this suite until the policy is reviewed for the new release.
 */
import crypto from "crypto";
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
      'when you use the right-click action, the highlighted text is placed in the web address of a new convergepanel.com tab as a URL parameter ("?text="). The popup\'s verify button reopens the stored copy described under "Local storage" in the same way. In both cases the text reaches our servers as part of that address and may be saved in your browser history.'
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
  it("discloses that only a right-click submission is stored, and that it persists until the next one or removal (R6-F1)", () => {
    expect(privacy).toContain(
      "When you use the right-click action, the extension stores that text and a timestamp in chrome.storage.local so that its popup can show and reopen it. Only your most recent right-click submission is kept. That copy remains in your browser until you next use the right-click action or remove the extension. Highlighting other text, using the popup, closing the browser, clearing your browsing history or signing out of ConvergePanel does not clear it."
    );
    expect(privacy).not.toMatch(/temporarily stores/i);
    expect(privacy).not.toMatch(/not stored by the extension/i);
    // Round-6 wording: implied that highlighting new text replaces the stored copy. Highlighting writes nothing.
    expect(privacy).not.toMatch(/until you select new text/i);
    expect(privacy).not.toMatch(/most recently selected text/i);
    // No user-facing "clear the extension's data" control is documented by Chrome, so none may be promised.
    expect(privacy).not.toMatch(/clear(ing)? the extension'?s (stored )?data/i);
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

/**
 * R6-F2: an immutable copy of the June 1.0.0 source (commit 0eef4dcb), checked in byte for byte. Each fixture's git blob id
 * equals the blob id recorded in that commit's tree, so the fixture cannot drift from the historical source without this
 * suite failing. This is evidence of the source prepared for submission, NOT of the package distributed by the Chrome Web
 * Store, whose publication status is unverified.
 */
const FIXTURE_DIR = "lib/legal/__tests__/fixtures/extension-1.0.0-0eef4dcb";
const FIXTURES = {
  "background.js": { blob: "93beb053a4ae4dd66ea92a158ebb1f687ad60133", sha256: "e5c5e9dd6bc544f4f65796118561b5bbe0c85c161173ac268f774346906624be" },
  "popup.js": { blob: "31257bd975229d883641c172bbb8ab39d3d48135", sha256: "f4a0047520a1704efd475066e8a9833f4b19711e2cc6476e8ad55c50a163f777" },
  "manifest.json": { blob: "9de52f5bf40323e9da5a4f4b7489807a0cc48d8b", sha256: "48fe9cfe458b8d08bcb250e9dfbff9cd670aaed8b9a647f6e8350a1db5c4ee95" },
} as const;
const fixtureBytes = (f: keyof typeof FIXTURES) => fs.readFileSync(path.join(ROOT, FIXTURE_DIR, `${f}.txt`));
const gitBlobId = (b: Buffer) => crypto.createHash("sha1").update(Buffer.concat([Buffer.from(`blob ${b.length}\0`), b])).digest("hex");
const fx = (f: keyof typeof FIXTURES) => fixtureBytes(f).toString("utf8").replace(/\/\*[\s\S]*?\*\//g, "");

describe("the historical 1.0.0 source (byte-exact fixture of 0eef4dcb) (R6-F2)", () => {
  it.each(Object.entries(FIXTURES))("%s is byte-identical to the blob in commit 0eef4dcb", (f, want) => {
    const b = fixtureBytes(f as keyof typeof FIXTURES);
    expect(gitBlobId(b)).toBe(want.blob);
    expect(crypto.createHash("sha256").update(b).digest("hex")).toBe(want.sha256);
  });
  it("is version 1.0.0, the version the policy describes", () => {
    expect(fx("manifest.json").match(/"version"\s*:\s*"([^"]+)"/)?.[1]).toBe(RELEASED_EXTENSION_VERSION);
  });
  it("the right-click action stores the text, then opens /verify with it as the ?text= query parameter (no fragment)", () => {
    const bg = fx("background.js");
    const handler = bg.slice(bg.indexOf("chrome.contextMenus.onClicked.addListener"));
    expect(handler).toMatch(/chrome\.storage\.local\.set\(\{\s*selectedText,\s*selectedAt: Date\.now\(\)\s*\}\)/);
    expect(handler).toMatch(/\$\{CONVERGEPANEL_VERIFY_URL\}\?source=extension&text=\$\{encodeURIComponent\(selectedText\)\}/);
    expect(bg).not.toMatch(/#text=/);
    // The only storage write is inside the right-click handler: nothing writes on highlight.
    expect(bg.match(/chrome\.storage\.\w+\.set\(/g)).toHaveLength(1);
    expect(bg.indexOf("chrome.storage.local.set(")).toBeGreaterThan(bg.indexOf("chrome.contextMenus.onClicked.addListener"));
  });
  it("the popup only reads the stored copy and resends it as ?text= (it never writes or clears storage)", () => {
    const pop = fx("popup.js");
    expect(pop).toMatch(/chrome\.storage\.local\.get\('selectedText'\)/);
    expect(pop).toMatch(/\$\{CONVERGEPANEL_VERIFY_URL\}\?source=extension&text=\$\{encodeURIComponent\(text\)\}/);
    expect(pop).not.toMatch(/chrome\.storage\.\w+\.(set|remove|clear)\(/);
    expect(pop).not.toMatch(/#text=/);
  });
  it("the policy never attributes fragment-only transmission to version 1.0.0", () => {
    const sentences = privacy.split(/(?<=[.;])\s+/);
    const v1 = sentences.filter((s) => s.includes(`version ${RELEASED_EXTENSION_VERSION}`));
    expect(v1.length).toBeGreaterThan(0);
    for (const s of v1) {
      expect(s).toMatch(/URL parameter \("\?text="\)/);
      expect(s).not.toMatch(/fragment|#text/i);
    }
  });
});
