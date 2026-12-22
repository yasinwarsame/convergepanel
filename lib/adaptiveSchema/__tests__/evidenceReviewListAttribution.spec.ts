/**
 * Quality INC-5 (SC-01) — no evidence_review list finding is dropped silently. All fixture text is synthetic.
 *
 * The builder is loaded twice: flag ON (the INC-5 behaviour) and flag OFF (the behaviour of main 4570b783, which the
 * `negative control` tests show failing the SC-01 requirement).
 */

import { execSync } from "child_process";
import { AttributedListItem, EvidenceReviewListField, EvidenceReviewResult, OmittedListItem } from "@/lib/adaptiveSchema/types";
import { EvidenceReviewFields } from "@/lib/adaptiveSchema/evidenceReviewAlignment";
import { getAdaptiveLimitations } from "@/lib/adaptiveSchema/commonResponseMeta";
import { ModelId, ModelResult } from "@/lib/types";

function load(enabled: boolean): {
  build: typeof import("@/lib/adaptiveSchema/evidenceReviewAlignment").buildEvidenceReviewResult;
  finalize: typeof import("@/lib/adaptiveSchema/orchestrate").finalizeAdaptiveRun;
} {
  let out: any;
  jest.isolateModules(() => {
    jest.doMock("@/lib/adaptiveSchema/evidenceReviewListAttributionRollout", () => ({ EVIDENCE_REVIEW_LIST_ATTRIBUTION_ENABLED: enabled }));
    out = {
      build: require("@/lib/adaptiveSchema/evidenceReviewAlignment").buildEvidenceReviewResult,
      finalize: require("@/lib/adaptiveSchema/orchestrate").finalizeAdaptiveRun,
    };
  });
  return out;
}
const on = load(true);
const off = load(false);

const LIST_FIELDS: EvidenceReviewListField[] = ["redFlags", "strengths", "applicabilityCaveats", "recommendedChecks"];
const CAPS = { redFlags: 5, strengths: 5, applicabilityCaveats: 3, recommendedChecks: 3 };
const MODELS = ["chatgpt", "claude", "grok", "perplexity", "gemini"] as ModelId[];

type Panel = { modelId: ModelId; fields: EvidenceReviewFields }[];
function panel(lists: Partial<Pick<EvidenceReviewFields, EvidenceReviewListField>>[]): Panel {
  return lists.map((l, i) => ({
    modelId: MODELS[i],
    fields: { overallAssessment: "", dimensions: [], redFlags: [], strengths: [], applicabilityCaveats: [], recommendedChecks: [], sources: [], ...l },
  }));
}

/** Every (model, field, text) a model wrote that the result neither shows nor records under that model. */
function unaccounted(input: Panel, r: EvidenceReviewResult): string[] {
  return input.flatMap(({ modelId, fields }) =>
    LIST_FIELDS.flatMap((field) =>
      fields[field]
        .filter((t) => t.trim())
        .filter((t) => {
          const shown = r[field].includes(t.trim()) && !!r.listAttribution?.[field].some((i) => i.text === t.trim() && i.modelIds.includes(modelId));
          const recorded = !!r.omittedListItems?.some((i) => i.textRef.field === field && i.text === t.trim() && i.modelIds.includes(modelId));
          return !shown && !recorded;
        })
        .map((t) => `${modelId}/${field}/${t}`)
    )
  );
}

/** Unrelated words, so no two generated flags are near-duplicates unless intended. */
const WORDS = "amber basil cedar delta ember fjord grove heron indigo jasper kelp lilac maple nectar onyx pearl quartz raven sable tulip umber velvet willow xenon yarrow zephyr acorn birch comet dune eagle fern glade hazel iris juniper koala lotus mango nutmeg olive poppy quill reef sage thyme urchin violet wheat yucca zinnia anchor beacon canyon dagger engine falcon garnet harbor island jungle kernel lantern marble needle orchid pepper quiver ribbon saddle timber unicorn".split(" ");
const distinctText = (i: number) => [0, 1, 2].map((k) => WORDS[(i * 3 + k) % WORDS.length]).join(" ");

