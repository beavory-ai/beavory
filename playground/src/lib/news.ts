import type { EvalExperimentData, EvalRunScoreData } from "@beavory/client";
import { explainError } from "./explain-error";
import type { Route } from "./route";
import { endOf, runRoute, type Row } from "./run-list";

const SEEN = "beavory.alerts-seen";

export interface News { key: string; at: string; bad: boolean; what: string; name: string; detail: string; route: Route }

/** What ended without waiting for anybody, the newest first. */
export function newsOf({ failed, experiments, feedback }: { failed: readonly Row[]; experiments: readonly EvalExperimentData[]; feedback: readonly EvalRunScoreData[] }): News[] {
  return [
    ...failed.map((row): News => ({ key: `run ${row.key}`, at: endOf(row), bad: true, what: "Run failed", name: row.owner, detail: row.run.error ? explainError(row.run.error) : "", route: runRoute(row) })),
    // Whoever cancelled one knows it.
    ...experiments.flatMap(({ id, datasetId, status, endedAt, summary: { passed, total } }): News[] => endedAt === null || status === "cancelled" ? [] : [{
      key: `experiment ${id}`, at: endedAt, bad: status === "failed", what: status === "failed" ? "Experiment failed" : "Experiment ended", name: datasetId, detail: `${passed} of ${total} passed`,
      route: { page: "experiments", datasetId: null, agentId: null, experimentId: id, baselineId: null },
    }]),
    ...feedback.map(({ id, agentId, threadId, createdAt, reason }): News => ({ key: `feedback ${id}`, at: createdAt, bad: true, what: "Answer disliked", name: agentId, detail: reason ?? "", route: { page: "agents", agentId, threadId } })),
  ].sort((a, b) => b.at.localeCompare(a.at));
}
/** One by one and not by a time: they are read at different moments. An experiment that ends again is new again. */
export const seenKey = ({ key, at }: News): string => `${key} ${at}`;
export const unseen = (news: readonly News[], seen: readonly string[]): News[] => news.filter(item => !seen.includes(seenKey(item)));
/** A browser that blocks site data refuses `localStorage`; what was seen is then new again after a reload. */
export function savedSeen(): readonly string[] {
  try { const saved: unknown = JSON.parse(localStorage.getItem(SEEN) ?? "[]"); return Array.isArray(saved) ? saved : []; } catch { return []; }
}
export function saveSeen(seen: readonly string[]): void { try { localStorage.setItem(SEEN, JSON.stringify(seen)); } catch { /* See savedSeen. */ } }
