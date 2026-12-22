/**
 * Quality INC-5 (SC-01) — model-attributed aggregation of evidence_review's four list fields (redFlags, strengths,
 * applicabilityCaveats, recommendedChecks) with a recorded overflow.
 *
 * The earlier path (dedupeTextList) pools the lists with no model attribution, ranks by variant count and cuts at the
 * cap, so a finding raised by one model can vanish with no trace. Here nothing a model wrote is lost: every non-blank
 * item is either shown, with the models that wrote that text, or recorded in `omittedListItems` with its text, models and
 * reason. The cap is a DISPLAY limit only ("display_cap"); it never decides what the analysis keeps.
 *
 * Grouping is by similar wording, not by meaning, so one group can hold different or even opposite statements. A model is
 * therefore never credited with a text it did not write (`similarWordingModelIds` lists the group's other models).
 * It uses the same near-duplicate rule and thresholds as before (semantic grouping and a numbers/entities veto
 * are INC-9). This module only consumes textSimilarity.ts's primitives, so the shared list helpers and their other
 * consumers are untouched.
 */

import { ModelId } from "@/lib/types";
import { AttributedListItem, EvidenceReviewListField, ListItemTextRef, OmittedListItem, UnrecordedListItems } from "./types";
import { textsAreNearDuplicates, UnionFind } from "./textSimilarity";

export interface ListAggregationOptions {
  levenshteinMaxRatio: number;
  tokenOverlapMin: number;
  /** How many items the visible list shows. */
  cap: number;
}

interface RawItem {
  text: string;
  modelId: ModelId;
  ref: ListItemTextRef;
}

/** Deterministic materiality marker: the text names a number or a numbered identifier ("TEST-11", "12%"). Ranking tie-break only; never a filter. */
function namesNumberOrIdentifier(text: string): boolean {
  return /\p{Nd}/u.test(text);
}

const distinctModels = (items: RawItem[]): ModelId[] => Array.from(new Set(items.map((i) => i.modelId)));

/**
 * Aggregates one list field. Rank: distinct models in the group (a model repeating itself adds nothing; as grouping is by wording, this is not a count of agreeing models), then the materiality
 * marker, then first-seen order. Deterministic, never throws. Blank strings carry no finding and are ignored.
 */
export function aggregateAttributedList(
  field: EvidenceReviewListField,
  perModel: { modelId: ModelId; items: string[] }[],
  opts: ListAggregationOptions
): { visible: AttributedListItem[]; omitted: OmittedListItem[] } {
  const raw: RawItem[] = perModel.flatMap(({ modelId, items }) =>
    items.flatMap((text, itemIndex) => (text.trim() ? [{ text: text.trim(), modelId, ref: { field, modelId, itemIndex } }] : []))
  );

  const uf = new UnionFind(raw.length);
  for (let i = 0; i < raw.length; i++) {
    for (let j = i + 1; j < raw.length; j++) {
      // Exact equality is checked first: textsAreNearDuplicates never matches text that normalizes to nothing (e.g. non-Latin scripts).
      if (raw[i].text === raw[j].text || textsAreNearDuplicates(raw[i].text, raw[j].text, opts)) uf.union(i, j);
    }
  }
  const byRoot = new Map<number, RawItem[]>();
  raw.forEach((item, i) => {
    const root = uf.find(i);
    byRoot.set(root, [...(byRoot.get(root) ?? []), item]);
  });

  const groups = Array.from(byRoot.values()).map((members, firstSeen) => ({
    members,
    firstSeen,
    groupModelIds: distinctModels(members),
    marked: members.some((m) => namesNumberOrIdentifier(m.text)),
    // The longest wording represents the group, as in mergeAndRankTextItems.
    representative: members.reduce((longest, m) => (m.text.length > longest.text.length ? m : longest)),
  }));
  groups.sort((a, b) => b.groupModelIds.length - a.groupModelIds.length || Number(b.marked) - Number(a.marked) || a.firstSeen - b.firstSeen);

  const visible: AttributedListItem[] = [];
  const omitted: OmittedListItem[] = [];
  groups.forEach(({ members, groupModelIds, representative }, rank) => {
    const modelIds = distinctModels(members.filter((m) => m.text === representative.text));
    const similarWordingModelIds = groupModelIds.filter((id) => !modelIds.includes(id));
    const shown: AttributedListItem = {
      text: representative.text,
      modelIds,
      ...(similarWordingModelIds.length > 0 ? { similarWordingModelIds } : {}),
      textRef: representative.ref,
    };
    if (rank < opts.cap) visible.push(shown);
    else omitted.push({ ...shown, reason: "display_cap" });

    // Every different wording folded into this group stays recorded, attributed to the models that wrote it.
    const variants = new Map<string, RawItem[]>();
    for (const m of members) {
      if (m.text !== representative.text) variants.set(m.text, [...(variants.get(m.text) ?? []), m]);
    }
    for (const [text, writers] of variants) {
      omitted.push({ text, modelIds: distinctModels(writers), textRef: writers[0].ref, reason: "near_duplicate", duplicateOf: representative.ref });
    }
  });
  return { visible, omitted };
}