/** F-ER1: 5 models x 5 red flags; only model 4 raises the flag naming two ids; two flags are shared near-duplicates. */
const MINORITY = "Entries TEST-11 and TEST-26 contradict each other";
function fEr1(minority = MINORITY): Panel {
  let n = 0;
  return panel(
    MODELS.map((_, m) => ({
      redFlags: [
        m % 2 ? "No control group was used" : "There was no control group",
        ...Array.from({ length: m === 3 ? 3 : 4 }, () => distinctText(n++)),
        ...(m === 3 ? [minority] : []),
      ],
    }))
  );
}

describe("SC-01.1 — a single-model finding is kept with its attribution", () => {
  it("flag on: model 4's flag naming two ids is shown and attributed to that model only", () => {
    const r = on.build(fEr1(), 5);
    expect(r.redFlags).toContain(MINORITY);
    expect(r.listAttribution!.redFlags.find((i) => i.text === MINORITY)!.modelIds).toEqual(["perplexity"]);
  });

  it("flag on: a single-model flag with no number or id is recorded beyond the cap, with model, position and reason", () => {
    const text = "Undisclosed sponsorship of the assessor";
    const r = on.build(fEr1(text), 5);
    expect(r.redFlags).not.toContain(text);
    expect(r.omittedListItems).toContainEqual({
      text,
      modelIds: ["perplexity"],
      textRef: { field: "redFlags", modelId: "perplexity", itemIndex: 4 },
      reason: "display_cap",
    });
  });

  it("negative control: with the flag off (= main) the same flag is in no output field", () => {
    const r = off.build(fEr1(), 5);
    expect(JSON.stringify(r)).not.toContain("TEST-11");
    expect(unaccounted(fEr1(), r).length).toBeGreaterThan(0);
  });
});

describe("no silent omission", () => {
  it("accounts for every item of every list field, and shows no more than each cap", () => {
    let n = 0;
    const input = panel(MODELS.map(() => Object.fromEntries(LIST_FIELDS.map((f) => [f, Array.from({ length: CAPS[f] }, () => distinctText(n++ % 24))]))));
    const r = on.build(input, 5);
    expect(unaccounted(input, r)).toEqual([]);
    for (const f of LIST_FIELDS) {
      expect(r[f]).toHaveLength(CAPS[f]);
      expect(r.omittedListItems!.some((i) => i.textRef.field === f && i.reason === "display_cap")).toBe(true);
    }
  });

  it("property: over 400 random panels nothing is unaccounted for, no text is invented and attribution is exact", () => {
    // mulberry32, fixed seed.
    let seed = 7;
    const rnd = (k: number) => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % k;
    };
    let capped = 0;
    let merged = 0;
    for (let run = 0; run < 400; run++) {
      const item = () => {
        const base = distinctText(rnd(12));
        return [base, `${base} again`, `  ${base} `, `${base} ${rnd(30)}`, "", "数据不足"][rnd(6)];
      };
      const input = panel(MODELS.slice(0, 1 + rnd(5)).map(() => Object.fromEntries(LIST_FIELDS.map((f) => [f, Array.from({ length: rnd(6) }, item)]))));
      const r = on.build(input, 5);
      expect(unaccounted(input, r)).toEqual([]);
      for (const f of LIST_FIELDS) {
        expect(r.listAttribution![f].map((i) => i.text)).toEqual(r[f]);
        expect(r[f].length).toBeLessThanOrEqual(CAPS[f]);
      }
      const all: (AttributedListItem | OmittedListItem)[] = [...LIST_FIELDS.flatMap((f) => r.listAttribution![f]), ...r.omittedListItems!];
      for (const { text, modelIds, textRef } of all) {
        const source = input.find((p) => p.modelId === textRef.modelId)!.fields[textRef.field][textRef.itemIndex];
        expect(source.trim()).toBe(text);
        expect(modelIds).toContain(textRef.modelId);
        expect(new Set(modelIds).size).toBe(modelIds.length);
      }
      // On every record, shown or not, modelIds is exactly the models that wrote that text; the others are kept apart.
      for (const i of all) {
        const wrote = (p: Panel[number]) => p.fields[i.textRef.field].some((t) => t.trim() === i.text);
        expect(i.modelIds).toEqual(input.filter(wrote).map((p) => p.modelId));
        const others = new Set(r.omittedListItems!.flatMap((o) => (o.reason === "near_duplicate" && JSON.stringify(o.duplicateOf) === JSON.stringify(i.textRef) ? o.modelIds : [])));
        expect(i.similarWordingModelIds ?? []).toEqual(MODELS.filter((m) => others.has(m) && !i.modelIds.includes(m)));
        expect(i.similarWordingModelIds).not.toEqual([]);
      }
      // A near-duplicate wording names exactly the models that wrote that wording.
      for (const o of r.omittedListItems!) {
        if (o.reason === "display_cap") capped++;
        else {
          merged++;
          const writers = input.filter((p) => p.fields[o.textRef.field].some((t) => t.trim() === o.text)).map((p) => p.modelId);
          expect(o.modelIds).toEqual(writers);
          expect(all.some((i) => JSON.stringify(i.textRef) === JSON.stringify(o.duplicateOf))).toBe(true);
        }
      }
    }
    expect(capped).toBeGreaterThan(100);
    expect(merged).toBeGreaterThan(100);
  });
});

