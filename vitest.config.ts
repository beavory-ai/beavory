import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";
const path = (name: string) => fileURLToPath(new URL(name, import.meta.url));
// Live provider tests are collected only under `vitest --mode live` (pnpm test:live).
const LIVE_MODE = "live";
export default defineConfig(({ mode }) => ({
  resolve: {
    alias: [
      { find: "@tessar/auth-api-key", replacement: path("./integrations/auth/api-key/src/index.ts") },
      { find: "@tessar/auth-jwt", replacement: path("./integrations/auth/jwt/src/index.ts") },
      { find: "@tessar/auth-google", replacement: path("./integrations/auth/google/src/index.ts") },
      { find: "@tessar/auth-clerk", replacement: path("./integrations/auth/clerk/src/index.ts") },
      { find: "@tessar/auth-better-auth", replacement: path("./integrations/auth/better-auth/src/index.ts") },
      { find: "@tessar/client", replacement: path("./packages/client/src/index.ts") },
      { find: "@tessar/server/hono", replacement: path("./packages/server/src/framework/hono.ts") },
      { find: "@tessar/server/express", replacement: path("./packages/server/src/framework/express.ts") },
      { find: "@tessar/server/fastify", replacement: path("./packages/server/src/framework/fastify.ts") },
      { find: "@tessar/server", replacement: path("./packages/server/src/index.ts") },
      { find: "@tessar/rag/testing/vector-store-conformance", replacement: path("./packages/rag/src/testing/vector-store-conformance.ts") },
      { find: "@tessar/rag/testing", replacement: path("./packages/rag/src/testing/index.ts") },
      { find: "@tessar/rag", replacement: path("./packages/rag/src/index.ts") },
      { find: "@tessar/graph/testing", replacement: path("./packages/graph/src/testing/index.ts") },
      { find: "@tessar/graph", replacement: path("./packages/graph/src/index.ts") },
      { find: "@tessar/logger", replacement: path("./plugins/logger/src/index.ts") },
      { find: "@tessar/code-mode", replacement: path("./plugins/code-mode/src/index.ts") },
      { find: "@tessar/sandbox/testing", replacement: path("./packages/sandbox/src/testing/index.ts") },
      { find: "@tessar/sandbox", replacement: path("./packages/sandbox/src/index.ts") },
      { find: "@tessar/opentelemetry", replacement: path("./packages/opentelemetry/src/index.ts") },
      { find: "@tessar/core/testing/storage-conformance", replacement: path("./packages/core/src/testing/storage-conformance.ts") },
      { find: "@tessar/core/testing", replacement: path("./packages/core/src/testing/index.ts") },
      { find: "@tessar/core/tool", replacement: path("./packages/core/src/tools/index.ts") },
      { find: "@tessar/core/plugin", replacement: path("./packages/core/src/plugins/node/index.ts") },
      { find: "@tessar/core", replacement: path("./packages/core/src/index.ts") },
      { find: "@tessar/libsql/graph", replacement: path("./plugins/database/libsql/src/graph.ts") },
      { find: "@tessar/libsql/vector", replacement: path("./plugins/database/libsql/src/vector.ts") },
      { find: "@tessar/libsql", replacement: path("./plugins/database/libsql/src/index.ts") },
      { find: "@tessar/postgresql/graph", replacement: path("./plugins/database/postgresql/src/graph.ts") },
      { find: "@tessar/postgresql/vector", replacement: path("./plugins/database/postgresql/src/vector.ts") },
      { find: "@tessar/postgresql", replacement: path("./plugins/database/postgresql/src/index.ts") },
      { find: "@tessar/mongodb/graph", replacement: path("./plugins/database/mongodb/src/graph.ts") },
      { find: "@tessar/mongodb/vector", replacement: path("./plugins/database/mongodb/src/vector.ts") },
      { find: "@tessar/mongodb", replacement: path("./plugins/database/mongodb/src/index.ts") },
      { find: "@tessar/openai", replacement: path("./packages/openai/src/index.ts") },
    ]
  },
  test: { include: mode === LIVE_MODE ? ["tests/live/**/*.test.ts"] : ["packages/*/test/**/*.test.ts", "integrations/auth/*/test/**/*.test.ts", "plugins/*/test/**/*.test.ts", "plugins/database/*/test/**/*.test.ts", "tests/integration/**/*.test.ts"], testTimeout: 15000 }
}));
