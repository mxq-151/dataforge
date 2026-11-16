/**
 * JSON 语法着色。
 *
 * monaco-editor-core（Theia 1.77 使用的版本）不含 JSON 语言特性，basic-languages 里也没有 json，
 * 因此这里使用 VS Code 官方的 JSON TextMate 语法（MIT），通过 Theia 的 TextMate 注册机制挂上，
 * 不自己写解析器，也不引入 JSON language server（避免与 schema 校验冲突）。
 */
import { injectable } from '@theia/core/shared/inversify';
import * as monaco from '@theia/monaco-editor-core';
import { LanguageGrammarDefinitionContribution, TextmateRegistry } from '@theia/monaco/lib/browser/textmate';

import jsonGrammar from './grammars/json.tmLanguage.json';

@injectable()
export class JsonGrammarContribution implements LanguageGrammarDefinitionContribution {

    registerTextmateLanguage(registry: TextmateRegistry): void {
        // TextMate 的 tokenizer 需要语言本身先存在，否则 setTokensProvider 无处可挂
        if (!monaco.languages.getLanguages().some(language => language.id === 'json')) {
            monaco.languages.register({
                id: 'json',
                extensions: ['.json'],
                aliases: ['JSON']
            });
        }

        registry.registerTextmateGrammarScope('source.json', {
            getGrammarDefinition: async () => ({
                format: 'json',
                content: jsonGrammar
            })
        });
        registry.mapLanguageIdToTextmateGrammar('json', 'source.json');
    }
}
