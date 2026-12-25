import type { JsonObject } from "@beavory/core";

/** Ranks tool entries for a query. Implementations should return the same matches for the same query and entries. */
export interface ToolSearch {
  search(query: string, entries: readonly ToolSearchEntry[]): ToolSearchMatch[] | Promise<ToolSearchMatch[]>;
}

export interface ToolSearchEntry {
  path: string;
  namespace: string;
  name: string;
  description: string;
  inputJsonSchema: JsonObject;
  outputJsonSchema?: JsonObject;
}

export interface ToolSearchMatch {
  path: string;
  score: number;
}

const FIELD_WEIGHTS = { name: 3, namespace: 2, description: 1, params: 0.5, output: 0.5 } as const;
type Field = keyof typeof FIELD_WEIGHTS;
const FIELDS = Object.keys(FIELD_WEIGHTS) as Field[];
const K1 = 1.2;
const B = 0.75;
const PREFIX_DISCOUNT = 0.6;
const TYPO_DISCOUNT = 0.6;
const EXACT_BONUS = 10;
const MIN_STEM_LENGTH = 3;
const MIN_PREFIX_TOKEN_LENGTH = 3;
const MIN_TYPO_TOKEN_LENGTH = 5;

function tokenize(value: string): string[] {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_./:-]+/g, " ")
    .toLowerCase()
    // Split on any non-letter so a word with accents stays whole, then drop it: only ASCII words are matched.
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => /^[a-z0-9]+$/.test(token));
}

function stem(token: string): string {
  if (token.length <= MIN_STEM_LENGTH) return token;
  let s = token;
  if (s.endsWith("ies") && s.length > 4) s = `${s.slice(0, -3)}y`;
  else if (/(sses|xes|zes|ches|shes)$/.test(s)) s = s.slice(0, -2);
  else if (s.endsWith("s") && !/(ss|us|is)$/.test(s)) s = s.slice(0, -1);
  else if (s.endsWith("ing") && s.length - 3 >= MIN_STEM_LENGTH) s = s.slice(0, -3);
  else if (s.endsWith("ed") && s.length - 2 >= MIN_STEM_LENGTH) s = s.slice(0, -2);
  if (s !== token && /([b-df-hj-np-tv-z])\1$/.test(s) && !/(ll|ss)$/.test(s)) s = s.slice(0, -1);
  if (s.length > MIN_STEM_LENGTH && s.endsWith("e")) s = s.slice(0, -1);
  return s.length >= MIN_STEM_LENGTH ? s : token;
}

const terms = (value: string): string[] => tokenize(value).map(stem);

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Top-level property names and descriptions of a JSON Schema object. */
function schemaTerms(schema: JsonObject | undefined): string[] {
  const properties = schema?.properties;
  if (!isRecord(properties)) return [];
  return Object.entries(properties).flatMap(([name, property]) => {
    const description = isRecord(property) ? property.description : undefined;
    return [...terms(name), ...(typeof description === "string" ? terms(description) : [])];
  });
}

function isEditDistanceOne(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1 || a === b) return false;
  let i = 0;
  let j = 0;
  let diff = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++diff > 1) return false;
    if (a.length > b.length) i++;
    else if (b.length > a.length) j++;
    else { i++; j++; }
  }
  return diff + (a.length - i) + (b.length - j) <= 1;
}

interface Index {
  paths: string[];
  nameKeys: string[];
  pathKeys: string[];
  postings: Map<string, Map<number, number>>;
  vocabulary: string[];
}

function buildIndex(entries: readonly ToolSearchEntry[]): Index {
  const docs = entries.map((e) => {
    const name = terms(e.name);
    const namespace = terms(e.namespace);
    return {
      fields: { name, namespace, description: terms(e.description), params: schemaTerms(e.inputJsonSchema), output: schemaTerms(e.outputJsonSchema) } satisfies Record<Field, string[]>,
      nameKey: name.join(" "),
      pathKey: [...namespace, ...name].join(" ")
    };
  });
  const average = Object.fromEntries(FIELDS.map((f) => [f, docs.reduce((sum, d) => sum + d.fields[f].length, 0) / docs.length || 1])) as Record<Field, number>;
  const postings = new Map<string, Map<number, number>>();
  docs.forEach((doc, i) => {
    const weights = new Map<string, number>();
    for (const field of FIELDS) {
      const lengthNorm = 1 - B + (B * doc.fields[field].length) / average[field];
      for (const term of doc.fields[field]) weights.set(term, (weights.get(term) ?? 0) + FIELD_WEIGHTS[field] / lengthNorm);
    }
    for (const [term, weight] of weights) {
      if (!postings.has(term)) postings.set(term, new Map());
      postings.get(term)!.set(i, weight);
    }
  });
  for (const docsWithTerm of postings.values()) {
    const idf = Math.log(1 + (docs.length - docsWithTerm.size + 0.5) / (docsWithTerm.size + 0.5));
    for (const [i, tf] of docsWithTerm) docsWithTerm.set(i, (idf * tf * (K1 + 1)) / (K1 + tf));
  }
  return { paths: entries.map((e) => e.path), nameKeys: docs.map((d) => d.nameKey), pathKeys: docs.map((d) => d.pathKey), postings, vocabulary: [...postings.keys()] };
}

/**
 * BM25F keyword search over name, namespace, description and schema property text, with stemming, prefix and typo matching.
 * Returns every match, best first. It indexes an entries array on its first search and reuses that index for the same
 * array, so do not mutate the array after the first search.
 */
export class KeywordToolSearch implements ToolSearch {
  private readonly indexes = new WeakMap<readonly ToolSearchEntry[], Index>();

  search(query: string, entries: readonly ToolSearchEntry[]): ToolSearchMatch[] {
    let index = this.indexes.get(entries);
    if (!index) this.indexes.set(entries, (index = buildIndex(entries)));
    const queryTerms = terms(query);
    const key = queryTerms.join(" ");
    const scores = new Map<number, number>();
    for (const term of new Set(queryTerms)) {
      const candidates: [string, number][] = [];
      if (index.postings.has(term)) candidates.push([term, 1]);
      for (const word of index.vocabulary) {
        if (word === term) continue;
        if (term.length >= MIN_PREFIX_TOKEN_LENGTH && word.startsWith(term)) candidates.push([word, PREFIX_DISCOUNT]);
        else if (term.length >= MIN_TYPO_TOKEN_LENGTH && isEditDistanceOne(term, word)) candidates.push([word, TYPO_DISCOUNT]);
      }
      const best = new Map<number, number>();
      for (const [word, discount] of candidates) for (const [i, weight] of index.postings.get(word)!) best.set(i, Math.max(best.get(i) ?? 0, weight * discount));
      for (const [i, weight] of best) scores.set(i, (scores.get(i) ?? 0) + weight);
    }
    const matches: ToolSearchMatch[] = [];
    for (const [i, score] of scores) {
      const exact = key === index.nameKeys[i] || key === index.pathKeys[i];
      matches.push({ path: index.paths[i]!, score: exact ? score + EXACT_BONUS : score });
    }
    return matches.sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }
}
