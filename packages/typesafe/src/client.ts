import {
  DATA_TARGET,
  BeavoryError,
  errorInfo,
  fail,
  immutable,
  normalizeScope,
  parseDataAsync,
  requireId,
  requireSchema,
  type JsonObject,
  type Records,
} from "@beavory/core";
import type { z } from "zod";
import { typesafeCalls } from "./records.js";
import { prepareRequest, validateResponse } from "./validation.js";
import { sendRequest } from "./transport.js";
import type {
  Questions,
  TypeSafeGenerateOptions,
  TypeSafeOptions,
  TypeSafeRequest,
  TypeSafeResponse,
} from "./types.js";

const INVALID_CONFIGURATION = "InvalidConfiguration";
const INVALID_DATA = "InvalidData";
const OBJECT_OUTPUT_ISSUE = "result: expected object";
const DEFAULT_BASE_URL = "https://api.typesafe.ai";
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RETRIES = 3;
/** Largest delay setTimeout accepts. */
const MAX_TIMEOUT_MS = 2_147_483_647;

/** The schema's output (async schemas allowed); bad metadata or output that is neither a plain object nor `undefined` is InvalidData with issue paths. */
async function parseMetadata(schema: z.ZodType, value: unknown): Promise<JsonObject | undefined> {
  // An optional schema leaves metadata out with an undefined output, which is not JSON; null carries it past the JSON check.
  const absent = schema.transform((output) => (output === undefined ? null : output));
  const metadata: unknown = await parseDataAsync(absent, value, DATA_TARGET.METADATA);
  if (metadata === null) return undefined;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata))
    throw new BeavoryError(INVALID_DATA, `${DATA_TARGET.METADATA} does not match its schema: ${OBJECT_OUTPUT_ISSUE}`, {
      details: { target: DATA_TARGET.METADATA, issues: [OBJECT_OUTPUT_ISSUE] },
    });
  return metadata as JsonObject;
}

/** The optional generate() options argument becomes required when the metadataSchema requires metadata. */
type GenerateArguments<MetadataInput extends JsonObject | undefined> = undefined extends MetadataInput
  ? [options?: TypeSafeGenerateOptions<MetadataInput>]
  : [options: TypeSafeGenerateOptions<MetadataInput>];

export class TypeSafe<
  Metadata extends JsonObject | undefined = JsonObject,
  MetadataInput extends JsonObject | undefined = Metadata | undefined,
> {
  readonly #url: string;
  readonly #headers: Headers;
  readonly #model?: string;
  readonly #timeout: number;
  readonly #maxRetries: number;
  readonly #records?: Records;
  readonly #metadataSchema?: z.ZodType<Metadata, MetadataInput>;

  constructor(options: TypeSafeOptions<Metadata, MetadataInput> = {}) {
    if ("state" in options || "questions" in options)
      fail(
        INVALID_CONFIGURATION,
        "Pass state and questions to generate, not the constructor",
      );
    const apiKey = requireId(
      options.apiKey ?? process.env.TYPESAFE_API_KEY!,
      "TypeSafe API key",
    );
    const baseURL =
      options.baseURL ??
      process.env.TYPESAFE_BASE_URL ??
      DEFAULT_BASE_URL;
    let url: URL;
    try {
      url = new URL(baseURL);
    } catch {
      fail(INVALID_CONFIGURATION, "Invalid TypeSafe baseURL");
    }
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      fail(
        INVALID_CONFIGURATION,
        "TypeSafe baseURL must be an HTTP(S) service URL",
      );
    this.#url = url.href.replace(/\/+$/, "") + "/v1/systemone";
    this.#headers = new Headers(options.headers);
    this.#headers.set("authorization", `Bearer ${apiKey}`);
    this.#headers.set("content-type", "application/json");
    this.#model = options.model;
    if (this.#model !== undefined) requireId(this.#model, "TypeSafe model");
    this.#timeout = options.timeout ?? DEFAULT_TIMEOUT_MS;
    this.#maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    if (
      !Number.isSafeInteger(this.#timeout) ||
      this.#timeout < 1 ||
      this.#timeout > MAX_TIMEOUT_MS
    )
      fail(
        INVALID_CONFIGURATION,
        "timeout must be a positive timer duration in milliseconds",
      );
    if (!Number.isSafeInteger(this.#maxRetries) || this.#maxRetries < 0)
      fail(INVALID_CONFIGURATION, "maxRetries must be a nonnegative integer");
    requireSchema(options.metadataSchema, "metadataSchema");
    this.#metadataSchema = options.metadataSchema;
    this.#records = options.records;
    this.#records?.define(typesafeCalls);
  }

  async generate<const Q extends Questions>(
    input: TypeSafeRequest<Q>,
    ...[supplied]: GenerateArguments<MetadataInput>
  ): Promise<TypeSafeResponse<Q>> {
    const options: TypeSafeGenerateOptions = supplied ?? {};
    // A snapshot, since an asynchronous metadataSchema runs before the request is sent.
    const request = immutable(prepareRequest(input, this.#model));
    const id = requireId(options.id ?? crypto.randomUUID(), "TypeSafe call id");
    const scope = normalizeScope(options.scope);
    let metadata: JsonObject | undefined;
    if (this.#metadataSchema) {
      const parsed = await parseMetadata(this.#metadataSchema, options.metadata);
      metadata = parsed === undefined ? undefined : immutable(parsed);
    } else if (options.metadata !== undefined) {
      if (
        !options.metadata ||
        typeof options.metadata !== "object" ||
        Array.isArray(options.metadata)
      )
        fail(INVALID_CONFIGURATION, "metadata must be a JSON object");
      metadata = immutable(options.metadata);
    }
    const startedAt = new Date().toISOString(),
      call = { attemptCount: 0 };
    let response: TypeSafeResponse<Q> | undefined;
    let failure: unknown;
    let failed = false;
    try {
      const result = await sendRequest(
        {
          url: this.#url,
          headers: this.#headers,
          body: JSON.stringify(request),
          timeout: this.#timeout,
          maxRetries: this.#maxRetries,
          signal: options.signal,
        },
        call,
      );
      validateResponse(result.value, request.questions, result.raw);
      response = immutable(result.value);
    } catch (error) {
      failed = true;
      failure = error;
    }
    if (this.#records) {
      try {
        await this.#records.append(typesafeCalls, {
          id,
          scope,
          data: {
            request,
            response: response ?? null,
            status: failed
              ? options.signal?.aborted
                ? "cancelled"
                : "failed"
              : "completed",
            error: failed
              ? errorInfo(
                failure,
                options.signal?.aborted
                  ? { source: "application" }
                  : {
                    source: "provider",
                    providerId: "typesafe",
                    modelId: request.model,
                  },
              )
              : null,
            startedAt,
            endedAt: new Date().toISOString(),
            attemptCount: call.attemptCount,
            ...(metadata !== undefined ? { metadata } : {}),
          },
        });
      } catch (storageError) {
        if (failed)
          throw new AggregateError(
            [failure, storageError],
            "TypeSafe call and record persistence both failed",
          );
        throw storageError;
      }
    }
    if (failed) throw failure;
    return response!;
  }
}
