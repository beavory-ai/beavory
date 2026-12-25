import { fail } from "../errors.js";
import { immutable, type Clock } from "../helpers/json.js";
import type { Model } from "./profile.js";
import type {
  ModelAdapter,
  ModelProviderRegistration,
  ModelRef,
} from "./contract.js";
import { ProfileResolver } from "./resolver.js";
import { canonicalJson } from "../state/commit.js";
import { matchingAdapter } from "./stream.js";

const DISPOSED = "Disposed";
/** A provider's metadata lookup is abandoned after this long. */
const METADATA_TIMEOUT_MS = 3000;
/** Model handles retained per registry; the oldest is evicted first. */
export const MAX_MODEL_HANDLES = 1024;
export class ModelRegistry {
  private readonly providers = new Map<string, ModelProviderRegistration>();
  private readonly handles = new Map<string, Model>();
  private readonly connections = new Map<string, ModelAdapter>();
  private readonly shutdown = new AbortController();
  readonly resolver: ProfileResolver;
  constructor(options: { clock?: Clock } = {}) {
    this.resolver = new ProfileResolver(options);
  }
  registerProvider(provider: ModelProviderRegistration): () => void {
    if (this.shutdown.signal.aborted) fail(DISPOSED, "Model registry closed");
    if (this.providers.has(provider.id))
      fail("RegistrationConflict", "Provider already registered");
    const registration: ModelProviderRegistration = {
      id: provider.id,
      create: provider.create.bind(provider),
      metadata: provider.metadata,
    };
    this.providers.set(provider.id, registration);
    return () => {
      if (this.providers.get(provider.id) !== registration) return;
      this.providers.delete(provider.id);
      this.resolver.remove(registration);
      for (const [key, handle] of this.handles)
        if (handle.ref.providerId === provider.id) this.handles.delete(key);
      for (const [key, adapter] of this.connections)
        if (adapter.ref.providerId === provider.id)
          this.connections.delete(key);
    };
  }
  get(ref: ModelRef): Model {
    if (this.shutdown.signal.aborted) fail(DISPOSED, "Model registry closed");
    const provider = this.providers.get(ref.providerId);
    if (!provider) fail("MissingProvider", "Provider is not registered");
    const key = JSON.stringify([
      ref.providerId,
      ref.modelId,
      ref.connectionId ?? null,
    ]);
    const existing = this.handles.get(key);
    if (existing) return existing;
    const identity = immutable(ref);
    const adapter: ModelAdapter & Partial<Model> = provider.create(ref.modelId);
    // An adapter that implements Model (as @beavory/openai's does) owns the profiles of its own connection.
    const owner =
      typeof adapter.profile === "function" &&
        typeof adapter.refreshProfile === "function" &&
        (ref.connectionId === undefined || adapter.ref.connectionId === ref.connectionId)
        ? (adapter as ModelAdapter & Model)
        : null;
    const signal = (options: { signal?: AbortSignal }) =>
      AbortSignal.any([this.shutdown.signal, ...(options.signal ? [options.signal] : [])]);
    const resolver = this.resolver;
    const model: Model = Object.freeze(
      owner
        ? {
          ref: identity,
          profile: () => owner.profile(),
          refreshProfile: (options: { signal?: AbortSignal } = {}) =>
            owner.refreshProfile({ signal: signal(options) }),
          ...(owner.models ? { models: () => owner.models!() } : {}),
        }
        : {
          ref: identity,
          profile: () => resolver.current(identity, provider),
          refreshProfile: (options: { signal?: AbortSignal } = {}) =>
            resolver.resolve(
              identity,
              provider,
              AbortSignal.any([signal(options), AbortSignal.timeout(METADATA_TIMEOUT_MS)]),
            ),
        },
    );
    if (this.handles.size >= MAX_MODEL_HANDLES)
      this.handles.delete(this.handles.keys().next().value!);
    this.handles.set(key, model);
    return model;
  }
  retain(adapter: ModelAdapter): void {
    if (adapter.ref.connectionId === undefined) return;
    const key = JSON.stringify([
      adapter.ref.providerId,
      adapter.ref.connectionId,
    ]);
    const existing = this.connections.get(key);
    if (
      existing &&
      canonicalJson(existing.connection ?? null) !==
      canonicalJson(adapter.connection ?? null)
    )
      fail(
        "ModelContextIncompatible",
        "Connection ID already identifies a different endpoint or protocol",
      );
    this.connections.set(key, adapter);
  }
  resolve(ref: ModelRef) {
    if (this.shutdown.signal.aborted) fail(DISPOSED, "Model registry closed");
    const retained = this.connections.get(
      JSON.stringify([ref.providerId, ref.connectionId]),
    );
    const provider = this.providers.get(ref.providerId);
    if (!retained && !provider)
      fail("MissingProvider", "Provider is not registered");
    const adapter = retained
      ? retained.ref.modelId === ref.modelId
        ? retained
        : (retained.withModel?.(ref.modelId) ?? provider?.create(ref.modelId))
      : provider!.create(ref.modelId);
    if (!adapter)
      fail(
        "UnsupportedModelSelection",
        "This adapter cannot select another model ID",
      );
    return matchingAdapter(adapter, ref);
  }
  dispose(): void {
    this.shutdown.abort();
    this.providers.clear();
    this.handles.clear();
    this.connections.clear();
    this.resolver.clear();
  }
}
