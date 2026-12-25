import { BeavoryRagError } from "../errors.js";
import {
  codePoints,
  markdownBlocks,
  nextCodePointOffset,
  recursiveParts,
  sentences,
  type Span,
} from "./boundaries.js";
import type { SplitStrategy } from "./types.js";

type Measure = (start: number, end: number) => number;

/** Code-point prefix counts keep character-budget checks constant-time. */
function characterMeasure(text: string): Measure {
  const counts = new Uint32Array(text.length + 1);
  let count = 0;
  for (let offset = 0; offset < text.length;) {
    const end = nextCodePointOffset(text, offset);
    if (end - offset === 2) counts[offset + 1] = count;
    offset = end;
    counts[offset] = ++count;
  }
  return (start, end) => counts[end]! - counts[start]!;
}

function characterSpans(text: string, span: Span, maxSize: number, overlap: number): Span[] {
  const chunks: Span[] = [];
  let start = span.start;
  let size = 0;
  for (let end = start; end < span.end;) {
    end = nextCodePointOffset(text, end);
    if (++size < maxSize && end < span.end) continue;
    chunks.push({ start, end });
    if (end === span.end) break;
    for (let index = overlap; index < maxSize; index++) start = nextCodePointOffset(text, start);
    size = overlap;
  }
  return chunks;
}

export function chunkSpans(
  text: string,
  strategy: SplitStrategy,
  maxSize: number,
  overlap: number,
  tokenMeasure?: Measure,
): Span[] {
  if (!text) return [];
  const whole = { start: 0, end: text.length };
  if (strategy === "character" && !tokenMeasure) return characterSpans(text, whole, maxSize, overlap);
  const measure = tokenMeasure ?? characterMeasure(text);
  if (measure(0, text.length) <= maxSize) return [whole];

  function refine(span: Span, level = 0): Span[] {
    if (measure(span.start, span.end) <= maxSize) return [span];
    if (level === 3) {
      if (!tokenMeasure) return characterSpans(text, span, maxSize, overlap);
      const points = codePoints(text, span);
      for (const point of points) {
        if (measure(point.start, point.end) > maxSize)
          throw new BeavoryRagError(
            "InvalidConfiguration",
            "A single Unicode code point exceeds maxSize",
          );
      }
      return pack(points, maxSize, overlap, measure);
    }
    return group(recursiveParts(text, span, level), level + 1);
  }

  function group(parts: Span[], level = 0): Span[] {
    const result: Span[][] = [];
    let pending: Span[] = [];
    for (const part of parts) {
      if (measure(part.start, part.end) <= maxSize) pending.push(part);
      else {
        result.push(pack(pending, maxSize, overlap, measure));
        pending = [];
        result.push(refine(part, level));
      }
    }
    result.push(pack(pending, maxSize, overlap, measure));
    return result.flat();
  }

  return strategy === "character"
    ? refine(whole, 3)
    : strategy === "sentence"
      ? group(sentences(text))
      : strategy === "markdown"
        ? group(markdownBlocks(text))
        : refine(whole);
}

/**
 * Farthest index from `from` toward `limit` (exclusive) for which `ok` holds,
 * given that it holds at `from` and stops holding once it fails. Galloping
 * keeps token measures logarithmic in the window instead of one per unit.
 */
function farthest(
  from: number,
  limit: number,
  ok: (index: number) => boolean,
): number {
  const step = limit > from ? 1 : -1;
  let good = from;
  let bad = limit;
  for (let distance = 1; ; distance *= 2) {
    const probe = from + step * distance;
    if ((probe - limit) * step >= 0) break;
    if (!ok(probe)) {
      bad = probe;
      break;
    }
    good = probe;
  }
  while (Math.abs(bad - good) > 1) {
    const middle = good + step * Math.floor(Math.abs(bad - good) / 2);
    if (ok(middle)) good = middle;
    else bad = middle;
  }
  return good;
}

function pack(
  units: Span[],
  maxSize: number,
  overlap: number,
  measure: Measure,
): Span[] {
  if (!units.length) return [];
  const chunks: Span[] = [];
  let first = 0;
  // units[first..next] always fits: each unit fits alone.
  let next = 0;
  for (; ;) {
    const start = units[first]!.start;
    const last = farthest(
      next,
      units.length,
      (index) => measure(start, units[index]!.end) <= maxSize,
    );
    const end = units[last]!.end;
    chunks.push({ start, end });
    if (last === units.length - 1) return chunks;
    next = last + 1;
    // Retain the longest overlap tail that still lets the next unit fit.
    first = farthest(
      next,
      first - 1,
      (index) =>
        measure(units[index]!.start, end) <= overlap &&
        measure(units[index]!.start, units[next]!.end) <= maxSize,
    );
  }
}
