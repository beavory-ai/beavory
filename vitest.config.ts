import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";
const path = (name: string) => fileURLToPath(new URL(name, import.meta.url));
// Live provider tests are collected only under `vitest --mode live` (pnpm test:live).
const LIVE_MODE = "live";
export default defineConfig(({ mode }) => ({
  resolve: {
    alias: [
      { find: "@beavory/auth-api-key", replacement: path("./integrations/auth/api-key/src/index.ts") },
      { find: "@beavory/auth-jwt", replacement: path("./integrations/auth/jwt/src/index.ts") },
      { find: "@beavory/auth-google", replacement: path("./integrations/auth/google/src/index.ts") },
      { find: "@beavory/auth-clerk", replacement: path("./integrations/auth/clerk/src/index.ts") },
      { find: "@beavory/auth-better-auth", replacement: path("./integrations/auth/better-auth/src/index.ts") },
      { find: "@beavory/client", replacement: path("./packages/client/src/index.ts") },
      { find: "@beavory/server/hono", replacement: path("./packages/server/src/framework/hono.ts") },
      { find: "@beavory/server/express", replacement: path("./packages/server/src/framework/express.ts") },
      { find: "@beavory/server/fastify", replacement: path("./packages/server/src/framework/fastify.ts") },
      { find: "@beavory/server", replacement: path("./packages/server/src/index.ts") },
      { find: "@beavory/rag/testing/vector-store-conformance", replacement: path("./packages/rag/src/testing/vector-store-conformance.ts") },
      { find: "@beavory/rag/testing", replacement: path("./packages/rag/src/testing/index.ts") },
      { find: "@beavory/rag", replacement: path("./packages/rag/src/index.ts") },
      { find: "@beavory/evals/testing", replacement: path("./packages/evals/src/testing/index.ts") },
      { find: "@beavory/evals", replacement: path("./packages/evals/src/index.ts") },
      { find: "@beavory/graph/testing", replacement: path("./packages/graph/src/testing/index.ts") },
      { find: "@beavory/graph", replacement: path("./packages/graph/src/index.ts") },
      { find: "@beavory/logger", replacement: path("./plugins/logger/src/index.ts") },
      { find: "@beavory/code-mode", replacement: path("./plugins/code-mode/src/index.ts") },
      { find: "@beavory/sandbox/testing", replacement: path("./packages/sandbox/src/testing/index.ts") },
      { find: "@beavory/sandbox", replacement: path("./packages/sandbox/src/index.ts") },
      { find: "@beavory/opentelemetry", replacement: path("./packages/opentelemetry/src/index.ts") },
      { find: "@beavory/core/testing/storage-conformance", replacement: path("./packages/core/src/testing/storage-conformance.ts") },
      { find: "@beavory/core/testing", replacement: path("./packages/core/src/testing/index.ts") },
      { find: "@beavory/core/tool", replacement: path("./packages/core/src/tools/index.ts") },
      { find: "@beavory/core/plugin", replacement: path("./packages/core/src/plugins/node/index.ts") },
      { find: "@beavory/core", replacement: path("./packages/core/src/index.ts") },
      { find: "@beavory/libsql/evals", replacement: path("./plugins/database/libsql/src/evals.ts") },
      { find: "@beavory/libsql/graph", replacement: path("./plugins/database/libsql/src/graph.ts") },
      { find: "@beavory/libsql/vector", replacement: path("./plugins/database/libsql/src/vector.ts") },
      { find: "@beavory/libsql", replacement: path("./plugins/database/libsql/src/index.ts") },
      { find: "@beavory/postgresql/evals", replacement: path("./plugins/database/postgresql/src/evals.ts") },
      { find: "@beavory/postgresql/graph", replacement: path("./plugins/database/postgresql/src/graph.ts") },
      { find: "@beavory/postgresql/vector", replacement: path("./plugins/database/postgresql/src/vector.ts") },
      { find: "@beavory/postgresql", replacement: path("./plugins/database/postgresql/src/index.ts") },
      { find: "@beavory/mongodb/evals", replacement: path("./plugins/database/mongodb/src/evals.ts") },
      { find: "@beavory/mongodb/graph", replacement: path("./plugins/database/mongodb/src/graph.ts") },
      { find: "@beavory/mongodb/vector", replacement: path("./plugins/database/mongodb/src/vector.ts") },
      { find: "@beavory/mongodb", replacement: path("./plugins/database/mongodb/src/index.ts") },
      { find: "@beavory/openai", replacement: path("./packages/openai/src/index.ts") },
    ]
  },
  test: { include: mode === LIVE_MODE ? ["tests/live/**/*.test.ts"] : ["packages/*/test/**/*.test.ts", "apps/*/test/**/*.test.ts", "integrations/auth/*/test/**/*.test.ts", "plugins/*/test/**/*.test.ts", "plugins/database/*/test/**/*.test.ts", "tests/integration/**/*.test.ts"], testTimeout: 15000 }
}));
