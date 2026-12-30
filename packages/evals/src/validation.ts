import { DATA_TARGET, Message, MessageCodec, normalizeInstruction, parseData, type Instruction, type MessageData } from "@beavory/core";
import { z } from "zod";
import type { CreateEvalCase, CreateEvalDataset, EvalCaseChanges, EvalDatasetChanges } from "./store.js";
import type { CreateFeedback } from "./monitor.js";
import type { Expected, SavedApproval, SavedToolResult } from "./types.js";

const NAME = z.string().min(1);
const JSON_OBJECT = z.record(z.string(), z.json());
const LOADED_MESSAGE = z.custom<MessageData>((value) => {
  try { return !!MessageCodec.decode(value as MessageData); } catch { return false; }
}, "expected a message");
const GIVEN = [{ arguments: JSON_OBJECT, anyArguments: z.literal(false).optional() }, { anyArguments: z.literal(true) }] as const;
const RETURNED = [{ output: z.json() }, { error: z.string() }] as const;
const TOOL_RESULT = z.union(GIVEN.flatMap((given) => RETURNED.map((returned) => z.strictObject({ tool: NAME, ...given, ...returned }))), "expected { tool, arguments or anyArguments: true, output or error }") as unknown as z.ZodType<SavedToolResult>;
const APPROVAL: z.ZodType<SavedApproval> = z.strictObject({
  interruption: NAME, tool: NAME.optional(), arguments: JSON_OBJECT.optional(), payload: z.json().optional(), value: z.json(),
});
const EXPECTED: z.ZodType<Expected> = z.strictObject({
  includes: z.array(NAME).optional(), excludes: z.array(NAME).optional(), calls: z.array(z.strictObject({ tool: NAME, arguments: JSON_OBJECT.optional() })).optional(),
  callsInOrder: z.boolean().optional(), notCalls: z.array(NAME).optional(), answer: z.json().optional(),
});
const CONTENT = {
  input: z.union([NAME, z.array(LOADED_MESSAGE).min(1)]), context: JSON_OBJECT.nullable().optional(), toolResults: z.array(TOOL_RESULT).optional(),
  approvals: z.array(APPROVAL).optional(), expected: EXPECTED.optional(), metadata: JSON_OBJECT.nullable().optional(),
};
const CASE = z.strictObject({ id: NAME.optional(), datasetId: NAME, ...CONTENT });
const CASE_CHANGES = z.strictObject({ ...CONTENT, input: CONTENT.input.optional() });
const DATASET_CONTENT = { description: z.string().nullable().optional(), scorers: z.array(NAME).refine((ids) => new Set(ids).size === ids.length, "expected each scorer once").optional() };
const DATASET = z.strictObject({ id: NAME.optional(), agentId: NAME, scope: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(), ...DATASET_CONTENT });
const DATASET_CHANGES = z.strictObject(DATASET_CONTENT);

const INSTRUCTIONS = z.union([z.string(), z.strictObject({ sections: z.array(z.strictObject({ id: NAME, content: z.string(), order: z.number().optional() })) })]);

/** What an experiment waited for: saved results and approvals. */
export type EvalAnswer = SavedToolResult | SavedApproval;
const ANSWERS = z.array(z.union([TOOL_RESULT, APPROVAL])).min(1);
const MAX_COMMENT_CHARS = 2_000;
const FEEDBACK: z.ZodType<CreateFeedback> = z.strictObject({ streamId: NAME, score: z.number().min(0).max(1), comment: z.string().max(MAX_COMMENT_CHARS).optional() });

/** Message instances as their data. An optional field given as undefined is left out: no store keeps it. */
function plain(value: unknown): unknown {
  if (value instanceof Message) return MessageCodec.encode(value);
  if (Array.isArray(value)) return value.map(plain);
  if (typeof value !== "object" || value === null || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return value;
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined).map(([key, field]) => [key, plain(field)]));
}
const parse = <T>(schema: z.ZodType, value: unknown): T => parseData(schema, plain(value), DATA_TARGET.INPUT) as T;
export const parseDataset = (value: unknown): CreateEvalDataset => parse(DATASET, value);
export const parseDatasetChanges = (value: unknown): EvalDatasetChanges => parse(DATASET_CHANGES, value);
export const parseCase = (value: unknown): CreateEvalCase => parse(CASE, value);
export const parseCaseChanges = (value: unknown): EvalCaseChanges => parse(CASE_CHANGES, value);
export const parseInstructions = (value: unknown): Instruction => normalizeInstruction(parse<string | Instruction>(INSTRUCTIONS, value));
export const parseFeedback = (value: unknown): CreateFeedback => parse(FEEDBACK, value);
export function parseAnswers(value: unknown): { toolResults: SavedToolResult[]; approvals: SavedApproval[] } {
  const answers = parse<EvalAnswer[]>(ANSWERS, value);
  return {
    toolResults: answers.filter((answer): answer is SavedToolResult => !("interruption" in answer)),
    approvals: answers.filter((answer): answer is SavedApproval => "interruption" in answer),
  };
}
