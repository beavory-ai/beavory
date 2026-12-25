import { it } from "vitest";
import { answersWhatIsStored, cases, endsAtEveryGate, endsFromEveryHook } from "./abort-sweep.js";

const PHASES = ["start", "resume", "waiting", "recover"] as const;
it.each(cases("session", PHASES))("ends a Session's execution at every gate ($phase, $by)", ({ phase, actions }) => endsAtEveryGate("session", phase, actions));
it.each(PHASES)("ends a Session's execution from every awaited hook (%s)", (phase) => endsFromEveryHook("session", phase));
it.each(["resume", "waiting"] as const)("ends another Session's execution from every awaited hook (%s)", (phase) => endsFromEveryHook("session", phase, "other"));
it.each([false, true])("answers what is stored when storage fails while a Session's execution is cancelled (running: %s)", (running) => answersWhatIsStored("session", running));
