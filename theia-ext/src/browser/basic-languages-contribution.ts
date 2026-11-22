/**
 * 补齐 Monaco 自带语言（basic-languages）的语法着色。
 *
 * Theia 1.77 的 @theia/monaco-editor-core 只带 base/editor/platform，
 * 不含 basic-languages，因此 xml / js / html / sql / python / markdown 默认没有 tokenizer。
 * 这里直接复用 monaco-editor 包里的 Monarch 语言定义（纯数据，不自己写解析器），
 * 注册到 Theia 正在使用的同一个 monaco 实例上。
 *
 * 已由插件提供语法（java / scala / json 等）的语言不覆盖。
 */
import { injectable } from '@theia/core/shared/inversify';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import * as monaco from '@theia/monaco-editor-core';

import { conf as xmlConf, language as xmlLang } from 'monaco-editor/esm/vs/basic-languages/xml/xml';
import { conf as jsConf, language as jsLang } from 'monaco-editor/esm/vs/basic-languages/javascript/javascript';
import { conf as htmlConf, language as htmlLang } from 'monaco-editor/esm/vs/basic-languages/html/html';
import { conf as sqlConf, language as sqlLang } from 'monaco-editor/esm/vs/basic-languages/sql/sql';
import { conf as pyConf, language as pyLang } from 'monaco-editor/esm/vs/basic-languages/python/python';
import { conf as mdConf, language as mdLang } from 'monaco-editor/esm/vs/basic-languages/markdown/markdown';

interface BasicLanguage {
  id: string;
  extensions: string[];
  aliases?: string[];
  conf: unknown;
  language: unknown;
}

const BASIC_LANGUAGES: BasicLanguage[] = [
  { id: 'xml', extensions: ['.xml', '.xsd', '.xsl', '.xslt', '.svg'], aliases: ['XML'], conf: xmlConf, language: xmlLang },
  { id: 'javascript', extensions: ['.js', '.mjs', '.cjs'], aliases: ['JavaScript', 'js'], conf: jsConf, language: jsLang },
  { id: 'html', extensions: ['.html', '.htm'], aliases: ['HTML'], conf: htmlConf, language: htmlLang },
  { id: 'sql', extensions: ['.sql'], aliases: ['SQL'], conf: sqlConf, language: sqlLang },
  { id: 'python', extensions: ['.py'], aliases: ['Python', 'py'], conf: pyConf, language: pyLang },
  // Markdown：文件浏览器里的 .md 可以在「编辑」模式直接改，标记语法需要着色
  { id: 'markdown', extensions: ['.md', '.markdown'], aliases: ['Markdown', 'md'], conf: mdConf, language: mdLang }
];

@injectable()
export class BasicLanguagesContribution implements FrontendApplicationContribution {
  onStart(): void {
    const registered = new Set(monaco.languages.getLanguages().map(language => language.id));
    for (const entry of BASIC_LANGUAGES) {
      if (registered.has(entry.id)) {
        // 插件已提供该语言（含 tokenizer），不要覆盖
        continue;
      }
      monaco.languages.register({
        id: entry.id,
        extensions: entry.extensions,
        aliases: entry.aliases
      });
      monaco.languages.setLanguageConfiguration(entry.id, entry.conf as monaco.languages.LanguageConfiguration);
      monaco.languages.setMonarchTokensProvider(entry.id, entry.language as monaco.languages.IMonarchLanguage);
    }
  }
}
