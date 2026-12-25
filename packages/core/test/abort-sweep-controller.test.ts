import { it } from "vitest";
import { answersWhatIsStored, cases, endsAtEveryGate, endsFromEveryHook } from "./abort-sweep.js";

const PHASES = ["start", "resume", "waiting", "recover", "interrupted"] as const;
it.each(cases("controller", PHASES))("ends an Agent's execution at every gate ($phase, $by)", ({ phase, actions }) => endsAtEveryGate("controller", phase, actions));
it.each(PHASES)("ends an Agent's execution from every awaited hook (%s)", (phase) => endsFromEveryHook("controller", phase));
it.each(["resume", "waiting", "interrupted"] as const)("ends an Agent's execution from every awaited hook, by a Session (%s)", (phase) => endsFromEveryHook("controller", phase, "other"));
it.each([false, true])("answers what is stored when storage fails while an Agent's execution is cancelled (running: %s)", (running) => answersWhatIsStored("controller", running));
