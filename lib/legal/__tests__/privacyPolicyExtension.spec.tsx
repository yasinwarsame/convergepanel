/**
 * PR #342 round 6 (R5-F1, R5-F2): the Privacy Policy must describe the browser extension that users actually have, not
 * unpublished repository code.
 *
 * Evidence recorded with this PR: version 1.0.0 was prepared for Chrome Web Store submission (commits 2a4c098b and
 * 0eef4dcb) and sends the selection as `?source=extension&text=…`. The address-fragment hand-off (bf782d2f) was added
 * later without a version bump, so it cannot be the distributed build. RELEASED_EXTENSION_VERSION below is the version
 * the policy describes. Bumping extension/manifest.json fails this suite until the policy is reviewed for the new release.
 */
import { execFileSync } from "child_process";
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
    expect(privacy).toContain(`In the version ${RELEASED_EXTENSION_VERSION} source code prepared in June 2026 for Chrome Web Store submission`);
  });
  it("discloses the URL parameter, that it reaches our servers, browser history, telemetry scrubbing and the unverified log retention", () => {
    expect(privacy).toContain(
      'when you use the right-click action, the highlighted text is placed in the web address of a new convergepanel.com tab as a URL parameter ("?text="). The popup\'s verify button reopens the stored copy described under "Local storage" in the same way. In both cases the text reaches our servers as part of that address and may be saved in your browser history.'
    );
    expect(privacy).toContain("Our analytics and error monitoring remove it from the address before they record the page.");
    expect(privacy).toContain("Whether our hosting provider's request logs keep it, and for how long, is not yet verified.");
  });
  it("mentions the URL fragment only as later source code whose distribution is unverified (R8-F1)", () => {
    expect(privacy).toContain(
      "Later source code, still labelled version 1.0.0, places the selected text in the URL fragment rather than the query parameter. We have not verified whether that version was distributed through the Chrome Web Store."
    );
    const sentences = privacy.split(/(?<=[.;])\s+/).filter((s) => /fragment/i.test(s));
    expect(sentences).toEqual([
      "Later source code, still labelled version 1.0.0, places the selected text in the URL fragment rather than the query parameter.",
    ]);
    expect(privacy).not.toMatch(/text is passed in the address fragment/i);
    // No unverified distribution claim in either direction.
    expect(privacy).not.toMatch(/has (not )?been released|(was|has been) (not )?(published|distributed|released)\b(?! through the Chrome Web Store\.)/i);
    expect(privacy).not.toMatch(/version (currently )?(available|published|distributed|installed)/i);
  });
  it("the later source really uses the fragment and is still labelled 1.0.0 (the evidence for that sentence)", () => {
    expect(manifestVersion).toBe("1.0.0");
    expect(code("extension/popup.js")).toMatch(/\?source=extension#text=\$\{encodeURIComponent\(text\)\}/);
    expect(code("extension/background.js")).not.toMatch(/\?source=extension&text=/);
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
  it("the June source is described with the query parameter, the later source with the fragment, and neither as the distributed package", () => {
    const sentences = privacy.split(/(?<=[.;])\s+/);
    const june = sentences.filter((s) => s.includes(`In the version ${RELEASED_EXTENSION_VERSION} source code prepared in June 2026 for Chrome Web Store submission`));
    expect(june).toHaveLength(1);
    expect(june[0]).toMatch(/URL parameter \("\?text="\)/);
    expect(june[0]).not.toMatch(/fragment|#text/i);
    for (const s of sentences.filter((x) => /fragment/i.test(x))) {
      expect(s).toMatch(/^Later source code, still labelled version 1\.0\.0,/);
      expect(s).not.toMatch(/June/);
    }
    expect(privacy).not.toMatch(/the version prepared for the Chrome Web Store\)/);
  });
});

/**
 * R7-F1/R7-F2: two June 2026 source trees are labelled version 1.0.0 for Chrome Web Store submission.
 *   2a4c098b (2026-06-04) declares a content script on <all_urls> whose file (content.js) contains only a comment.
 *   0eef4dcb (2026-06-15) removed that declaration.
 * Neither tree is evidence of the package Google distributes: no source property (for example update_url or key)
 * establishes Store publication, so the policy may describe behaviour common to both trees and must not claim the
 * extension never injects a script.
 */
const EARLY_DIR = "lib/legal/__tests__/fixtures/extension-1.0.0-2a4c098b";
const EARLY = {
  "manifest.json": { blob: "986a3da674592c2b45947747488a62d8343e9cbd", sha256: "4de1d8c79451479560764bf487c5654ed11323a04f7d8b56f50038c472f8f8a8" },
  "content.js": { blob: "60593309b19a98404faf2fc73a36be13d5ae1395", sha256: "1fadc9240ab4fb807828b67122d4c2601d10e813a6dfca9edc257b77b34bd21f" },
  "background.js": { blob: "cecab414f449973dc87028384ab7fce3386bc39e", sha256: "259ac4f25414be938e97da382d71a18d4fd1094d7936b5626914004d48b7ae10" },
  "popup.js": { blob: "5fd5b7a9842ea137e96b8caf9ecb58e7c9038d92", sha256: "a0562feb3ef8b197aef5ae68936bf5569dd3cb62477f07592ebc964a03f07e31" },
} as const;
const earlyBytes = (f: keyof typeof EARLY) => fs.readFileSync(path.join(ROOT, EARLY_DIR, `${f}.txt`));
const early = (f: keyof typeof EARLY) => earlyBytes(f).toString("utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const contentScripts = (manifestText: string) => manifestText.match(/"content_scripts"\s*:\s*\[([\s\S]*?)\]\s*\}?\s*\]/)?.[0] ?? null;

describe("both June 1.0.0 source trees (R7-F2)", () => {
  it.each(Object.entries(EARLY))("2a4c098b %s fixture is byte-identical to the blob in that commit", (f, want) => {
    const b = earlyBytes(f as keyof typeof EARLY);
    expect(gitBlobId(b)).toBe(want.blob);
    expect(crypto.createHash("sha256").update(b).digest("hex")).toBe(want.sha256);
  });
  it("both trees are version 1.0.0 with the same permissions and no source property establishing Store publication", () => {
    for (const m of [early("manifest.json"), fx("manifest.json")]) {
      expect(m.match(/"version"\s*:\s*"([^"]+)"/)?.[1]).toBe(RELEASED_EXTENSION_VERSION);
      expect(m).toMatch(/"permissions": \["contextMenus", "storage", "activeTab"\]/);
      expect(m).not.toMatch(/"(update_url|key|host_permissions)"/);
    }
  });
  it("2a4c098b declares a content script on every page; 0eef4dcb declares none", () => {
    const cs = contentScripts(early("manifest.json"));
    expect(cs).not.toBeNull();
    expect(cs).toMatch(/"matches": \["<all_urls>"\]/);
    expect(cs).toMatch(/"js": \["content\.js"\]/);
    expect(fx("manifest.json")).not.toMatch(/content_scripts/);
  });
  it("the 2a4c098b content script contains no instructions (comment only)", () => {
    const body = earlyBytes("content.js").toString("utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(body.trim()).toBe("");
  });
  it("both trees read the selection only in the right-click handler and send it as ?text=; neither reads pages or uses the network", () => {
    for (const [bg, pop] of [[early("background.js"), early("popup.js")], [fx("background.js"), fx("popup.js")]]) {
      expect(bg).toMatch(/info\.selectionText/);
      expect(bg).toMatch(/\?source=extension&text=\$\{encodeURIComponent\(selectedText\)\}/);
      expect(pop).toMatch(/\?source=extension&text=\$\{encodeURIComponent\(text\)\}/);
      const all = bg + pop;
      expect(all).not.toMatch(/#text=|fetch\(|XMLHttpRequest|sendBeacon|chrome\.(scripting|history|webNavigation|webRequest|cookies)\b|chrome\.tabs\.(onUpdated|onActivated|query|executeScript)/);
      expect(all.match(/chrome\.\w+\.\w+/g)!.filter((a) => !/^chrome\.(runtime\.onInstalled|contextMenus\.(create|onClicked)|storage\.local|tabs\.create)$/.test(a))).toEqual([]);
    }
  });
  const history = (() => {
    try {
      execFileSync("git", ["cat-file", "-e", "2a4c098b^{commit}"], { cwd: ROOT, stdio: "ignore" });
      execFileSync("git", ["cat-file", "-e", "0eef4dcb^{commit}"], { cwd: ROOT, stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  })();
  // Independent of the constants above: where git history is available (local clones), compare with the commits.
  (history ? it : it.skip)("fixtures equal the files read directly from git history", () => {
    const show = (ref: string, f: string) => execFileSync("git", ["show", `${ref}:extension/${f}`], { cwd: ROOT });
    for (const f of Object.keys(EARLY)) expect(earlyBytes(f as keyof typeof EARLY).equals(show("2a4c098b", f))).toBe(true);
    for (const f of Object.keys(FIXTURES)) expect(fixtureBytes(f as keyof typeof FIXTURES).equals(show("0eef4dcb", f))).toBe(true);
  });
});

describe("the policy's page-access statement matches both trees (R7-F1)", () => {
  it("no categorical claim that the extension never injects or loads a script", () => {
    expect(privacy).not.toMatch(/does not inject scripts?/i);
    expect(privacy).not.toMatch(/(never|not) (inject|load|run)s? (any )?(content )?scripts?/i);
    expect(privacy).not.toMatch(/No background collection/);
  });
  it("describes the verified selection behaviour and discloses the inert declared script without implying collection", () => {
    expect(privacy).toContain(
      "What the extension reads: The extension reads the text you have highlighted only when you choose its right-click action, and its popup reads only the copy stored by that action. It does not record the pages you visit and does not read or send any other page content. One June 2026 build of version 1.0.0 also declared a script to load on every page; that script contains no instructions and does not read or send anything. A later build of the same version removed it."
    );
  });
  it("never states which build the Chrome Web Store distributes", () => {
    expect(privacy).not.toMatch(/available (on|in|from) the Chrome Web Store/i);
    expect(privacy).not.toMatch(/(published|distributed|installed) (version|build)/i);
  });
});
