---
title: Loops
description: "Repeat nodes until the result is good enough, with a limit."
---

# Loops

Research that is too thin should go back for another round. A loop does that, and a counter keeps it from running forever.

## Write a loop

A route that returns an earlier node makes a loop. Keep a counter in state and stop at a limit, as the [quickstart](index.md#quickstart) does with `rounds`:

```ts
import { END, Graph, last, reduce } from "@beavory/graph";
import { z } from "zod";

const GOOD_ENOUGH = 3;
const MAX_ATTEMPTS = 5;
const AFTER_IMPROVE = ["improve", END] as const;

function afterImprove(s: Readonly<{ quality: number | undefined; attempts: number }>): (typeof AFTER_IMPROVE)[number] {
  if ((s.quality ?? 0) >= GOOD_ENOUGH) return END;
  return s.attempts < MAX_ATTEMPTS ? "improve" : END;
}

const draft = new Graph({
  id: "draft",
  state: {
    quality: last(z.number().optional()),
    attempts: reduce(z.number().int(), (total, added) => total + added, 0),
  },
})
  .node("improve", (s) => ({ quality: (s.quality ?? 0) + 1, attempts: 1 }))
  .start("improve")
  .edge("improve", afterImprove, AFTER_IMPROVE);

const outcome = await draft.run({});
```

### Output structure

```ts
// outcome.state → { quality: 3, attempts: 3 }
// three steps ran, each with ["improve"]
```

### Key points

- Each pass through the loop is a new step, with its own `step.start` and `step.end` events and its own stored step.
- A loop that never ends stops when the run reaches `maxSteps` steps, 25 by default: the outcome is `stopped` with `reason` `"GraphStepLimit"`, as an Agent stops at a limit. Pass `{ maxSteps }` in the options of `run()` or `stream()` to change it. The limit counts every step of the run, including the ones before a resume.
- Use your own counter for the normal exit, as `afterImprove` does with `MAX_ATTEMPTS`, and keep `maxSteps` as the safety net. A run that hits the step limit stops; a route that returns `END` completes.
