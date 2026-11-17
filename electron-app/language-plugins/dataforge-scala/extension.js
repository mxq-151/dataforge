/**
 * DataForge Scala 语言扩展（Metals，按 app 路由）。
 *
 * Theia 只给插件宿主一个工作区根（~/.dataforge）。官方 scalameta.metals 扩展
 * 会用这个根启动 Metals，把整个数据目录当成 build root，产生无关索引和
 * “no target” 噪音。
 *
 * 这里按文件路径路由：只有打开 <project>/spark-app 或 <project>/flink-app 下的
 * Scala 文件时，才以该 app 目录为 workspaceFolder 启动一个 Metals 实例；
 * 两个 app 各一个实例，互不影响。默认状态不启动任何 Metals。
 *
 * 运行时全部来自 ~/.dataforge/toolchain，不写 shell 配置、不改系统 PATH、
 * 不修改用户 pom.xml。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const vscode = require('vscode');
const { LanguageClient, TransportKind } = require('vscode-languageclient/node');

const APP_DIRS = ['spark-app', 'flink-app'];
const DATA_FORGE_HOME = path.join(os.homedir(), '.dataforge');
const TOOLCHAIN = path.join(DATA_FORGE_HOME, 'toolchain');

/** @type {Map<string, { client: import('vscode-languageclient/node').LanguageClient, root: string }>} */
const clients = new Map();
const reportedErrors = new Set();
/**
 * Metals 会在 executeCommandProvider 里公布客户端命令（如 debug-adapter-start）。
 * vscode-languageclient 启动时会把它们注册成 VS Code 命令；Theia 的命令注册表
 * 遇到重复 id 会直接抛错。两个 app 共用同一套 Metals 命令名，因此第二个实例
 * 启动前需要跳过已注册的命令，否则 initialize 会失败。
 */
const serverCommands = new Set();
let queue = Promise.resolve();

async function startClient(client) {
    const original = vscode.commands.registerCommand;
    if (serverCommands.size > 0) {
        vscode.commands.registerCommand = (id, callback, thisArg) => {
            if (serverCommands.has(id)) {
                return new vscode.Disposable(() => undefined);
            }
            return original.call(vscode.commands, id, callback, thisArg);
        };
    }
    try {
        await client.start();
        const capabilities = client.initializeResult && client.initializeResult.capabilities;
        const commands = (capabilities && capabilities.executeCommandProvider && capabilities.executeCommandProvider.commands) || [];
        commands.forEach(command => serverCommands.add(command));
    } finally {
        if (serverCommands.size > 0) {
            vscode.commands.registerCommand = original;
        }
    }
}

function existFile(p) {
    try {
        return fs.statSync(p).isFile();
    } catch {
        return false;
    }
}

function realRoot(root) {
    try {
        return fs.realpathSync(root);
    } catch {
        return root;
    }
}

/** 从文件路径向上找最近的 spark-app / flink-app 目录（必须自带 pom.xml）。 */
function findAppRoot(filePath) {
    let dir = path.dirname(filePath);
    while (dir && dir !== path.dirname(dir)) {
        if (APP_DIRS.includes(path.basename(dir)) && existFile(path.join(dir, 'pom.xml'))) {
            return realRoot(dir);
        }
        if (dir === DATA_FORGE_HOME) {
            break;
        }
        dir = path.dirname(dir);
    }
    return undefined;
}

function resolveMetalsLauncher() {
    const candidates = [
        process.env.DATAFORGE_METALS_LAUNCHER,
        path.join(TOOLCHAIN, 'metals', 'metals')
    ].filter(Boolean);
    return candidates.find(existFile);
}

function javaVersionOf(home) {
    try {
        const release = fs.readFileSync(path.join(home, 'release'), 'utf8');
        const match = release.match(/JAVA_VERSION="([^"]+)"/);
        return match ? match[1] : undefined;
    } catch {
        return undefined;
    }
}

