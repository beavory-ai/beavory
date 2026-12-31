import { createHash } from "node:crypto";
import type { ModelProfile, ModelRef } from "@beavory/core";
import bundledData from "./profiles.json" with { type: "json" };
import { normalizeModelsDev, type ProfileData } from "./models-dev.js";
import { OPENAI_ENDPOINT } from "./adapter.js";

type Provider = ProfileData["providers"][string];

const MODELS_DEV_URL = "https://models.dev/api.json";
const REFRESH_TIMEOUT_MS = 3000;
const MAX_BODY_BYTES = 32 * 1024 * 1024;
/** models.dev lists OpenAI without an `api` URL, so its endpoint is mapped here. */
const OPENAI_MODELS_DEV_ID = "openai";
const PROVENANCE_PREFIX = "models.dev:";
/** Names the digest of a downloaded document; also the prefix of its revision. */
const REVISION_HASH_ALGORITHM = "sha256";
/** Other schemes have the origin "null", which would make unrelated URLs equal. */
const HTTP_PROTOCOLS = ["http:", "https:"];
const bundled = bundledData as unknown as ProfileData;

// Process-wide: every connection reads the newest data this process holds.
let data: ProfileData;
let endpoints: Map<string, string>;
let stale = false;
let pending: Promise<void> | undefined;
use(bundled);

function freeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value;
}

/** Lowercases the host and drops the default port, credentials, query and trailing slashes; `null` for an invalid or non-http(s) URL. */
function normalize(url: string): string | null {
  try {
    const address = new URL(url);
    if (!HTTP_PROTOCOLS.includes(address.protocol)) return null;
    return address.origin + address.pathname.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

function use(next: ProfileData): void {
  data = freeze(next);
  endpoints = new Map([[normalize(OPENAI_ENDPOINT)!, OPENAI_MODELS_DEV_ID]]);
  for (const [id, provider] of Object.entries(data.providers)) {
    const endpoint = provider.api === null ? null : normalize(provider.api);
    if (endpoint !== null && !endpoints.has(endpoint)) endpoints.set(endpoint, id);
  }
}

/** @internal Restores the bundled data and clears refresh state. */
export function resetProfilesForTest(): void {
  use(bundled);
  stale = false;
  pending = undefined;
}

/** Reads at most `MAX_BODY_BYTES`, cancelling the body as soon as it is exceeded. */
async function readLimited(response: Response): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader(),
    chunks: Uint8Array[] = [];
  let size = 0;
  for (; ;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      throw Error("models.dev document is too large");
    }
    chunks.push(value);
  }
}

async function download(): Promise<void> {
  try {
    const response = await globalThis.fetch(MODELS_DEV_URL, {
      signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
    });
    if (!response.ok || Number(response.headers.get("content-length")) > MAX_BODY_BYTES) {
      await response.body?.cancel();
      throw Error("Unusable models.dev response: HTTP " + response.status);
    }
    const body = await readLimited(response);
    const next = normalizeModelsDev(JSON.parse(body.toString("utf8")), {
      revision:
        REVISION_HASH_ALGORITHM +
        ":" +
        createHash(REVISION_HASH_ALGORITHM).update(body).digest("hex"),
      fetchedAt: new Date().toISOString(),
    });
    // A document without OpenAI models is malformed; it must not blank the data held.
    if (!Object.keys(next.providers[OPENAI_MODELS_DEV_ID]?.models ?? {}).length)
      throw Error("models.dev document has no OpenAI models");
    use(next);
    stale = false;
  } catch {
    // Profiles are informational: keep the newest data held and report it as stale.
    stale = true;
  }
}

/** Downloads models.dev once for all concurrent callers; never rejects. */
export function refreshProfiles(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  const shared = (pending ??= download().finally(() => {
    pending = undefined;
  }));
  if (!signal) return shared;
  // The caller's signal ends only its own wait; other callers keep the shared download.
  return new Promise((resolve) => {
    const done = () => {
      signal.removeEventListener("abort", done);
      resolve();
    };
    signal.addEventListener("abort", done);
    void shared.then(done);
  });
}

/** The models.dev provider serving `baseURL`, or `null` when none matches. */
export function providerFor(baseURL: string): string | null {
  const endpoint = normalize(baseURL);
  return endpoint === null ? null : (endpoints.get(endpoint) ?? null);
}

function build(ref: ModelRef, provider: Provider | undefined): ModelProfile {
  const patch = provider?.models[ref.modelId];
  const source = PROVENANCE_PREFIX + data.revision,
    provenance: Record<string, string> = {};
  const pick = <T>(key: string, value: T | null | undefined): T | null => {
    if (value === undefined || value === null) return null;
    provenance[key] = source;
    return value;
  };
  const capabilities = {} as ModelProfile["capabilities"];
  for (const key of [
    "tools",
    "reasoning",
    "structuredOutput",
    "imageInput",
    "audioInput",
    "audioOutput",
  ] as const)
    capabilities[key] = pick("capabilities." + key, patch?.capabilities?.[key]);
  const profile: Omit<ModelProfile, "metadata"> = {
    ...ref,
    name: pick("name", patch?.name),
    providerName: pick("providerName", provider?.name),
    contextWindow: pick("contextWindow", patch?.contextWindow),
    maxInputTokens: pick("maxInputTokens", patch?.maxInputTokens),
    maxOutputTokens: pick("maxOutputTokens", patch?.maxOutputTokens),
    capabilities,
    efforts: pick("efforts", patch?.efforts),
    pricing: pick("pricing", patch?.pricing),
  };
  // Not `providerName`: it is also known for a model that the catalog does not list.
  const fields = [
    profile.name,
    profile.contextWindow,
    profile.maxInputTokens,
    profile.maxOutputTokens,
    profile.efforts,
    profile.pricing,
    ...Object.values(capabilities),
  ];
  const known = fields.some((value) => value !== null);
  return freeze({
    ...profile,
    metadata: {
      completeness: !known
        ? "unavailable"
        : fields.every((value) => value !== null)
          ? "complete"
          : "partial",
      freshness: !known ? "unknown" : stale ? "stale" : "fresh",
      fetchedAt: known ? data.fetchedAt : null,
      sourceRevision: known ? data.revision : null,
      provenance,
    },
  });
}

function providerAt(baseURL: string): Provider | undefined {
  const provider = providerFor(baseURL);
  return provider === null ? undefined : data.providers[provider];
}

/** The profile of `ref` on `baseURL` from the newest data held; no I/O. */
export function profileFor(ref: ModelRef, baseURL: string): ModelProfile {
  return build(ref, providerAt(baseURL));
}

/** The selected model's profile first, then the other models of the matched provider. */
export function profilesFor(ref: ModelRef, baseURL: string): readonly ModelProfile[] {
  const provider = providerAt(baseURL);
  return Object.freeze([
    build(ref, provider),
    ...Object.keys(provider?.models ?? {})
      .filter((modelId) => modelId !== ref.modelId)
      .map((modelId) => build({ ...ref, modelId }, provider)),
  ]);
}
