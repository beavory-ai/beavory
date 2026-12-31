import type { ProfilePatch, ModelPricing } from "@beavory/core";

/** models.dev `context_over_200k` rates apply above this many context tokens. */
const CONTEXT_OVER_200K_TOKENS = 200000;
/** The kind of a model's `reasoning_options` that has levels; others switch reasoning on or give it a token budget. */
const EFFORT_OPTION = "effort";
const PRICING_CURRENCY = "USD";
const PRICING_BASIS = "million-tokens";

export interface ProfileData {
  revision: string;
  fetchedAt: string;
  providers: Record<string, { name: string | null; api: string | null; models: Record<string, ProfilePatch> }>;
}
/** Normalizes a models.dev `api.json` document; throws when it holds no provider. */
export function normalizeModelsDev(
  source: unknown,
  identity: { revision: string; fetchedAt: string },
): ProfileData {
  if (!source || typeof source !== "object" || Array.isArray(source))
    throw Error("Invalid models.dev document");
  const providers: ProfileData["providers"] = {};
  const positive = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) && value > 0
      ? value
      : null;
  const rate = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0
      ? value
      : null;
  const capability = (value: unknown) =>
    typeof value === "boolean" ? value : null;
  const efforts = (model: any): string[] | null => {
    if (model.reasoning === false) return [];
    if (!Array.isArray(model.reasoning_options)) return null;
    const levels = model.reasoning_options.find((option: any) => option?.type === EFFORT_OPTION)?.values;
    return Array.isArray(levels) ? levels.filter((level) => typeof level === "string") : [];
  };
  for (const [providerId, provider] of Object.entries(
    source as Record<string, any>,
  )) {
    if (
      !provider ||
      typeof provider !== "object" ||
      !provider.models ||
      typeof provider.models !== "object" ||
      Array.isArray(provider.models)
    )
      continue;
    const models: Record<string, ProfilePatch> = {};
    for (const [modelId, value] of Object.entries(provider.models)) {
      const model = value as any;
      if (!model || typeof model !== "object") continue;
      const cost =
        model.cost && typeof model.cost === "object" && !Array.isArray(model.cost)
          ? model.cost
          : null,
        conditions: NonNullable<ModelPricing["tiers"]>[number][] = [];
      if (cost?.context_over_200k)
        conditions.push({
          condition: { contextTokens: { gt: CONTEXT_OVER_200K_TOKENS } },
          rates: cost.context_over_200k,
        });
      if (cost?.tiers)
        conditions.push(
          ...(Array.isArray(cost.tiers)
            ? cost.tiers
            : Object.entries(cost.tiers)
          ).map((tier: unknown, index: number) => ({
            condition: { source: "models.dev", tier: index },
            rates: tier as any,
          })),
        );
      if (cost?.input_audio !== undefined || cost?.output_audio !== undefined)
        conditions.push({
          condition: { modality: "audio" },
          rates: Object.fromEntries(
            Object.entries({
              input: cost.input_audio,
              output: cost.output_audio,
            }).filter(([, v]) => v !== undefined),
          ) as any,
        });
      const rates = {
        input: rate(cost?.input),
        output: rate(cost?.output),
        cacheRead: rate(cost?.cache_read),
        cacheWrite: rate(cost?.cache_write),
        reasoning: rate(cost?.reasoning),
      };
      models[modelId] = {
        name: typeof model.name === "string" ? model.name : null,
        contextWindow: positive(model.limit?.context),
        maxInputTokens: positive(model.limit?.input),
        maxOutputTokens: positive(model.limit?.output),
        capabilities: {
          tools: capability(model.tool_call),
          reasoning: capability(model.reasoning),
          structuredOutput: capability(model.structured_output),
          imageInput: Array.isArray(model.modalities?.input)
            ? model.modalities.input.includes("image")
            : null,
          audioInput: Array.isArray(model.modalities?.input)
            ? model.modalities.input.includes("audio")
            : null,
          audioOutput: Array.isArray(model.modalities?.output)
            ? model.modalities.output.includes("audio")
            : null,
        },
        efforts: efforts(model),
        // A cost without one usable rate or tier says nothing about price.
        pricing:
          conditions.length || Object.values(rates).some((value) => value !== null)
            ? {
              currency: PRICING_CURRENCY,
              basis: PRICING_BASIS,
              type: conditions.length ? "tiered" : "flat",
              ...rates,
              ...(conditions.length ? { tiers: conditions } : {}),
            }
            : null,
      };
    }
    providers[providerId] = {
      name: typeof provider.name === "string" ? provider.name : null,
      api: typeof provider.api === "string" ? provider.api : null,
      models,
    };
  }
  if (!Object.keys(providers).length)
    throw Error("models.dev document contains no providers");
  return { ...identity, providers };
}
