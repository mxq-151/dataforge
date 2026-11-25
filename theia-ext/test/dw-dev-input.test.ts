/**
 * 数仓开发发送前校验：目标抽取 + 真实目录存在性。
 *
 * 回归两个真实输入：
 * - 「业务名称：销售渠道」曾被整串拼成 `requirement-docs/业务名称：销售渠道`；
 * - 「销售渠道」这种不以后缀结尾的合法域名必须按真实域目录判定，不能靠正则猜。
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import {
  AGENTKIT_TASKS,
  AGENTKIT_TASK_IDS,
  listRequirementDomains,
  validateAgentKitTaskInput
} from '../src/browser/dataforge/hooks/opencode/agentKitTasks';

const DW_DEV = AGENTKIT_TASKS[AGENTKIT_TASK_IDS.DW_DEV];
let workspace = '';

before(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dataforge-dw-'));
  fs.mkdirSync(path.join(workspace, 'requirement-docs/销售渠道'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'requirement-docs/销售渠道/销售渠道_开发需求.md'), '# 销售渠道\n');
  // 没有 *_开发需求.md 的目录不算已生成的域
  fs.mkdirSync(path.join(workspace, 'requirement-docs/草稿目录'), { recursive: true });

  (globalThis as unknown as { window: unknown }).window = {
    dataforge: {
      fs: async (op: string, args: { path?: string }) => {
        if (op !== 'readDir' || !args.path) return [];
        try {
          return fs.readdirSync(args.path, { withFileTypes: true }).map(entry => ({
            name: entry.name,
            isDirectory: entry.isDirectory(),
            isFile: entry.isFile()
          }));
        } catch {
          return [];
        }
      }
    }
  };
});

after(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('数仓开发发送前校验：主题域目标', () => {
  async function expectDomain(text: string) {
    const result = await validateAgentKitTaskInput(DW_DEV, text, workspace);
    assert.equal(result.ok, true, `应通过校验：${text}`);
    assert.equal(result.ok && result.args, '--req requirement-docs/销售渠道', text);
  }

  test('路径、开发句、裸域名、显式前缀与 --req 都归一到同一个域目录', async () => {
    for (const text of [
      'requirement-docs/销售渠道',
      './requirement-docs/销售渠道/',
      '按 requirement-docs/销售渠道 开发',
      '销售渠道',
      '业务名称：销售渠道',
      '--req requirement-docs/销售渠道'
    ]) {
      await expectDomain(text);
    }
  });

  test('不存在的域给出未找到与可用域提示', async () => {
    const result = await validateAgentKitTaskInput(DW_DEV, 'requirement-docs/不存在', workspace);
    assert.equal(result.ok, false);
    const message = result.ok ? '' : result.message;
    assert.match(message, /未找到 requirement-docs\/不存在\/不存在_开发需求\.md/);
    assert.match(message, /可用主题域：销售渠道/);
  });

  test('目录存在但没有需求文档不算已生成域', async () => {
    const result = await validateAgentKitTaskInput(DW_DEV, '草稿目录', workspace);
    assert.equal(result.ok, false);
  });

  test('只给 --req 没有目标时提示输入目录', async () => {
    const result = await validateAgentKitTaskInput(DW_DEV, '--req', workspace);
    assert.equal(result.ok, false);
  });

  test('域目录列表只包含已生成域', async () => {
    assert.deepEqual(await listRequirementDomains(workspace), ['销售渠道']);
    assert.deepEqual(await listRequirementDomains(undefined), []);
  });
});
