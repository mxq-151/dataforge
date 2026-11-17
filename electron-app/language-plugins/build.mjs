/**
 * 构建 DataForge 自带的本地语言扩展，输出到 electron-app/plugins/ 下，
 * 由 Theia 的 --plugins=local-dir:./plugins 像普通 VS Code 扩展一样加载。
 */
import { build } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

for (const name of ['dataforge-python', 'dataforge-scala']) {
    const source = join(here, name);
    const target = join(here, '..', 'plugins', name);

    await mkdir(target, { recursive: true });
    await build({
        entryPoints: [join(source, 'extension.js')],
        outfile: join(target, 'extension.js'),
        bundle: true,
        platform: 'node',
        format: 'cjs',
        target: 'node18',
        external: ['vscode'],
        logLevel: 'info'
    });
    await copyFile(join(source, 'package.json'), join(target, 'package.json'));
    console.log(`[language-plugins] 已生成 ${target}`);
}