describe("SC-01.3 — merging and ranking", () => {
  it("near-duplicates still merge; the other wording stays recorded under its own model", () => {
    const r = on.build(panel([{ redFlags: ["No control group was used"] }, { redFlags: ["There was no control group"] }]));
    expect(r.redFlags).toEqual(["There was no control group"]);
    expect(r.listAttribution!.redFlags[0]).toEqual({
      text: "There was no control group",
      modelIds: ["claude"],
      similarWordingModelIds: ["chatgpt"],
      textRef: { field: "redFlags", modelId: "claude", itemIndex: 0 },
    });
    expect(r.omittedListItems).toEqual([
      {
        text: "No control group was used",
        modelIds: ["chatgpt"],
        textRef: { field: "redFlags", modelId: "chatgpt", itemIndex: 0 },
        reason: "near_duplicate",
        duplicateOf: { field: "redFlags", modelId: "claude", itemIndex: 0 },
      },
    ]);
  });

  it("identical text from two models is one item with both models and leaves no omission record", () => {
    const r = on.build(panel([{ strengths: ["数据公开"] }, { strengths: ["数据公开"] }]));
    expect(r.listAttribution!.strengths).toEqual([{ text: "数据公开", modelIds: ["chatgpt", "claude"], textRef: { field: "strengths", modelId: "chatgpt", itemIndex: 0 } }]);
    expect(r.omittedListItems).toEqual([]);
  });

  it("ranks by distinct models, so one model repeating itself cannot outrank two models", () => {
    const r = on.build(panel([{ redFlags: ["No control group was used", "There was no control group", "No control group at all"] }, { redFlags: ["Small sample drawn"] }, { redFlags: ["Small sample drawn"] }]));
    expect(r.redFlags[0]).toBe("Small sample drawn");
  });

  it("ranks by the models in the group, as before the attribution fix (INC-9 owns any change)", () => {
    const r = on.build(panel([{ redFlags: ["Small sample drawn", "No control group was used"] }, { redFlags: ["There was no control group"] }]));
    expect(r.redFlags).toEqual(["There was no control group", "Small sample drawn"]);
  });

  it("among equal support, a finding naming a number or id comes first, then first-seen order", () => {
    const r = on.build(panel([{ redFlags: ["amber basil", "cedar delta", "ember 12% fjord"] }]));
    expect(r.redFlags).toEqual(["ember 12% fjord", "amber basil", "cedar delta"]);
  });
});

