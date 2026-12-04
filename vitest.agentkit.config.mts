import { defineConfig } from 'vitest/config';

/**
 * agentkit 的确定性单测（纯 Node）。
 *
 * 与根 `npm test`（theia-ext 的 node:test）分开：agentkit 用 vitest 的
 * describe/it/expect 与 zod schema，不依赖 DOM，也不进 Theia 的构建产物。
 */
export default defineConfig({
  test: {
    environment: 'node',
    setupFiles: ['agentkit/agents/shared/test/setup.ts'],
    include: ['agentkit/**/*.{test,spec}.ts'],
    exclude: ['node_modules/**', 'resources/**', 'theia-ext/lib/**'],
  },
});
