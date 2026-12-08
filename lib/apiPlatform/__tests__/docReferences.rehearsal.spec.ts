/**
 * REHEARSAL (ID-1): every documentation file cited by the API platform code, its tests, the CLAUDE.md
 * convention line and the API-1a reconciliation doc must exist in this tree. #326 cited
 * docs/product/api-0/secret-boundary.md, which existed only on #325, so a #326-first merge left a
 * dangling reference. Reads the real files (no copies). Each scan has a positive control.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(__dirname, "../../..");

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

const DOC_NAMES: ReadonlySet<string> = new Set(
  walk(path.join(ROOT, "docs")).filter((p) => p.endsWith(".md")).map((p) => path.basename(p)),
);

/** Repo-relative `docs/….md` paths, and bare `name.md` citations (not part of a longer path). */
function citedDocs(text: string): { paths: string[]; bare: string[] } {
  const paths = [...text.matchAll(/(?<![\w./-])(docs\/[\w./-]+\.md)/g)].map((m) => m[1]);
  const bare = [...text.matchAll(/(?<![\w./-])([a-z0-9][a-z0-9-]*\.md)\b/g)].map((m) => m[1]);
  return { paths, bare };
}

function missingIn(text: string): string[] {
  const { paths, bare } = citedDocs(text);
  return [
    ...paths.filter((p) => !existsSync(path.join(ROOT, p))),
    ...bare.filter((b) => b !== "CLAUDE.md" && !DOC_NAMES.has(b)),
  ];
}

const SOURCES = [
  ...walk(path.join(ROOT, "lib/apiPlatform")).filter((p) => /\.(ts|tsx)$/.test(p) && p !== __filename), // not its own controls
  path.join(ROOT, "docs/product/api-0/api-1a-contract-reconciliation.md"),
  path.join(ROOT, "docs/product/api-0/secret-boundary.md"),
];

describe("ID-1: no dangling documentation reference in the API platform surface", () => {
  it("every doc cited by lib/apiPlatform/**, the reconciliation doc and secret-boundary.md exists", () => {
    const bad: string[] = [];
    let cited = 0;
    for (const f of SOURCES) {
      const text = readFileSync(f, "utf8");
      const c = citedDocs(text);
      cited += c.paths.length + c.bare.length;
      for (const m of missingIn(text)) bad.push(`${path.relative(ROOT, f)} → ${m}`);
    }
    expect(bad).toEqual([]);
    expect(cited).toBeGreaterThan(10); // non-vacuous: the scan really found citations
  });

  it("the CLAUDE.md API-secret exception line cites an existing secret-boundary.md", () => {
    const line = readFileSync(path.join(ROOT, "CLAUDE.md"), "utf8").split("\n").find((l) => l.includes("API_KEY_PEPPER"));
    expect(line).toBeDefined();
    expect(citedDocs(line as string).paths).toEqual(["docs/product/api-0/api-1a-contract-reconciliation.md", "docs/product/api-0/secret-boundary.md"]);
    expect(missingIn(line as string)).toEqual([]);
  });

  it("positive control: a missing path and a missing bare name are both reported", () => {
    expect(missingIn("see docs/product/api-0/does-not-exist.md and nope-not-here.md")).toEqual([
      "docs/product/api-0/does-not-exist.md",
      "nope-not-here.md",
    ]);
    // an external evidence-repo path is not a repository citation
    expect(missingIn("ConvergePanel-Deployment-Evidence/2026-11-17-api-v1/03-quality-and-acceptance-contract.md")).toEqual([]);
  });
});