describe("a model is never credited with a text it did not write (review R1, F1)", () => {
  const shownFor = (a: string, b: string) => on.build(panel([{ redFlags: [a] }, { redFlags: [b] }]), 2);

  it.each([
    ["the opposite statement", "Conflict of interest was disclosed by the authors", "Conflict of interest was not disclosed by the authors"],
    ["another number", "Sample size of 120 patients is too small", "Sample size of 1200 patients is too small"],
  ])("%s: the shown text names its writer only, and the other text is recorded under its own writer", (_name, a, b) => {
    const r = shownFor(a, b);
    // Grouping itself is unchanged until INC-9: one text is shown for both.
    expect(r.redFlags).toEqual([b]);
    expect(r.listAttribution!.redFlags).toEqual([{ text: b, modelIds: ["claude"], similarWordingModelIds: ["chatgpt"], textRef: { field: "redFlags", modelId: "claude", itemIndex: 0 } }]);
    expect(r.omittedListItems).toEqual([
      { text: a, modelIds: ["chatgpt"], textRef: { field: "redFlags", modelId: "chatgpt", itemIndex: 0 }, reason: "near_duplicate", duplicateOf: { field: "redFlags", modelId: "claude", itemIndex: 0 } },
    ]);
    expect(getAdaptiveLimitations("evidence_review", r)[0]).toBe("2 differently worded credibility red flags were identified, in 1 group of similar wording.");
  });

  it("five findings from one model that differ only by id are not reported as one red flag", () => {
    const flags = ["TEST-11", "TEST-26", "TEST-31", "TEST-42", "TEST-55"].map((id) => `${id} lacks owner`);
    const r = on.build(panel([{ redFlags: flags }]), 1);
    expect(r.redFlags).toEqual([flags[0]]);
    expect(r.listAttribution!.redFlags[0]).toEqual({ text: flags[0], modelIds: ["chatgpt"], textRef: { field: "redFlags", modelId: "chatgpt", itemIndex: 0 } });
    expect(getAdaptiveLimitations("evidence_review", r)).toEqual([
      "5 differently worded credibility red flags were identified, in 1 group of similar wording.",
      "Further items are recorded with the models that wrote them but are not listed in this report (red flags: 4).",
      "4 of these were grouped with another item because the wording is similar. Similar wording can still mean something different, or the opposite.",
    ]);
  });

  it("the same rule holds for a group beyond the display limit", () => {
    const filler = Array.from({ length: 5 }, (_, i) => distinctText(i));
    const both = (extra: string) => ({ redFlags: [...filler, extra] });
    const r = on.build(panel([both("Conflict of interest was disclosed by the authors"), both("Conflict of interest was not disclosed by the authors")]), 2);
    expect(r.omittedListItems!.find((i) => i.reason === "display_cap")).toEqual({
      text: "Conflict of interest was not disclosed by the authors",
      modelIds: ["claude"],
      similarWordingModelIds: ["chatgpt"],
      textRef: { field: "redFlags", modelId: "claude", itemIndex: 5 },
      reason: "display_cap",
    });
  });

  it("a model that wrote both wordings is a writer, not also a similar-wording model", () => {
    const r = on.build(panel([{ redFlags: ["No control group was used", "There was no control group"] }, { redFlags: ["There was no control group"] }]), 2);
    expect(r.listAttribution!.redFlags[0].modelIds).toEqual(["chatgpt", "claude"]);
    expect("similarWordingModelIds" in r.listAttribution!.redFlags[0]).toBe(false);
  });
});

const GROUPED_ONE = "1 of these was grouped with another item because the wording is similar. Similar wording can still mean something different, or the opposite.";

