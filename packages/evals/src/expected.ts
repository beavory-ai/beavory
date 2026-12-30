import { canonicalJson } from "@beavory/core";
import type { EvalCheck, EvalToolCall, Expected } from "./types.js";

type ExpectedCall = NonNullable<Expected["calls"]>[number];

export function checkExpected(expected: Expected, { text, tools }: { text: string; tools: readonly EvalToolCall[] }): EvalCheck[] {
  const { includes = [], excludes = [], calls = [], callsInOrder = false, notCalls = [] } = expected;
  const has = (part: string) => plain(text).includes(plain(part));
  const made = tools.filter(({ status }) => status !== "denied"), found = matchCalls(calls, made);
  return [
    ...includes.map((part): EvalCheck => ({ kind: "includes", expected: part, passed: has(part) })),
    ...excludes.map((part): EvalCheck => ({ kind: "excludes", expected: part, passed: !has(part) })),
    ...calls.map((call, index): EvalCheck => ({ kind: "call", expected: { ...call }, passed: found.has(index) })),
    ...(callsInOrder && calls.length ? [{ kind: "order", expected: calls.map(({ tool }) => tool), passed: inOrder(calls, made) } satisfies EvalCheck] : []),
    ...notCalls.map((tool): EvalCheck => ({ kind: "notCall", expected: tool, passed: !tools.some((call) => call.toolName === tool) })),
  ];
}

const plain = (text: string): string => text.normalize("NFC").toLowerCase();

const fits = (expected: ExpectedCall, call: EvalToolCall): boolean => expected.tool === call.toolName
  && Object.entries(expected.arguments ?? {}).every(([key, value]) => Object.hasOwn(call.arguments, key) && canonicalJson(call.arguments[key]) === canonicalJson(value));

/** The expected calls that were made, each by a call of its own: a call moves to another expected one it fits when that lets both be met. */
function matchCalls(expected: readonly ExpectedCall[], made: readonly EvalToolCall[]): Set<number> {
  const owner = new Map<number, number>();
  const place = (index: number, tried: Set<number>): boolean => made.some((call, at) => {
    if (tried.has(at) || !fits(expected[index]!, call)) return false;
    tried.add(at);
    const current = owner.get(at);
    if (current !== undefined && !place(current, tried)) return false;
    owner.set(at, index);
    return true;
  });
  expected.forEach((_, index) => place(index, new Set()));
  return new Set(owner.values());
}

function inOrder(expected: readonly ExpectedCall[], made: readonly EvalToolCall[]): boolean {
  let next = 0;
  for (const call of made) if (next < expected.length && fits(expected[next]!, call)) next++;
  return next === expected.length;
}
