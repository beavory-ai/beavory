import { canonicalJson, type InterruptRecord, type JsonObject } from "@beavory/core";
import type { SavedApproval, SavedToolResult } from "./types.js";

/** A case's saved results for one run of it. */
export class SavedResults {
  readonly #results: readonly { key: string; result: SavedToolResult }[];
  /** How many calls each key has had. */
  readonly #taken = new Map<string, number>();

  constructor(results: readonly SavedToolResult[]) {
    this.#results = results.map((result) => ({ key: keyOf(result.tool, result.anyArguments ? null : result.arguments), result }));
  }

  /** The result for the next call with these arguments, else the next one for any arguments; the last one repeats. */
  take(tool: string, args: JsonObject): SavedToolResult | undefined {
    for (const key of [keyOf(tool, args), keyOf(tool, null)]) {
      const fitting = this.#results.filter((saved) => saved.key === key);
      if (!fitting.length) continue;
      const taken = this.#taken.get(key) ?? 0;
      this.#taken.set(key, taken + 1);
      return fitting[Math.min(taken, fitting.length - 1)]!.result;
    }
    return undefined;
  }
}
const keyOf = (tool: string, args: JsonObject | null): string => canonicalJson([tool, args]);

/** The answers to a question. `call`: the tool call the question is about, or null. */
export function findApprovals(
  approvals: readonly SavedApproval[],
  { definitionId, payload }: Pick<InterruptRecord, "definitionId" | "payload">,
  call: { tool: string; arguments: JsonObject } | null,
): SavedApproval[] {
  const asked = canonicalJson(call ? [call.tool, call.arguments] : [null, payload ?? null]);
  return approvals.filter((approval) => approval.interruption === definitionId
    && canonicalJson(approval.tool === undefined ? [null, approval.payload ?? null] : [approval.tool, approval.arguments ?? {}]) === asked);
}