describe("the omission is disclosed, not only stored", () => {
  it("the report limitations count every distinct red flag and say which lists are shortened", () => {
    const r = on.build(fEr1(), 5);
    const hidden = r.omittedListItems!.filter((i) => i.reason === "display_cap").length;
    expect(hidden).toBeGreaterThan(0);
    expect(getAdaptiveLimitations("evidence_review", r)).toEqual([
      `${6 + hidden} differently worded credibility red flags were identified, in ${5 + hidden} groups of similar wording.`,
      `Further items are recorded with the models that wrote them but are not listed in this report (red flags: ${1 + hidden}).`,
      GROUPED_ONE,
    ]);
  });

  it("a grouped wording is disclosed as grouped, and the group count is not given as the number of findings", () => {
    const r = on.build(panel([{ redFlags: ["No control group was used"] }, { redFlags: ["There was no control group"] }]));
    expect(getAdaptiveLimitations("evidence_review", r)).toEqual([
      "2 differently worded credibility red flags were identified, in 1 group of similar wording.",
      "Further items are recorded with the models that wrote them but are not listed in this report (red flags: 1).",
      GROUPED_ONE,
    ]);
  });

  it("a record without the omission list keeps its earlier limitations", () => {
    expect(getAdaptiveLimitations("evidence_review", off.build(fEr1(), 5))).toEqual(["5 credibility red flags were identified."]);
  });
});

