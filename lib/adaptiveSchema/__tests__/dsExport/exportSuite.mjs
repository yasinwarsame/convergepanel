#!/usr/bin/env node
/**
 * Order 6 / S-E.2 (R1 correction): the export compatibility suite, in ONE child Node process (Jest cannot load the
 * ESM-only PDF renderer).
 *
 * Two bundles of the same tree:
 *   - HEAD: the tree as it is.
 *   - BASE: the tree with the five production files S-E.2 changes replaced by their exact 0249a4e5 contents
 *     (__fixtures__/base-0249a4e5/, git blob ids in its manifest.json). Every other production file is identical between
 *     0249a4e5 and the S-E.2 head, so BASE is the unchanged-main renderer, running in THIS runtime.
 * Both go through the real dispatcher (`renderAdaptiveResearchExport`: @react-pdf PDF, docx DOCX, JSON serializer).
 *
 * Because BASE renders in the same process and runtime as HEAD, the historical comparison never depends on bytes
 * captured in another environment. Each BASE record is rendered once, on the creation path: its sha256 is the stored
 * `fileHash` a re-download must reproduce, and HEAD re-downloads the stored record.
 * `--repeat` (evidence runs) renders every BASE PDF a second time to demonstrate determinism on unchanged main.
 *
 * Render provenance (R6): each bundle's identity is derived from its build, not from a name: `id` is the sha256 of the
 * bundle file esbuild wrote, and `sources` lists, from esbuild's metafile, which file was actually compiled for each of
 * the changed production paths in that bundle (working tree or vendored copy) with that file's git blob id. Every render
 * records the `id` of the module object that rendered it, so a render routed through the wrong bundle carries the wrong
 * id whatever its key says. One deliberate control render (`provenanceControl`) puts a historical record through the
 * BASE bundle, so the spec can show the provenance check rejects a wrong-bundle candidate render.
 *
 * Usage: TZ=UTC node exportSuite.mjs --out <result.json> [--bytes <dir>] [--repeat]
 */
import { build } from "esbuild";
import { createHash } from "crypto";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync } from "fs";
import { tmpdir, release } from "os";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";
import { createRequire } from "module";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../../../..");
const BASE_DIR = path.join(HERE, "__fixtures__", "base-0249a4e5");
const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};
const out = opt("--out");
if (!out) throw new Error("--out is required");
const bytesDir = opt("--bytes");
if (bytesDir) mkdirSync(bytesDir, { recursive: true });

const sha = (b) => createHash("sha256").update(b).digest("hex");
const req = createRequire(path.join(ROOT, "package.json"));
const workDir = mkdtempSync(path.join(tmpdir(), "cp-se2-suite-"));
const gitBlob = (data) => createHash("sha1").update(Buffer.concat([Buffer.from(`blob ${data.length}\0`), data])).digest("hex");
/** Build-derived identity of each imported bundle, keyed by its module object. */
const IDENTITY = new WeakMap();

/** The vendored 0249a4e5 files, by absolute production path, after checking each against its manifest hash. */
function vendoredBase() {
  const manifest = JSON.parse(readFileSync(path.join(BASE_DIR, "manifest.json"), "utf8"));
  const map = new Map();
  for (const f of manifest.files) {
    const file = path.join(BASE_DIR, f.vendored);
    if (sha(readFileSync(file)) !== f.sha256) throw new Error(`vendored base file ${f.vendored} does not match its manifest`);
    map.set(path.join(ROOT, f.path), file);
  }
  return { manifest, map };
}

