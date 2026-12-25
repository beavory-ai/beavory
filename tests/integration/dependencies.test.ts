import { expect, test } from "vitest";
import { readFileSync } from "node:fs";

const DATABASE_PACKAGES = ["libsql", "postgresql", "mongodb"];
const manifest = (
  name: string,
  directory = DATABASE_PACKAGES.includes(name) ? "plugins/database" : "packages",
) => JSON.parse(readFileSync(new URL(`../../${directory}/${name}/package.json`, import.meta.url), "utf8"));
const EXTENSIONS = ["openai", "libsql", "postgresql", "mongodb", "opentelemetry", "rag", "typesafe", "server"];

test.each(EXTENSIONS)("%s shares a compatible application core instead of pinning a private core", name => {
  const pkg = manifest(name);
  expect(pkg.dependencies?.["@beavory/core"]).toBeUndefined();
  expect(pkg.peerDependencies?.["@beavory/core"]).toBe("workspace:^");
  expect(pkg.peerDependenciesMeta?.["@beavory/core"]?.optional).not.toBe(true);
  expect(pkg.devDependencies?.["@beavory/core"]).toBe("workspace:*");
});

test("CLI keeps a compatible runtime core and client depends only on the application's zod", () => {
  expect(manifest("cli").dependencies["@beavory/core"]).toBe("workspace:^");
  const client = manifest("client");
  expect(Object.keys(client.dependencies ?? {})).toEqual([]);
  expect(client.peerDependencies).toEqual({ zod: "^4.6.7" });
  expect(client.devDependencies).toEqual({ zod: "^4.6.7" });
});

test("test runner and feature-specific peers do not install by default", () => {
  const core = manifest("core");
  expect(core.peerDependencies.vitest).toBe("^5.0.4");
  expect(core.peerDependenciesMeta.vitest.optional).toBe(true);
  expect(core.dependencies?.vitest).toBeUndefined();
  const logger = manifest("logger", "plugins");
  expect(logger.dependencies?.["@beavory/core"]).toBeUndefined();
  expect(logger.peerDependencies["@beavory/core"]).toBe("workspace:^");
  expect(logger.peerDependenciesMeta["@beavory/core"].optional).toBe(true);
  for (const [name, driver] of [["libsql", "libsql"], ["postgresql", "pg"], ["mongodb", "mongodb"]]) {
    const pkg = manifest(name!);
    expect(pkg.peerDependenciesMeta[driver!].optional).toBe(true);
    expect(pkg.peerDependenciesMeta["@beavory/rag"].optional).toBe(true);
    expect(pkg.dependencies?.[driver!]).toBeUndefined();
    expect(pkg.dependencies?.["@beavory/rag"]).toBeUndefined();
  }
});
