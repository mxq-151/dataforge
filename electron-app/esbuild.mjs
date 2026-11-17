/**
 * This file can be edited to adjust the ESBuild build process.
 * To reset, delete this file and rerun theia build again.
 */
import { browserOptions, watch, __dirname as appDir, join } from './gen-esbuild.browser.mjs';
import { nodeOptions } from './gen-esbuild.node.mjs';
import { electronOptions } from './gen-esbuild.electron.mjs';
import { copy } from 'esbuild-plugin-copy';
import esbuild from 'esbuild';

// 调度画布/侧栏按 ./images/task-icons/<type>.png 引用图标（相对路径，兼容 file:// 与 http://）。
// 图标源文件放在仓库根 assets/task-icons，构建时复制进前端产物 lib/frontend/images/task-icons。
browserOptions.plugins.push(copy({
    assets: [{
        from: join(appDir, '..', 'assets', 'task-icons', '*'),
        to: join(appDir, 'lib', 'frontend', 'images', 'task-icons')
    }]
}));

const browserContext = await esbuild.context(browserOptions);
const nodeContext = await esbuild.context(nodeOptions);
const electronContext = await esbuild.context(electronOptions);

if (watch) {
    await Promise.all([
        browserContext.watch(),
        nodeContext.watch(),
        electronContext.watch(),
    ]);
} else {
    try {
        await browserContext.rebuild();
        await browserContext.dispose();
        await nodeContext.rebuild();
        await nodeContext.dispose();
        await electronContext.rebuild();
        await electronContext.dispose();
    } catch {
        process.exit(1);
    }
}