async function bundle(name, entry, substitute, changedPaths) {
  const outfile = path.join(workDir, `${name}.mjs`);
  const plugin = {
    name: "se2-resolve",
    setup(b) {
      b.onResolve({ filter: /^server-only$/ }, () => ({ path: "server-only", namespace: "empty" }));
      b.onLoad({ filter: /.*/, namespace: "empty" }, () => ({ contents: "", loader: "js" }));
      if (!substitute) return;
      b.onResolve({ filter: /.*/ }, async (a) => {
        if (a.pluginData?.se2 || a.namespace === "empty" || a.path === "server-only") return undefined;
        const r = await b.resolve(a.path, { resolveDir: a.resolveDir, kind: a.kind, importer: a.importer, pluginData: { se2: true } });
        if (r.errors.length) return undefined;
        const vendored = substitute.get(r.path);
        return vendored ? { path: vendored, namespace: "base0249a4e5", pluginData: { original: r.path } } : r;
      });
      b.onLoad({ filter: /.*/, namespace: "base0249a4e5" }, (a) => ({
        contents: readFileSync(a.path, "utf8"),
        loader: a.pluginData.original.endsWith(".tsx") ? "tsx" : "ts",
        resolveDir: path.dirname(a.pluginData.original),
      }));
    },
  };
  const built = await build({
    absWorkingDir: ROOT,
    metafile: true,
    stdin: { contents: entry, resolveDir: ROOT, loader: "ts" },
    bundle: true,
    platform: "node",
    format: "esm",
    jsx: "automatic",
    outfile,
    tsconfig: path.join(ROOT, "tsconfig.json"),
    external: ["react", "react/jsx-runtime", "@react-pdf/renderer"],
    nodePaths: [path.join(ROOT, "node_modules")],
    plugins: [plugin],
    banner: { js: "import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);" },
    logLevel: "error",
  });
  const src = readFileSync(outfile, "utf8")
    .replaceAll('from "react/jsx-runtime"', `from ${JSON.stringify(pathToFileURL(req.resolve("react/jsx-runtime")).href)}`)
    .replaceAll('from "react"', `from ${JSON.stringify(pathToFileURL(req.resolve("react")).href)}`)
    .replaceAll('from "@react-pdf/renderer"', `from ${JSON.stringify(pathToFileURL(req.resolve("@react-pdf/renderer")).href)}`);
  writeFileSync(outfile, src);
  // Which file esbuild actually compiled for each changed production path, from the build's own metafile.
  const fromVendored = new Map([...(substitute ?? new Map())].map(([prod, vendored]) => [vendored, prod]));
  const sources = [];
  for (const [input, info] of Object.entries(built.metafile.inputs)) {
    const vendored = input.startsWith("base0249a4e5:");
    const file = vendored ? input.slice("base0249a4e5:".length) : path.resolve(ROOT, input);
    const prod = path.relative(ROOT, vendored ? fromVendored.get(file) ?? file : file);
    if (!changedPaths.includes(prod)) {
      if (vendored) throw new Error(`${name}: compiled an unmapped vendored file ${input}`);
      continue;
    }
    const data = readFileSync(file);
    if (data.length !== info.bytes) throw new Error(`${name}: ${input} changed size during the build`);
    sources.push({ path: prod, blob: gitBlob(data), origin: vendored ? "vendored" : "tree" });
  }
  const mod = await import(pathToFileURL(outfile).href);
  IDENTITY.set(mod, { id: sha(readFileSync(outfile)), sources: sources.sort((a, b) => a.path.localeCompare(b.path)) });
  return mod;
}

