import { defineConfig } from 'vitest/config';

/**
 * dsh-kit 的确定性单测（纯 Node）。
 *
 * 与根 `npm test`（theia-ext 的 node:test）分开：dsh-kit 用 vitest 的
 * describe/it/expect 与 zod schema，不依赖 DOM，也不进 Theia 的构建产物。
 */
export default defineConfig({
  test: {
    environment: 'node',
    setupFiles: ['dsh-kit/shared/test/setup.ts'],
    include: ['dsh-kit/**/*.{test,spec}.ts'],
    exclude: ['node_modules/**', 'resources/**', 'theia-ext/lib/**'],
  },
});
