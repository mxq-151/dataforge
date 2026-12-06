/**
 * 启动脚本必须清理宿主 IDE 注入的 Electron 环境变量。
 *
 * ELECTRON_RUN_AS_NODE=1 会让 Electron 以纯 Node 模式启动，`electron` 模块导出退化为
 * 路径字符串，Theia 主进程与 4098 Agent 网关都起不来（智能体对话模块不可用的根因）。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

// npm test --prefix theia-ext 的 cwd 是 theia-ext。
const scriptPath = path.resolve(process.cwd(), '../scripts/start-electron.sh');

test('start-electron.sh 清理宿主注入的 Electron 环境变量', () => {
  const script = fs.readFileSync(scriptPath, 'utf8');
  const unset = script.match(/^unset\s+([^\n#]+)/m);
  assert.ok(unset, '启动脚本应显式 unset 宿主注入变量');
  const names = unset![1].split(/\s+/);
  assert.ok(names.includes('ELECTRON_RUN_AS_NODE'), '必须清理 ELECTRON_RUN_AS_NODE');
  assert.ok(names.includes('ELECTRON_FORCE_IS_PACKAGED'));
  assert.ok(names.includes('ICUBE_ELECTRON_PATH'));
});
