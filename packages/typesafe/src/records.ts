import { defineRecord, type ErrorInfo, type JsonObject } from "@beavory/core";
import { z } from "zod";
import type { TypeSafeRequest, TypeSafeResponse } from "./types.js";

/** A JSON object typed as `T`; the records facade checks that stored data is JSON. */
const object = <T extends object>() =>
  z.custom<T>((value) => typeof value === "object" && value !== null && !Array.isArray(value));

/** The record each TypeSafe call writes when `records` is set. */
export const typesafeCalls = defineRecord({
  namespace: "typesafe.calls",
  schema: z.object({
    request: object<TypeSafeRequest>(),
    response: object<TypeSafeResponse>().nullable(),
    status: z.enum(["completed", "failed", "cancelled"]),
    error: object<ErrorInfo>().nullable(),
    startedAt: z.string(),
    endedAt: z.string(),
    attemptCount: z.number().int().nonnegative(),
    metadata: object<JsonObject>().optional(),
  }),
});