/** JDK 17：显式配置优先，其次 JAVA_HOME，最后扫系统安装目录。 */
function resolveJdk17() {
    const explicit = process.env.DATAFORGE_JDK17_HOME;
    if (explicit && existFile(path.join(explicit, 'bin', 'java'))) {
        return explicit;
    }
    const candidates = [process.env.JAVA_HOME, '/Library/Java/JavaVirtualMachines/jdk-17.jdk/Contents/Home']
        .filter(Boolean);
    for (const home of candidates) {
        if (existFile(path.join(home, 'bin', 'java')) && /^17(\.|$)/.test(javaVersionOf(home) || '')) {
            return home;
        }
    }
    const base = '/Library/Java/JavaVirtualMachines';
    try {
        for (const name of fs.readdirSync(base)) {
            if (!/17/.test(name)) {
                continue;
            }
            const home = path.join(base, name, 'Contents', 'Home');
            if (existFile(path.join(home, 'bin', 'java')) && /^17(\.|$)/.test(javaVersionOf(home) || '')) {
                return home;
            }
        }
    } catch {
        // 没有该目录时忽略
    }
    return undefined;
}

/** Maven：显式配置 > 工具链 apache-maven-* > MAVEN_HOME。 */
function resolveMaven() {
    const explicit = process.env.DATAFORGE_MAVEN_SCRIPT;
    if (explicit && existFile(explicit)) {
        return explicit;
    }
    try {
        const dirs = fs.readdirSync(TOOLCHAIN)
            .filter(name => name.startsWith('apache-maven-'))
            .sort()
            .reverse();
        for (const name of dirs) {
            const bin = path.join(TOOLCHAIN, name, 'bin', 'mvn');
            if (existFile(bin)) {
                return bin;
            }
        }
    } catch {
        // 工具链目录不存在时继续尝试 MAVEN_HOME
    }
    if (process.env.MAVEN_HOME) {
        const bin = path.join(process.env.MAVEN_HOME, 'bin', 'mvn');
        if (existFile(bin)) {
            return bin;
        }
    }
    return undefined;
}

function reportOnce(key, message) {
    if (reportedErrors.has(key)) {
        return;
    }
    reportedErrors.add(key);
    vscode.window.showErrorMessage(message);
}

function buildServerEnv(jdk) {
    const maven = resolveMaven();
    const extraPath = [path.join(jdk, 'bin')];
    if (maven) {
        extraPath.push(path.dirname(maven));
    }
    return {
        env: {
            ...process.env,
            JAVA_HOME: jdk,
            PATH: [...extraPath, process.env.PATH || ''].filter(Boolean).join(path.delimiter)
        }
    };
}

function resolveMetalsSettings(jdk, maven) {
    return {
        javaHome: jdk,
        mavenScript: maven,
        javaVersion: '17'
    };
}

