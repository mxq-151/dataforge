/**
 * DataForge Python 语言扩展。
 *
 * Theia 1.77 没有内建 LSP 客户端，Python 只有 Monarch 着色。这里是一个最小的
 * VS Code 扩展：打开 .py 时定位 DataForge 项目根，按项目生成 pyrightconfig.json，
 * 用 pyright 的 langserver 以该项目根启动语言客户端。
 *
 * 关键点：
 * - 不用 Theia 的工作区根（~/.dataforge），否则 pyright 会把整个数据目录当工程；
 * - include 只覆盖 python/olist/{ods,dwd,dws,dim,ads}，venv 类目录一律排除；
 * - 不修改项目文件，配置写到 ~/.dataforge/.lsp/pyright/<root-hash>/。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const vscode = require('vscode');
const { LanguageClient, TransportKind } = require('vscode-languageclient/node');

const LAYERS = ['ods', 'dwd', 'dws', 'dim', 'ads'];

let client;
let clientRoot;
let starting = Promise.resolve();

function existDir(p) {
    try {
        return fs.statSync(p).isDirectory();
    } catch {
        return false;
    }
}

/** 从文件向上找同时含 python/ 与 docs/ 的目录，作为 DataForge 项目根。 */
function findProjectRoot(filePath) {
    let dir = path.dirname(filePath);
    const home = os.homedir();
    while (dir && dir !== path.dirname(dir)) {
        if (dir === home || dir === path.sep) {
            break;
        }
        if (existDir(path.join(dir, 'python')) && existDir(path.join(dir, 'docs'))) {
            return dir;
        }
        dir = path.dirname(dir);
    }
    return undefined;
}

function resolvePyrightServer() {
    const candidates = [
        process.env.DATAFORGE_PYRIGHT_SERVER,
        process.env.DATAFORGE_REPO_ROOT && path.join(process.env.DATAFORGE_REPO_ROOT, 'node_modules', 'pyright', 'langserver.index.js'),
        path.resolve(__dirname, '..', '..', '..', 'node_modules', 'pyright', 'langserver.index.js')
    ].filter(Boolean);
    return candidates.find(candidate => fs.existsSync(candidate));
}

function resolveNode() {
    const bin = process.env.DATAFORGE_NODE22_BIN;
    if (bin && fs.existsSync(path.join(bin, 'node'))) {
        return { command: path.join(bin, 'node'), env: { ...process.env } };
    }
    return {
        command: process.execPath,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
    };
}

function writeConfig(root) {
    const cfgDir = path.join(os.homedir(), '.dataforge', '.lsp', 'pyright',
        crypto.createHash('md5').update(root).digest('hex'));
    fs.mkdirSync(cfgDir, { recursive: true });

    const pythonRoot = path.join(root, 'python');
    const olistRoot = path.join(pythonRoot, 'olist');
    const include = LAYERS
        .map(layer => path.join(olistRoot, layer))
        .filter(existDir);
    const extraPaths = [pythonRoot, olistRoot, ...LAYERS.map(layer => path.join(olistRoot, layer)), path.join(pythonRoot, 'test')]
        .filter(existDir);

    const config = {
        include,
        exclude: [
            '**/site-packages/**',
            '**/__pycache__/**',
            '**/.venv/**',
            '**/venv/**',
            '**/env/**',
            '**/Scripts/**',
            '**/bin/**',
            '**/lib/**',
            '**/include/**',
            '**/node_modules/**'
        ],
        extraPaths,
        pythonVersion: '3.9',
        typeCheckingMode: 'basic',
        useLibraryCodeForTypes: true
    };
    const cfgPath = path.join(cfgDir, 'pyrightconfig.json');
    fs.writeFileSync(cfgPath, JSON.stringify(config, null, 2));
    return cfgPath;
}

async function stopClient() {
    const current = client;
    client = undefined;
    clientRoot = undefined;
    if (current) {
        try {
            await current.stop();
        } catch (error) {
            console.warn('[dataforge-python] 停止 pyright 失败', error);
        }
    }
}

async function startFor(document) {
    if (!document || document.languageId !== 'python' || document.uri.scheme !== 'file') {
        return;
    }
    const filePath = document.uri.fsPath;
    const root = findProjectRoot(filePath);
    if (!root) {
        return;
    }
    if (client && clientRoot === root) {
        return;
    }
    const serverModule = resolvePyrightServer();
    if (!serverModule) {
        vscode.window.showWarningMessage('DataForge: 未找到 pyright langserver（node_modules/pyright）。');
        return;
    }

    await stopClient();
    const cfgPath = writeConfig(root);
    const node = resolveNode();
    const workspaceFolder = { uri: vscode.Uri.file(root), name: path.basename(root), index: 0 };
    const languageClient = new LanguageClient(
        'dataforge-pyright',
        'Pyright',
        {
            command: node.command,
            args: [serverModule, '--stdio', '--project', cfgPath],
            transport: TransportKind.stdio,
            options: { env: node.env }
        },
        {
            documentSelector: [{ scheme: 'file', language: 'python' }],
            workspaceFolder,
            outputChannelName: 'Pyright'
        }
    );
    client = languageClient;
    clientRoot = root;
    try {
        await languageClient.start();
    } catch (error) {
        console.error('[dataforge-python] 启动 pyright 失败', error);
        await stopClient();
        vscode.window.showErrorMessage(`DataForge: pyright 启动失败：${error && error.message ? error.message : error}`);
    }
}

function activate(context) {
    const kick = document => {
        starting = starting.then(() => startFor(document)).catch(error => {
            console.error('[dataforge-python] 处理文档失败', error);
        });
    };
    context.subscriptions.push(vscode.workspace.onDidOpenTextDocument(kick));
    context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(editor => editor && kick(editor.document)));
    if (vscode.window.activeTextEditor) {
        kick(vscode.window.activeTextEditor.document);
    }
}

async function deactivate() {
    await starting;
    await stopClient();
}

module.exports = { activate, deactivate };
