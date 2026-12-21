import { defineConfig } from "vitest/config"
import path from "node:path"

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@dataforge\/contracts\/(.*)$/, replacement: `${path.resolve(import.meta.dirname, "../contracts/src")}/$1` },
      { find: /^@dataforge\/contracts$/, replacement: path.resolve(import.meta.dirname, "../contracts/src/index.ts") },
      { find: /^@\/(.*)$/, replacement: `${path.resolve(import.meta.dirname, "src")}/$1` },
    ],
  },
  test: {
    include: ["test/**/*.test.ts"],
    setupFiles: ["test/support/cleanup.ts"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
})
