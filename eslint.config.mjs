import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';

/**
 * DataForge ESLint 配置（flat config）。
 *
 * 取舍：不整体套用 `recommended`（存量代码会一次产生数千条告警，无法在本次收敛），
 * 只启用能发现真实缺陷、且存量代码可清零的规则；格式统一交给 Prettier。
 */
export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/lib/**',
      '**/.test-dist/**',
      '**/src-gen/**',
      '**/plugins/**',
      '**/screenshots/**',
      '**/*.d.ts',
    ],
  },
  {
    files: ['theia-ext/src/**/*.{ts,tsx}'],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        ecmaFeatures: { jsx: true },
        sourceType: 'module',
      },
    },
    plugins: {
      '@typescript-eslint': tseslint.plugin,
      'react-hooks': reactHooks,
    },
    rules: {
      'no-debugger': 'error',
      'no-dupe-args': 'error',
      'no-dupe-keys': 'error',
      'no-unreachable': 'error',
      'no-fallthrough': 'error',
      'no-unsafe-negation': 'error',
      'react-hooks/rules-of-hooks': 'error',
      // 存量代码大量使用「依赖数组不全」的写法，先作为告警暴露，不阻塞构建
      'react-hooks/exhaustive-deps': 'warn',
      '@typescript-eslint/no-unused-vars': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
    },
  }
);
