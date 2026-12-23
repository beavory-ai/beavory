import { normalizeModelsDev } from "../packages/openai/src/models-dev.ts";
import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";

const MODELS_DEV_URL = "https://models.dev/api.json";
const BUNDLED_PROVIDER = "openai";
const option = (name) => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
};
const source = option("--source");
const output =
  option("--out") ?? new URL("../packages/openai/src/profiles.json", import.meta.url);
let raw;
if (source) raw = await readFile(source, "utf8");
else {
  const response = await fetch(MODELS_DEV_URL);
  if (!response.ok) throw Error("models.dev answered HTTP " + response.status);
  raw = await response.text();
}
const data = normalizeModelsDev(JSON.parse(raw), {
  revision: "sha256:" + createHash("sha256").update(raw).digest("hex"),
  fetchedAt: new Date().toISOString(),
});
const provider = data.providers[BUNDLED_PROVIDER];
if (!Object.keys(provider?.models ?? {}).length)
  throw Error("models.dev has no " + BUNDLED_PROVIDER + " models");
await writeFile(
  output,
  JSON.stringify({ ...data, providers: { [BUNDLED_PROVIDER]: provider } }, null, 2) + "\n",
);
console.log(
  "Bundled " + Object.keys(provider.models).length + " OpenAI models; " + data.revision,
);