/**
 * Storage bounds for items beyond a model's own list limit. One model can return a very long list, and an oversized
 * record is not saved at all (runs.ts persistAdaptiveOutput), so the added text is at most 5 x 8,000 characters.
 * Whatever a bound leaves out is counted in `unrecorded` or marked with `originalLength`, never dropped quietly.
 */
export const CUT_ITEM_LIMITS = { itemsPerList: 20, charsPerItem: 1_000, charsPerModel: 8_000 } as const;

type AggregatedLists = Record<EvidenceReviewListField, { visible: AttributedListItem[]; omitted: OmittedListItem[] }>;

/**
 * Records the list items the validator cut from each model's own list. They come after the aggregated lists and change
 * nothing in them. An item whose text equals or resembles a recorded one points to it (`duplicateOf`).
 */
export function recordCutItems(
  perModel: { modelId: ModelId; fields: Partial<Record<EvidenceReviewListField, string[]>> & { cutItems?: Partial<Record<EvidenceReviewListField, string[]>> } }[],
  lists: AggregatedLists,
  thresholds: Omit<ListAggregationOptions, "cap">
): { omitted: OmittedListItem[]; unrecorded: UnrecordedListItems[] } {
  const omitted: OmittedListItem[] = [];
  const unrecorded: UnrecordedListItems[] = [];
  const charsUsed = new Map<ModelId, number>();

  for (const field of Object.keys(lists) as EvidenceReviewListField[]) {
    // Every wording already recorded for this list, with the finding it belongs to.
    const known: { text: string; finding: ListItemTextRef }[] = [
      ...lists[field].visible.map((item) => ({ text: item.text, finding: item.textRef })),
      ...lists[field].omitted.map((item) => ({ text: item.text, finding: item.reason === "near_duplicate" ? item.duplicateOf : item.textRef })),
    ];
    for (const { modelId, fields } of perModel) {
      let kept = 0;
      let dropped = 0;
      (fields.cutItems?.[field] ?? []).forEach((rawText, i) => {
        const full = rawText.trim();
        if (!full) return;
        // The cut never splits a surrogate pair: Firestore rejects a lone surrogate.
        const text = full.length > CUT_ITEM_LIMITS.charsPerItem ? full.slice(0, CUT_ITEM_LIMITS.charsPerItem).replace(/[\uD800-\uDBFF]$/, "") : full;
        const used = charsUsed.get(modelId) ?? 0;
        if (kept >= CUT_ITEM_LIMITS.itemsPerList || used + text.length > CUT_ITEM_LIMITS.charsPerModel) {
          dropped++;
          return;
        }
        kept++;
        charsUsed.set(modelId, used + text.length);
        const textRef = { field, modelId, itemIndex: (fields[field]?.length ?? 0) + i };
        const match = known.find((k) => k.text === text || textsAreNearDuplicates(k.text, text, thresholds));
        known.push({ text, finding: match?.finding ?? textRef });
        omitted.push({
          text,
          modelIds: [modelId],
          textRef,
          ...(text.length < full.length ? { originalLength: full.length } : {}),
          reason: "per_model_cap",
          ...(match ? { duplicateOf: match.finding } : {}),
        });
      });
      if (dropped > 0) unrecorded.push({ field, modelId, count: dropped });
    }
  }
  return { omitted, unrecorded };
}