try {
  const { manifest, map } = vendoredBase();
  const entry = `
    export { exportCases, exportRecord, asStored, FORMATS } from "@/lib/adaptiveSchema/__tests__/dsExport/dsExportFixtures";
    export { renderAdaptiveResearchExport } from "@/lib/pdf/renderAdaptiveResearchPdf";
    export { docxParagraphs } from "@/lib/adaptiveSchema/__tests__/dsExport/docxText";
    export { toHistoricalReceiptLines } from "@/lib/adaptiveSchema/__tests__/dsExport/item6aReceiptFormat";
    export { withoutItem7aRecord, countItem7aRecords } from "@/lib/adaptiveSchema/__tests__/item7aHistoricalCompat";
  `;
  const changedPaths = manifest.files.map((f) => f.path);
  const head = await bundle("head", `${entry}
    export { documentViolations, strandedHeadingViolations, loneBulletViolations, emptyCardFragmentViolations, cardClosingGapViolations } from "@/lib/pdf/layoutIntegrity";
    export { LayoutCanaryDocument } from "@/lib/pdf/__fixtures__/layoutCanary";`, null, changedPaths);
  const base = await bundle("base", entry, map, changedPaths);
  const pdfjs = await import(pathToFileURL(path.join(ROOT, "node_modules/pdfjs-dist/legacy/build/pdf.mjs")).href);
  const JSZip = req("jszip");

  // ─── runtime fingerprint ──────────────────────────────────────────────
  const version = (p) => JSON.parse(readFileSync(path.join(ROOT, "node_modules", p, "package.json"), "utf8")).version;
  const deps = {};
  for (const p of ["@react-pdf/renderer", "@react-pdf/pdfkit", "@react-pdf/layout", "@react-pdf/font", "@react-pdf/textkit", "@react-pdf/render", "fontkit", "yoga-layout", "docx", "jszip", "mammoth", "pdfjs-dist", "react", "esbuild"]) deps[p] = version(p);
  const fontData = sha(readFileSync(req.resolve("@react-pdf/pdfkit")));
  const fingerprint = {
    node: process.version,
    zlib: process.versions.zlib,
    platform: process.platform,
    arch: process.arch,
    osRelease: release(),
    tz: process.env.TZ ?? null,
    deps,
    pdfkitMainSha256: fontData,
  };
  // The bytes-relevant identity: renderer packages, compression library, arch and timezone.
  const fingerprintId = sha(JSON.stringify([fingerprint.zlib, fingerprint.arch, fingerprint.tz, deps["@react-pdf/renderer"], deps["@react-pdf/pdfkit"], deps["@react-pdf/layout"], deps["@react-pdf/font"], deps["@react-pdf/textkit"], deps["@react-pdf/render"], deps.fontkit, deps["yoga-layout"], deps.docx, deps.jszip, fontData])).slice(0, 16);

  // ─── digests ──────────────────────────────────────────────────────────
  const { OPS } = pdfjs;
  const PAINT_OPS = new Set([OPS.fill, OPS.eoFill, OPS.fillStroke, OPS.eoFillStroke, OPS.closeFillStroke, OPS.closeEOFillStroke]);
  const mul = (m, n) => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
  const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
  async function readPdf(bytes) {
    const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), isEvalSupported: false, useSystemFonts: false, verbosity: 0 }).promise;
    const pages = [];
    const lines = [];
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const [, , width, height] = page.view;
      const content = await page.getTextContent();
      const items = content.items.filter((it) => typeof it.str === "string");
      lines.push(items.map((i) => i.str + (i.hasEOL ? "\n" : "")).join(""));
      const ol = await page.getOperatorList();
      let ctm = [1, 0, 0, 1, 0, 0];
      const stack = [];
      const shapes = [];
      for (let i = 0; i < ol.fnArray.length; i++) {
        const fn = ol.fnArray[i];
        const a = ol.argsArray[i];
        if (fn === OPS.save) stack.push(ctm);
        else if (fn === OPS.restore) ctm = stack.pop() ?? ctm;
        else if (fn === OPS.transform) ctm = mul(ctm, a);
        else if (fn === OPS.constructPath && PAINT_OPS.has(a[0]) && a[2] && a[2].length === 4) {
          const c = [apply(ctm, a[2][0], a[2][1]), apply(ctm, a[2][2], a[2][3]), apply(ctm, a[2][0], a[2][3]), apply(ctm, a[2][2], a[2][1])];
          shapes.push({ x0: Math.min(...c.map((q) => q[0])), x1: Math.max(...c.map((q) => q[0])), y0: Math.min(...c.map((q) => q[1])), y1: Math.max(...c.map((q) => q[1])) });
        }
      }
      pages.push({ pageNumber: p, width, height, items: items.map((it) => ({ str: it.str, x: it.transform[4], y: it.transform[5], width: it.width, height: it.height })), shapes });
    }
    await doc.cleanup?.();
    return { pages, text: lines.join("\n\f\n") };
  }
  const LAYOUT = { paddingTop: 48, paddingBottom: 56 };
  const layoutViolations = (pages) => [
    ...head.documentViolations(pages, LAYOUT, []),
    ...head.strandedHeadingViolations(pages, LAYOUT),
    ...head.loneBulletViolations(pages),
    ...head.emptyCardFragmentViolations(pages, LAYOUT),
    ...head.cardClosingGapViolations(pages, LAYOUT),
  ];
  async function docxParts(bytes) {
    const zip = await JSZip.loadAsync(bytes);
    const parts = {};
    for (const name of Object.keys(zip.files).sort()) {
      if (zip.files[name].dir) continue;
      let content = await zip.files[name].async("string");
      // Only DOCX's documented nondeterminism is neutralized: core.xml's created/modified timestamps.
      if (name === "docProps/core.xml") content = content.replace(/(<dcterms:(created|modified)[^>]*>)[^<]*(<\/dcterms:\2>)/g, "$1⟨date⟩$3");
      parts[name] = sha(content);
    }
    return parts;
  }
  const ext = { pdf: "pdf", docx: "docx", json: "json" };
  /** Rendered bytes by key, so text is extracted only where a comparison needs it. */
  const kept = new Map();
  async function render(mod, key, record, { text = false, layout = false, paragraphs = false } = {}) {
    const identity = IDENTITY.get(mod);
    if (!identity) throw new Error(`${key}: rendering module has no build identity`);
    const { bytes, sha256 } = await mod.renderAdaptiveResearchExport(record);
    if (sha256 !== sha(bytes)) throw new Error(`${key}: dispatcher sha256 does not match its bytes`);
    if (bytesDir) writeFileSync(path.join(bytesDir, `${key}.${ext[record.format]}`), bytes);
    const d = { format: record.format, sha256, length: bytes.length, bundle: identity.id };
    kept.set(key, bytes);
    if (record.format === "pdf" && (text || layout)) {
      const pdf = await readPdf(bytes);
      d.pages = pdf.pages.length;
      if (text) d.text = pdf.text;
      if (layout) d.layoutViolations = layoutViolations(pdf.pages);
    }
    if (record.format === "docx") {
      d.parts = await docxParts(bytes);
      if (paragraphs) d.paragraphs = await mod.docxParagraphs(bytes);
    }
    return d;
  }
  const stored = (mod, record, fileHash) => JSON.parse(JSON.stringify(mod.asStored({ ...record, artifactStatus: "ready", exportMetadata: { ...record.exportMetadata, fileHash } })));

  const result = { fingerprint, fingerprintId, baseManifest: manifest, bundles: { head: IDENTITY.get(head), base: IDENTITY.get(base) }, base: {}, baseRepeat: {}, baseRecords: {}, historical: {}, variants: {}, created: {}, redownload: {}, item6aReverted: { base: {}, head: {} }, item6aCreated: {}, item7aRemoved: {}, created7aStripped: {} };
  // Item 6A controlled exception (owner Option A, 2026-11-23): every record this suite compares with historical evidence
  // or goldens has its Item 6A Receipt line format (quoted, escaped criterion labels) reverted by the verified exact
  // inverse (item6aReceiptFormat.ts); every reverted line is recorded so the spec can pin the exception's scope. The real
  // new-format DS exports are rendered separately (step 5) for the layout and text checks.
  const historicalLines = (side, key, record) => {
    const reverted = [];
    const out = (side === "base" ? base : head).toHistoricalReceiptLines(record, reverted);
    if (reverted.length) result.item6aReverted[side][key] = reverted;
    return out;
  };
  const t0 = Date.now();

  // 1. Unchanged main: build the records with the 0249a4e5 builder, store them, render them (PDF twice).
  for (const c of base.exportCases()) {
    for (const format of base.FORMATS) {
      const key = `${c.name}.${format}`;
      // Item 7A (owner-authorized 2026-11-23): a record unchanged main created never holds meta.structuredOutput (the
      // fixture builder now writes it for a run with a shortfall); only that record is removed, and its scope is recorded.
      const fresh = base.exportRecord(c, format);
      const removed = [];
      const record = historicalLines("base", key, base.withoutItem7aRecord(fresh, removed));
      result.item7aRemoved[key] = { removed: removed.length, present: base.countItem7aRecords(fresh) };
      const created = await render(base, `base.${key}`, record);
      result.baseRecords[key] = stored(base, record, created.sha256);
      result.base[key] = created;
      if (format === "pdf" && args.includes("--repeat")) result.baseRepeat[key] = (await render(base, `base.${key}.repeat`, result.baseRecords[key])).sha256;
    }
  }
  result.timing = { baseMs: Date.now() - t0 };

  // 2. HEAD renders the same stored historical records.
  for (const [key, s] of Object.entries(result.baseRecords)) {
    const h = await render(head, `historical.${key}`, s);
    // Structure of both sides, only where the bytes differ (the spec then decides: a byte difference fails unless the
    // fixture is a documented nondeterministic one, and even then text and page count must match).
    if (s.format === "pdf" && h.sha256 !== result.base[key].sha256) {
      const [a, b] = [await readPdf(kept.get(`base.${key}`)), await readPdf(kept.get(`historical.${key}`))];
      Object.assign(result.base[key], { text: a.text, pages: a.pages.length });
      Object.assign(h, { text: b.text, pages: b.pages.length });
    }
    // where a DOCX differs, both sides' exact word/document.xml (the spec then requires byte equality after one
    // documented label substitution — as strict as the PDF check, and stricter than comparing part digests).
    if (s.format === "docx" && JSON.stringify(h.parts) !== JSON.stringify(result.base[key].parts)) {
      const xml = async (k) => (await JSZip.loadAsync(kept.get(k))).file("word/document.xml").async("string");
      result.base[key].documentXml = await xml(`base.${key}`);
      h.documentXml = await xml(`historical.${key}`);
    }
    result.historical[key] = h;
  }
  // Provenance control: one historical record deliberately rendered by the BASE bundle (never compared as a candidate).
  const controlKey = "ds.uncontested_choose_option.unreviewed_in_queue.pdf";
  result.provenanceControl = { key: controlKey, digest: await render(base, `control.${controlKey}`, result.baseRecords[controlKey]) };

  // 3. Invalid markers on DS records and a forged version-1 marker on non-DS records (HEAD renderer).
  const INVALID = [["null", null], ["empty", {}], ["marker-null", { dsLabelWordingVersion: null }], ["marker-string-1", { dsLabelWordingVersion: "1" }], ["marker-2", { dsLabelWordingVersion: 2 }], ["marker-true", { dsLabelWordingVersion: true }], ["array", [1]]];
  const withPresentation = (s, presentation) => ({ ...s, reportSnapshot: { ...s.reportSnapshot, presentation } });
  for (const k of ["ds.uncontested_choose_option.unreviewed_in_queue", "ds.unresolved_option_488.unreviewed_in_queue", "ds.no_recommendation_no_options.unreviewed_in_queue"])
    for (const f of k.startsWith("ds.no_recommendation") ? ["docx", "json"] : ["pdf", "docx", "json"])
      for (const [label, p] of INVALID) result.variants[`invalid.${label}.${k}.${f}`] = await render(head, `variant.${label}.${k}.${f}`, withPresentation(result.baseRecords[`${k}.${f}`], p));
  for (const k of ["nonds.comparison_matrix.unreviewed_in_queue", "nonds.financial_valuation.approved"])
    for (const f of ["pdf", "docx", "json"]) result.variants[`forged.${k}.${f}`] = await render(head, `forged.${k}.${f}`, withPresentation(result.baseRecords[`${k}.${f}`], { dsLabelWordingVersion: 1 }));

  // 4. New exports with the HEAD builder: creation render, then the stored form re-downloaded.
  for (const c of head.exportCases()) {
    for (const format of head.FORMATS) {
      const key = `${c.name}.${format}`;
      const record = historicalLines("head", key, head.exportRecord(c, format));
      const created = await render(head, `created.${key}`, record, { text: format === "pdf", layout: format === "pdf", paragraphs: format === "docx" });
      // a new non-DS DOCX that differs from unchanged main carries both sides' word/document.xml (as in step 2).
      if (format === "docx" && c.name.startsWith("nonds.") && result.base[key] && JSON.stringify(created.parts) !== JSON.stringify(result.base[key].parts)) {
        const xml = async (k) => (await JSZip.loadAsync(kept.get(k))).file("word/document.xml").async("string");
        result.base[key].documentXml ??= await xml(`base.${key}`);
        created.documentXml = await xml(`created.${key}`);
      }
      result.created[key] = created;
      result.redownload[key] = await render(head, `redownload.${key}`, stored(head, record, created.sha256));
      // Item 7A: a run carrying the per-slot record exports the structured-output section. The same record with only that
      // record removed is rendered too, so the spec can hold it to the pre-7A expectations (goldens, unchanged-main JSON).
      if (head.countItem7aRecords(record) > 0) {
        result.created7aStripped[key] = await render(head, `created7aStripped.${key}`, head.withoutItem7aRecord(record), { text: format === "pdf" });
      }
    }
  }
  // 5. Item 6A: the real new-format DS exports (no inverse), for layout, text and paragraph checks.
  for (const c of head.exportCases()) {
    if (!c.name.startsWith("ds.")) continue;
    for (const format of ["pdf", "docx"]) {
      const key = `${c.name}.${format}`;
      result.item6aCreated[key] = await render(head, `item6a.${key}`, head.exportRecord(c, format), { text: format === "pdf", layout: format === "pdf", paragraphs: format === "docx" });
    }
  }
  const { renderToBuffer } = await import(pathToFileURL(req.resolve("@react-pdf/renderer")).href);
  const React = (await import(pathToFileURL(req.resolve("react")).href)).default;
  result.canaryViolations = layoutViolations((await readPdf(await renderToBuffer(React.createElement(head.LayoutCanaryDocument)))).pages).length;
  result.timing.totalMs = Date.now() - t0;
  writeFileSync(out, JSON.stringify(result));
  process.stdout.write(`suite ${result.fingerprintId} ${Object.keys(result.base).length} base, ${Object.keys(result.created).length} created, ${result.timing.totalMs} ms\n`);
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