describe("items beyond one model's own list limit (per_model_cap)", () => {
  const { SCHEMA_REGISTRY } = require("@/lib/adaptiveSchema/schemaRegistry");
  const { validateAdaptiveResponse } = require("@/lib/adaptiveSchema/validator");
  const { mergeAdaptiveRetry } = require("@/lib/adaptiveSchema/retryCorrection");
  const { CUT_ITEM_LIMITS } = require("@/lib/adaptiveSchema/evidenceReviewListAttribution");
  const { estimateDocumentSize, MAX_TOTAL_DOC_SIZE } = require("@/lib/panel/sanitizeText");
  const classification: any = { queryType: "evidence_review", riskLevel: "professional", rationale: "synthetic", domain: "test", answerShape: "evidence_review_view", confidence: 0.9 };
  const run = (input: Panel, which = on) =>
    which.finalize(
      SCHEMA_REGISTRY.evidence_review,
      input.map(({ modelId, fields }) => ({ modelId, status: "ok", rawText: JSON.stringify({ ...fields, overallAssessment: "Weak." }), latencyMs: 1 }) as ModelResult),
      "q",
      undefined,
      classification
    );
  const seven = [0, 1, 2, 3, 4, 5].map(distinctText).concat("Entry TEST-26 has no owner");

  it("the 6th and 7th red flags of one model are recorded with text, model, position and reason", async () => {
    const r = (await run(panel([{ redFlags: seven }]))).evidenceReview!;
    expect(r.redFlags).toEqual(seven.slice(0, 5));
    expect(r.omittedListItems).toEqual([5, 6].map((itemIndex) => ({ text: seven[itemIndex], modelIds: ["chatgpt"], textRef: { field: "redFlags", modelId: "chatgpt", itemIndex }, reason: "per_model_cap" })));
    expect("unrecordedListItems" in r).toBe(false);
  });

  it("every list field is covered, and nothing over any limit is unaccounted for", async () => {
    let n = 0;
    const input = panel(MODELS.map(() => Object.fromEntries(LIST_FIELDS.map((f) => [f, Array.from({ length: CAPS[f] + 2 }, () => distinctText(n++))]))));
    const r = (await run(input)).evidenceReview!;
    expect(unaccounted(input, r)).toEqual([]);
    for (const f of LIST_FIELDS) expect(r.omittedListItems!.filter((i) => i.reason === "per_model_cap" && i.textRef.field === f)).toHaveLength(10);
  });

  it("they are counted and disclosed like display_cap items; the same text again is not a further item", async () => {
    const input = panel([{ redFlags: seven }, { redFlags: [distinctText(7), distinctText(8), distinctText(9), distinctText(10), distinctText(11), seven[0]] }]);
    const output = await run(input);
    const r = output.evidenceReview!;
    expect(r.omittedListItems!.find((i) => i.textRef.modelId === "claude" && i.textRef.itemIndex === 5)).toEqual({
      text: seven[0],
      modelIds: ["claude"],
      textRef: { field: "redFlags", modelId: "claude", itemIndex: 5 },
      reason: "per_model_cap",
      duplicateOf: { field: "redFlags", modelId: "chatgpt", itemIndex: 0 },
    });
    expect((output.persistedOutput as any).meta.limitations).toEqual(
      expect.arrayContaining([
        "12 credibility red flags were identified.",
        "Further items are recorded with the models that wrote them but are not listed in this report (red flags: 7).",
      ])
    );
    expect((output.persistedOutput as any).meta.limitations.join()).not.toContain("grouped with");
  });

  it("a cut item similar to a shown one is credited to its own model only and disclosed as grouped", async () => {
    const [a, b] = ["Conflict of interest was not disclosed by the authors", "Conflict of interest was disclosed by the authors"];
    const output = await run(panel([{ redFlags: [a] }, { redFlags: [...[1, 2, 3, 4, 5].map(distinctText), b] }]));
    const r = output.evidenceReview!;
    expect([...r.listAttribution!.redFlags, ...r.omittedListItems!].find((i) => i.text === a)!.modelIds).toEqual(["chatgpt"]);
    expect(r.omittedListItems!.find((i) => i.text === b)).toMatchObject({ modelIds: ["claude"], reason: "per_model_cap", duplicateOf: { modelId: "chatgpt", itemIndex: 0 } });
    expect((output.persistedOutput as any).meta.limitations).toEqual(
      expect.arrayContaining(["7 differently worded credibility red flags were identified, in 6 groups of similar wording.", GROUPED_ONE])
    );
  });

  it("shortened texts make the red-flag count a minimum", async () => {
    const long = `${distinctText(3)} ${"x".repeat(1200)}`;
    const output = await run(panel([{ redFlags: [...[4, 5, 6, 7, 8].map(distinctText), long] }]));
    expect((output.persistedOutput as any).meta.limitations).toContain("At least 6 credibility red flags were identified.");
  });

  it("per-model results, shown lists and structured-output counts are identical with the flag on and off", async () => {
    const input = panel([{ redFlags: seven, strengths: seven }, { recommendedChecks: seven }]);
    const [a, b] = [await run(input, on), await run(input, off)];
    expect(JSON.stringify(a.adaptiveResults)).toBe(JSON.stringify(b.adaptiveResults));
    expect((a.persistedOutput as any).meta.structuredOutput).toEqual((b.persistedOutput as any).meta.structuredOutput);
    expect(JSON.stringify(b)).not.toMatch(/cutItems|omittedListItems|per_model_cap/);
    expect(JSON.stringify(a)).not.toContain("cutItems");
  });

  it("the validator keeps cut items only when asked, and only for the named fields", () => {
    const raw = JSON.stringify({ ...panel([{ redFlags: seven, strengths: seven }])[0].fields });
    const plain = validateAdaptiveResponse("grok", SCHEMA_REGISTRY.evidence_review, raw, { silent: true });
    const { cutItems, ...rest } = validateAdaptiveResponse("grok", SCHEMA_REGISTRY.evidence_review, raw, { silent: true, keepCutItemsOf: ["redFlags"] });
    expect("cutItems" in plain).toBe(false);
    expect(rest).toEqual(plain);
    expect(cutItems).toEqual({ redFlags: seven.slice(5) });
  });

  it("only evidence_review with the flag on asks the validator to keep cut items", () => {
    const asked = (enabled: boolean) => {
      let options: any;
      jest.isolateModules(() => {
        jest.doMock("@/lib/adaptiveSchema/evidenceReviewListAttributionRollout", () => ({ EVIDENCE_REVIEW_LIST_ATTRIBUTION_ENABLED: enabled }));
        options = require("@/lib/adaptiveSchema/evidenceReviewAlignment").evidenceReviewValidationOptions;
      });
      return Object.keys(SCHEMA_REGISTRY).filter((id) => options(id) !== undefined);
    };
    expect(asked(true)).toEqual(["evidence_review"]);
    expect(asked(false)).toEqual([]);
  });

  it("after a partial retry, cut items follow the attempt their field came from", () => {
    const opts = { silent: true, keepCutItemsOf: LIST_FIELDS };
    const base = panel([{}])[0].fields;
    const retrySeven = seven.map((t) => `retry ${t}`);
    const first = validateAdaptiveResponse("grok", SCHEMA_REGISTRY.evidence_review, JSON.stringify({ ...base, redFlags: seven, strengths: "not a list" }), opts);
    const retried = validateAdaptiveResponse("grok", SCHEMA_REGISTRY.evidence_review, JSON.stringify({ ...base, redFlags: retrySeven, strengths: retrySeven }), opts);
    const { result, outcome } = mergeAdaptiveRetry(first, retried);
    expect(outcome).toBe("adopted_partial");
    expect(result.cutItems).toEqual({ redFlags: seven.slice(5), strengths: retrySeven.slice(5) });
  });

  it("a hostile response is bounded, every bound is recorded explicitly, and the record stays storable", async () => {
    const huge = Array.from({ length: 400 }, (_, i) => `${"\u0001<script>\u{1F600}".repeat(400)} ${i}`);
    const input = panel(MODELS.map(() => Object.fromEntries(LIST_FIELDS.map((f) => [f, [...Array.from({ length: CAPS[f] }, (_, i) => distinctText(i)), ...huge]]))));
    const output = await run(input);
    const r = output.evidenceReview!;
    const cut = r.omittedListItems!.filter((i) => i.reason === "per_model_cap");
    for (const m of MODELS) {
      const mine = cut.filter((i) => i.textRef.modelId === m);
      expect(mine.length).toBeGreaterThan(0);
      expect(mine.reduce((n, i) => n + i.text.length, 0)).toBeLessThanOrEqual(CUT_ITEM_LIMITS.charsPerModel);
      const unrecorded = r.unrecordedListItems!.filter((u) => u.modelId === m).reduce((n, u) => n + u.count, 0);
      expect(mine.length + unrecorded).toBe(4 * 400);
    }
    for (const i of cut) {
      expect(i.text.length).toBeLessThanOrEqual(CUT_ITEM_LIMITS.charsPerItem);
      expect(i.originalLength).toBeGreaterThan(i.text.length);
      expect(Buffer.from(i.text, "utf8").toString("utf8")).toBe(i.text); // no split surrogate pair
    }
    const limitations: string[] = (output.persistedOutput as any).meta.limitations;
    expect(limitations.some((l) => /^At least \d+ (differently worded )?credibility red flags/.test(l))).toBe(true);
    expect(limitations.some((l) => l.startsWith("Some items were counted but not recorded") && l.includes("red flags: "))).toBe(true);
    expect(estimateDocumentSize(output.persistedOutput)).toBeLessThan(MAX_TOTAL_DOC_SIZE / 2);
  });

  it("many short items stop at the per-list item bound and the rest are counted", async () => {
    const output = await run(panel([{ redFlags: Array.from({ length: 60 }, (_, i) => `flag${i}x`) }]));
    const r = output.evidenceReview!;
    expect((output.persistedOutput as any).meta.limitations[0]).toMatch(/^At least /);
    expect(r.omittedListItems!.filter((i) => i.reason === "per_model_cap")).toHaveLength(CUT_ITEM_LIMITS.itemsPerList);
    expect(r.unrecordedListItems).toEqual([{ field: "redFlags", modelId: "chatgpt", count: 60 - 5 - CUT_ITEM_LIMITS.itemsPerList }]);
  });

  it("the export snapshot, JSON export schema input and record parser carry the record unchanged", async () => {
    const { buildExportSnapshot } = require("@/lib/adaptiveSchema/exportSnapshot");
    const { parsePersistedAdaptiveOutput } = require("@/lib/adaptiveSchema/persistedOutput");
    const persisted: any = (await run(panel([{ redFlags: seven }]))).persistedOutput!;
    const parsed = parsePersistedAdaptiveOutput(JSON.parse(JSON.stringify(persisted)));
    expect(parsed.ok).toBe(true);
    const { reportSnapshot } = buildExportSnapshot({ question: "q", selectedModels: ["chatgpt"], runDocument: null, milestone2: { output: parsed.output } });
    expect(reportSnapshot.milestone2.result).toEqual(persisted.result);
    expect(reportSnapshot.milestone2.result.omittedListItems).toHaveLength(2);
  });
});

