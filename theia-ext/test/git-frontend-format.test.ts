/**
 * Git 前端纯函数单测（git-format）：formatGitBadge / suggestCommitMessage / statusLabel / statusTone / formatGitTime。
 * 仅引入不依赖 DOM / React 的模块。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import type { GitStatus } from '../src/common/git-types';
import {
  formatGitBadge,
  formatGitFileSize,
  formatGitTime,
  GIT_BADGE_MAX_LENGTH,
  gitRepoStateLabel,
  shortGitHash,
  statusLabel,
  statusTone,
  suggestCommitMessage
} from '../src/browser/dataforge/git/git-format';

function makeStatus(overrides: Partial<GitStatus> = {}): GitStatus {
  return {
    state: 'ready',
    branch: 'project/olist',
    ahead: 0,
    behind: 0,
    changes: [],
    conflicts: [],
    operation: null,
    lastCheckedAt: '2026-12-28T03:50:00.000Z',
    messages: [],
    ...overrides
  };
}

describe('formatGitBadge', () => {
  test('无 projectCode 一律 undefined', () => {
    assert.equal(formatGitBadge({}), undefined);
    assert.equal(formatGitBadge({ status: makeStatus() }), undefined);
  });

  test('无状态且非初始化/异常态 → undefined', () => {
    assert.equal(formatGitBadge({ projectCode: 'olist' }), undefined);
    assert.equal(formatGitBadge({ projectCode: 'olist', phase: 'idle' }), undefined);
    assert.equal(formatGitBadge({ projectCode: 'olist', phase: 'ready' }), undefined);
  });

  test('ensure 进行中无状态 → busy 引导徽标', () => {
    const badge = formatGitBadge({ projectCode: 'olist', phase: 'ensuring' });
    assert.ok(badge);
    assert.equal(badge.tone, 'busy');
    assert.match(badge.text, /初始化/);
  });

  test('无状态但 ensure 异常 → error 徽标并带错误提示', () => {
    const badge = formatGitBadge({ projectCode: 'olist', phase: 'error', lastError: 'git 未安装' });
    assert.ok(badge);
    assert.equal(badge.tone, 'error');
    assert.equal(badge.title, 'git 未安装');
  });

  test('分支 + 领先/落后 + 变更数', () => {
    const status = makeStatus({
      branch: 'project/olist',
      ahead: 1,
      behind: 2,
      changes: [
        { path: 'a.sql', status: 'M', staged: false },
        { path: 'b.sql', status: 'A', staged: true },
        { path: 'c.sql', status: '?', staged: false }
      ]
    });
    const badge = formatGitBadge({ projectCode: 'olist', phase: 'ready', status });
    assert.ok(badge);
    assert.equal(badge.text, 'project/olist ↑1 ↓2 ●3');
    assert.equal(badge.tone, 'ok');
    assert.match(badge.title ?? '', /project\/olist/);
    assert.match(badge.title ?? '', /变更 3 个/);
  });

  test('领先/落后为 0、变更数为 0 时不显示对应片段', () => {
    const badge = formatGitBadge({ projectCode: 'olist', phase: 'ready', status: makeStatus({ branch: 'project/olist' }) });
    assert.ok(badge);
    assert.equal(badge.text, 'project/olist');
    assert.equal(badge.tone, 'ok');
  });

  test('无 branch 时回退 project/{projectCode}', () => {
    const badge = formatGitBadge({ projectCode: 'sales_dw', status: makeStatus({ branch: undefined, ahead: 0, behind: 0 }) });
    assert.ok(badge);
    assert.equal(badge.text, 'project/sales_dw');
  });

  test('状态异常给 error / warn 色调', () => {
    const errorBadge = formatGitBadge({
      projectCode: 'olist',
      status: makeStatus({ state: 'error', error: 'fatal: bad object' })
    });
    assert.equal(errorBadge?.tone, 'error');
    assert.match(errorBadge?.title ?? '', /fatal: bad object/);

    for (const state of ['branch-mismatch', 'remote-mismatch', 'no-remote', 'detached', 'unborn', 'not-initialized'] as const) {
      const badge = formatGitBadge({ projectCode: 'olist', status: makeStatus({ state }) });
      assert.equal(badge?.tone, 'warn', `${state} 应为 warn`);
    }
  });

  test('busy 时给 busy 色调（非 error 优先）', () => {
    const badge = formatGitBadge({ projectCode: 'olist', phase: 'ready', busy: true, status: makeStatus() });
    assert.equal(badge?.tone, 'busy');
  });

  test('过长分支文本截断到 ~40 字符以内', () => {
    const longBranch = `project/${'a'.repeat(80)}`;
    const badge = formatGitBadge({ projectCode: 'olist', status: makeStatus({ branch: longBranch, ahead: 12, behind: 34 }) });
    assert.ok(badge);
    assert.ok(badge.text.length <= GIT_BADGE_MAX_LENGTH, `徽标长度 ${badge.text.length} 应 <= ${GIT_BADGE_MAX_LENGTH}`);
    assert.ok(badge.text.endsWith('…'));
  });
});

describe('suggestCommitMessage', () => {
  test('有变更时带数量', () => {
    assert.equal(suggestCommitMessage('olist', [{ path: 'a.sql' }, { path: 'b.sql' }]), '[olist] 更新 2 个文件');
  });

  test('无变更时不带数量', () => {
    assert.equal(suggestCommitMessage('olist', []), '[olist] 更新');
  });

  test('projectCode 为空时回退 project', () => {
    assert.equal(suggestCommitMessage('  ', [{ path: 'a.sql' }]), '[project] 更新 1 个文件');
  });
});

describe('statusLabel / statusTone', () => {
  test('porcelain 单字符映射', () => {
    assert.equal(statusLabel('M'), '修改');
    assert.equal(statusLabel('A'), '新增');
    assert.equal(statusLabel('D'), '删除');
    assert.equal(statusLabel('R'), '重命名');
    assert.equal(statusLabel('C'), '复制');
    assert.equal(statusLabel('U'), '冲突');
    assert.equal(statusLabel('?'), '未跟踪');
    assert.equal(statusLabel('??'), '未跟踪');
    assert.equal(statusLabel('T'), '类型变更');
  });

  test('小写 / 空白容错', () => {
    assert.equal(statusLabel(' m '), '修改');
    assert.equal(statusLabel('r'), '重命名');
  });

  test('未知状态原样返回（空为 未知）', () => {
    assert.equal(statusLabel('X'), 'X');
    assert.equal(statusLabel(''), '未知');
  });

  test('色调映射', () => {
    assert.equal(statusTone('M'), 'modified');
    assert.equal(statusTone('A'), 'added');
    assert.equal(statusTone('D'), 'deleted');
    assert.equal(statusTone('R'), 'renamed');
    assert.equal(statusTone('C'), 'copied');
    assert.equal(statusTone('U'), 'conflict');
    assert.equal(statusTone('?'), 'untracked');
    assert.equal(statusTone('??'), 'untracked');
    assert.equal(statusTone('T'), 'modified');
    assert.equal(statusTone('Z'), 'unknown');
  });
});

describe('formatGitTime', () => {
  test('输出本地 MM-DD HH:mm', () => {
    const date = new Date(2026, 11, 28, 9, 5, 0);
    assert.equal(formatGitTime(date.toISOString()), '12-28 09:05');
  });

  test('非法时间原样返回，空值返回空串', () => {
    assert.equal(formatGitTime('not-a-date'), 'not-a-date');
    assert.equal(formatGitTime(''), '');
    assert.equal(formatGitTime(undefined), '');
  });
});

describe('辅助函数', () => {
  test('formatGitFileSize', () => {
    assert.equal(formatGitFileSize(undefined), '');
    assert.equal(formatGitFileSize(512), '512 B');
    assert.equal(formatGitFileSize(2048), '2.0 KB');
    assert.equal(formatGitFileSize(5 * 1024 * 1024), '5.0 MB');
  });

  test('shortGitHash', () => {
    assert.equal(shortGitHash('0123456789abcdef', 7), '0123456');
    assert.equal(shortGitHash('abc'), 'abc');
    assert.equal(shortGitHash(undefined), '');
  });

  test('gitRepoStateLabel', () => {
    assert.equal(gitRepoStateLabel('ready'), '已就绪');
    assert.equal(gitRepoStateLabel('no-remote'), '仅本地（未配置远端）');
    assert.equal(gitRepoStateLabel(undefined), '未知状态');
  });
});
