import { aggregateUsage, BeavoryError, fail, requireId, type UsageSummary } from "@beavory/core";
import { INVALID_CONFIGURATION } from "./errors.js";
import type { EvalCaseContent, EvalResult, EvalScore, ScorerDescription } from "./types.js";

const INVALID_DATA = "InvalidData";
/** It is part of keys, and PostgreSQL limits the length of those. */
const MAX_ID_CHARS = 200;

/** What a scorer may look at. All of it can also be read from a stored run. */
export type ScorerInput = Pick<EvalCaseContent, "input" | "context" | "expected" | "metadata"> & Pick<EvalResult, "output" | "text" | "tools" | "usage" | "durationMs">
  & { messages: NonNullable<EvalResult["messages"]> };

/** From 0 to 1, or a boolean, whose `false` fails the result; `null` when the scorer does not apply. */
export type ScoreValue = number | boolean | { score: number | boolean; reason?: string } | null;

/** Made by `defineScorer` or `judge`. */
export interface Scorer extends ScorerDescription {
  run(input: ScorerInput, signal: AbortSignal): Promise<{ score: EvalScore | null; usage: UsageSummary }>;
}

/** A judge that answered without a score; its tokens are paid all the same. */
export class NoScoreError extends BeavoryError {
  constructor(message: string, readonly usage: UsageSummary) { super(INVALID_DATA, message); }
}

export interface ScorerOptions {
  id: string;
  /** A score below it fails the result; without it a number is information only. */
  min?: number;
  score(input: ScorerInput, context: { signal: AbortSignal }): ScoreValue | Promise<ScoreValue>;
}

export function defineScorer({ id, min, score }: ScorerOptions): Scorer {
  if (typeof score !== "function") fail(INVALID_CONFIGURATION, "score must be a function");
  return {
    ...describeScorer(id, min), judge: null,
    run: async (input, signal) => ({ score: toScore(id, min, await score(input, { signal })), usage: aggregateUsage([]) }),
  };
}

export function describeScorer(id: string, min?: number): Pick<ScorerDescription, "id" | "min"> {
  requireId(id, "scorer id");
  if (id.length > MAX_ID_CHARS) fail(INVALID_CONFIGURATION, `A scorer id has at most ${MAX_ID_CHARS} characters`);
  if (min !== undefined && !isScore(min)) fail(INVALID_CONFIGURATION, `min of scorer ${id} must be a number from 0 to 1`);
  return { id, min: min ?? null };
}

export function toScore(id: string, min: number | undefined, value: ScoreValue): EvalScore | null {
  if (value === null) return null;
  const { score, reason } = typeof value === "object" ? value : { score: value };
  if ((typeof score !== "boolean" && !isScore(score)) || (reason !== undefined && typeof reason !== "string"))
    throw new BeavoryError(INVALID_DATA, `Scorer ${id} must return a number from 0 to 1, a boolean, { score, reason? } or null`);
  return { scorer: id, score: Number(score), passed: typeof score === "boolean" ? score : min === undefined ? null : score >= min, reason: reason ?? null };
}

const isScore = (value: unknown): value is number => typeof value === "number" && value >= 0 && value <= 1;