describe("flag boundary and compatibility", () => {
  const without = ({ listAttribution, omittedListItems, redFlags, strengths, applicabilityCaveats, recommendedChecks, ...rest }: EvidenceReviewResult) => rest;

  it("the shipped flag is off, and off adds no key", () => {
    expect(jest.requireActual("@/lib/adaptiveSchema/evidenceReviewListAttributionRollout").EVIDENCE_REVIEW_LIST_ATTRIBUTION_ENABLED).toBe(false);
    const r = off.build(fEr1(), 5);
    expect("listAttribution" in r || "omittedListItems" in r).toBe(false);
  });

  it("the flag changes only the four lists and the two new fields", () => {
    const input = fEr1();
    input[0].fields.dimensions = [{ id: "a", dimension: "Methodology", assessment: "x", strength: "weak" }];
    input[0].fields.overallAssessment = "Weak overall.";
    expect(without(on.build(input, 5))).toEqual(without(off.build(input, 5)));
  });

  it("end to end: the persisted envelope carries the record, stamped and free of undefined values (Firestore rejects them)", async () => {
    const { SCHEMA_REGISTRY } = require("@/lib/adaptiveSchema/schemaRegistry");
    const { parsePersistedAdaptiveOutput } = require("@/lib/adaptiveSchema/persistedOutput");
    const input = fEr1();
    const results: ModelResult[] = input.map(({ modelId, fields }) => ({ modelId, status: "ok", rawText: JSON.stringify({ ...fields, overallAssessment: "Weak." }), latencyMs: 1 }));
    const classification: any = { queryType: "evidence_review", riskLevel: "professional", rationale: "synthetic", domain: "test", answerShape: "evidence_review_view", confidence: 0.9 };
    const output = await on.finalize(SCHEMA_REGISTRY.evidence_review, results, "q", undefined, classification);
    const persisted: any = output.persistedOutput!;
    expect(persisted.analysisVersion).toBe(1);
    expect(unaccounted(input, persisted.result)).toEqual([]);
    expect(JSON.parse(JSON.stringify(persisted))).toEqual(persisted);
    const noUndefined = (v: unknown): boolean => v !== undefined && (v === null || typeof v !== "object" || Object.values(v as object).every(noUndefined));
    expect(noUndefined(persisted.result)).toBe(true);
    const parsed = parsePersistedAdaptiveOutput(persisted);
    expect(parsed.ok).toBe(true);
    expect(parsed.output.result.omittedListItems).toEqual(output.evidenceReview!.omittedListItems);
  });

  it("only evidence_review reads the flag, so no other user of the shared list helpers can change", () => {
    const readers = execSync("git grep -l 'evidenceReviewListAttribution' -- 'lib/**/*.ts' 'components/**/*.tsx' 'app/**/*.ts' ':!*__tests__*'", { encoding: "utf8" }).trim().split("\n");
    expect(readers).toEqual(["lib/adaptiveSchema/evidenceReviewAlignment.ts"]);
  });
});
