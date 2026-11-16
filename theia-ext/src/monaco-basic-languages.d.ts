/**
 * monaco-editor 的 basic-languages 数据模块（xml.js 等）只发布了 JS，没有配套 .d.ts。
 * 这里声明它们的形状：每个语言模块导出 conf（语言配置）与 language（Monarch tokenizer）。
 */
declare module 'monaco-editor/esm/vs/basic-languages/*' {
    export const conf: unknown;
    export const language: unknown;
}