function createClient(root) {
    const jdk = resolveJdk17();
    if (!jdk) {
        reportOnce(`jdk:${root}`, 'DataForge: 未找到 JDK 17，Metals 无法启动。请安装 JDK 17，或设置 DATAFORGE_JDK17_HOME 指向 JDK 17 安装目录。');
        return undefined;
    }
    const launcher = resolveMetalsLauncher();
    if (!launcher) {
        reportOnce(`metals:${root}`, `DataForge: 未找到 Metals 启动器（${path.join(TOOLCHAIN, 'metals', 'metals')}）。请把 coursier 启动器放到该路径，或设置 DATAFORGE_METALS_LAUNCHER。`);
        return undefined;
    }
    const maven = resolveMaven();
    if (!maven) {
        reportOnce(`maven:${root}`, `DataForge: 未找到 Maven（${path.join(TOOLCHAIN, 'apache-maven-*', 'bin', 'mvn')}）。Metals 无法导入 Maven 工程，请安装到工具链或设置 DATAFORGE_MAVEN_SCRIPT。`);
        return undefined;
    }

    const name = path.basename(root);
    const settings = resolveMetalsSettings(jdk, maven);
    const appPath = root.replace(/\\/g, '/');
    const client = new LanguageClient(
        `dataforge-metals-${name}-${crypto.createHash('md5').update(root).digest('hex').slice(0, 8)}`,
        `Metals (${name})`,
        {
            command: launcher,
            args: ['-J-Dmetals.client=vscode'],
            transport: TransportKind.stdio,
            options: { cwd: root, ...buildServerEnv(jdk) }
        },
        {
            documentSelector: [{ scheme: 'file', language: 'scala', pattern: `${appPath}/**` }],
            workspaceFolder: { uri: vscode.Uri.file(root), name, index: 0 },
            outputChannelName: `Metals (${name})`,
            progressOnInitialization: true,
            initializationOptions: {
                compilerOptions: {
                    completionCommand: 'editor.action.triggerSuggest',
                    parameterHintsCommand: 'editor.action.triggerParameterHints'
                },
                statusBarProvider: 'off'
            },
            middleware: {
                workspace: {
                    configuration: (params, token, next) => {
                        const items = params.items || [];
                        const ours = items.every(item => !item.section || item.section === 'metals' || item.section.startsWith('metals.'));
                        if (!ours) {
                            return next(params, token);
                        }
                        return items.map(item => {
                            if (!item.section || item.section === 'metals') {
                                return settings;
                            }
                            const key = item.section.split('.').slice(1).join('.');
                            return Object.prototype.hasOwnProperty.call(settings, key) ? settings[key] : null;
                        });
                    }
                }
            }
        }
    );

    return { client, root };
}

/**
 * Metals 只有在客户端请求导入后才会为 Maven 工程生成 .bloop 配置并连接 Bloop。
 * 已有 .bloop 时跳过，避免每次启动重复导入；失败只写日志，不伪造成功。
 */
async function ensureBuildImported(client, root) {
    if (fs.existsSync(path.join(root, '.bloop'))) {
        return;
    }
    const capabilities = client.initializeResult && client.initializeResult.capabilities;
    const commands = (capabilities && capabilities.executeCommandProvider && capabilities.executeCommandProvider.commands) || [];
    const importCommand = commands.find(command => command === 'metals.build-import' || command === 'build-import' || command.endsWith('.build-import'));
    if (!importCommand) {
        return;
    }
    try {
        await client.sendRequest('workspace/executeCommand', { command: importCommand, arguments: [] });
    } catch (error) {
        console.warn(`[dataforge-scala] build-import 请求失败（${path.basename(root)}）`, error);
    }
}

async function startFor(document) {
    if (!document || document.languageId !== 'scala' || document.uri.scheme !== 'file') {
        return;
    }
    const root = findAppRoot(document.uri.fsPath);
    if (!root || clients.has(root)) {
        return;
    }
    const created = createClient(root);
    if (!created) {
        return;
    }
    clients.set(root, created);
    try {
        await startClient(created.client);
        await ensureBuildImported(created.client, root);
    } catch (error) {
        clients.delete(root);
        try {
            await created.client.stop();
        } catch {
            // 启动失败时客户端可能尚未就绪，忽略停止错误
        }
        const reason = error && error.message ? error.message : String(error);
        reportOnce(`start:${root}`, `DataForge: Metals 启动失败（${path.basename(root)}）：${reason}。详见输出面板 “Metals (${path.basename(root)})” 与 ${path.join(root, '.metals', 'metals.log')}`);
    }
}

function activate(context) {
    const kick = document => {
        queue = queue.then(() => startFor(document)).catch(error => {
            console.error('[dataforge-scala] 启动 Metals 失败', error);
        });
    };
    context.subscriptions.push(vscode.workspace.onDidOpenTextDocument(kick));
    context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(editor => editor && kick(editor.document)));
    if (vscode.window.activeTextEditor) {
        kick(vscode.window.activeTextEditor.document);
    }
}

async function deactivate() {
    await queue;
    const running = [...clients.values()];
    clients.clear();
    await Promise.allSettled(running.map(({ client }) => client.stop()));
}

module.exports = { activate, deactivate };
