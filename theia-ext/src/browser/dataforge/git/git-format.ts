/**
 * Git 前端纯函数（不依赖 DOM / React / Node，可在单测中直接引入）。
 *
 * 供 git-store / GitPanel / header 徽标 / 单测共用：
 * - formatGitBadge：工作页 header 徽标文本、提示与色调
 * - suggestCommitMessage：提交信息草稿
 * - statusLabel / statusTone：porcelain 单字符状态 → 中文标签 / 样式色调
 * - formatGitTime / formatGitFileSize：展示格式化
 */
import type { GitChange, GitRepoState, GitStatus } from '../../../common/git-types';
import { projectBranchName } from '../../../common/git-types';

export type GitBadgeTone = 'ok' | 'warn' | 'error' | 'busy';

export interface GitBadgeInfo {
  text: string;
  title?: string;
  tone?: GitBadgeTone;
}

/** formatGitBadge 只需要快照中的少数字段（结构性类型，避免依赖 store 实现） */
export interface GitBadgeSnapshot {
  projectCode?: string;
  phase?: 'idle' | 'ensuring' | 'ready' | 'error';
  status?: GitStatus;
  busy?: boolean;
  lastError?: string;
}

/** header 徽标最大展示长度（约 40 字符） */
export const GIT_BADGE_MAX_LENGTH = 40;

/** 仓库主状态的中文标签 */
export function gitRepoStateLabel(state: GitRepoState | string | undefined): string {
  switch (state) {
    case 'ready':
      return '已就绪';
    case 'no-remote':
      return '仅本地（未配置远端）';
    case 'unborn':
      return '尚无提交';
    case 'branch-mismatch':
      return '分支不一致';
    case 'detached':
      return '分离 HEAD';
    case 'remote-mismatch':
      return '远端地址不一致';
    case 'not-initialized':
      return '仓库未初始化';
    case 'error':
      return '仓库异常';
    default:
      return state ? String(state) : '未知状态';
  }
}

/**
 * 工作页 header 的 Git 徽标。
 *
 * - 无 projectCode 或尚无仓库状态（且不在初始化/异常态）→ undefined（隐藏按钮）
 * - 有状态 → `分支 ↑领先 ↓落后 ●变更数`（超长截断到 ~40 字符）
 * - state=error / phase=error → error；branch-mismatch / remote-mismatch 等 → warn；busy/初始化中 → busy
 */
export function formatGitBadge(snapshot: GitBadgeSnapshot): GitBadgeInfo | undefined {
  if (!snapshot.projectCode) {
    return undefined;
  }
  const { status, phase = 'idle', busy, lastError } = snapshot;

  if (!status) {
    if (phase === 'ensuring') {
      return { text: 'Git 初始化中…', title: '正在初始化或校验项目仓库', tone: 'busy' };
    }
    if (phase === 'error' && lastError) {
      return { text: 'Git 异常', title: lastError, tone: 'error' };
    }
    return undefined;
  }

  const branch = (status.branch ?? '').trim() || projectBranchName(snapshot.projectCode);
  const parts: string[] = [branch];
  if (status.ahead > 0) {
    parts.push(`↑${status.ahead}`);
  }
  if (status.behind > 0) {
    parts.push(`↓${status.behind}`);
  }
  const changeCount = status.changes?.length ?? 0;
  if (changeCount > 0) {
    parts.push(`●${changeCount}`);
  }
  let text = parts.join(' ');
  if (text.length > GIT_BADGE_MAX_LENGTH) {
    text = `${text.slice(0, GIT_BADGE_MAX_LENGTH - 1)}…`;
  }

  let tone: GitBadgeTone;
  if (status.state === 'error' || phase === 'error') {
    tone = 'error';
  } else if (busy || phase === 'ensuring') {
    tone = 'busy';
  } else if (status.state === 'ready') {
    tone = 'ok';
  } else {
    tone = 'warn';
  }

  const titleParts: string[] = [
    `分支：${branch}`,
    `领先 ${status.ahead} / 落后 ${status.behind}`,
    `变更 ${changeCount} 个`,
    `状态：${gitRepoStateLabel(status.state)}`
  ];
  if (status.upstream) {
    titleParts.push(`上游：${status.upstream}`);
  }
  if (status.error) {
    titleParts.push(`错误：${status.error}`);
  }
  if (Array.isArray(status.messages) && status.messages.length > 0) {
    titleParts.push(...status.messages);
  }
  if (lastError && !status.error) {
    titleParts.push(lastError);
  }

  return { text, title: titleParts.join(' · '), tone };
}

/** 提交信息草稿：`[<projectCode>] 更新 N 个文件`（无变更时 `[<projectCode>] 更新`） */
export function suggestCommitMessage(projectCode: string, changes: readonly Pick<GitChange, 'path'>[]): string {
  const code = (projectCode ?? '').trim() || 'project';
  const count = changes?.length ?? 0;
  return count > 0 ? `[${code}] 更新 ${count} 个文件` : `[${code}] 更新`;
}

export type GitStatusTone = 'modified' | 'added' | 'deleted' | 'renamed' | 'copied' | 'untracked' | 'conflict' | 'unknown';

function normalizeStatusChar(status: string | undefined | null): string {
  const raw = (status ?? '').trim().toUpperCase();
  if (!raw) {
    return '';
  }
  if (raw === '??' || raw === '?') {
    return '?';
  }
  return raw[0];
}

/** porcelain 单字符状态 → 中文标签 */
export function statusLabel(status: string): string {
  switch (normalizeStatusChar(status)) {
    case 'M':
      return '修改';
    case 'A':
      return '新增';
    case 'D':
      return '删除';
    case 'R':
      return '重命名';
    case 'C':
      return '复制';
    case 'T':
      return '类型变更';
    case 'U':
      return '冲突';
    case '?':
      return '未跟踪';
    default:
      return (status ?? '').trim() || '未知';
  }
}

/** porcelain 单字符状态 → CSS 色调后缀（df-git-badge--<tone>） */
export function statusTone(status: string): GitStatusTone {
  switch (normalizeStatusChar(status)) {
    case 'M':
    case 'T':
      return 'modified';
    case 'A':
      return 'added';
    case 'D':
      return 'deleted';
    case 'R':
      return 'renamed';
    case 'C':
      return 'copied';
    case '?':
      return 'untracked';
    case 'U':
      return 'conflict';
    default:
      return 'unknown';
  }
}

/** 简短本地时间：`MM-DD HH:mm`；非法输入原样返回 */
export function formatGitTime(iso: string | undefined | null): string {
  if (!iso) {
    return '';
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 文件大小展示：B / KB / MB（无值返回空串） */
export function formatGitFileSize(bytes: number | undefined | null): string {
  if (bytes === undefined || bytes === null || !Number.isFinite(bytes) || bytes < 0) {
    return '';
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** 短 hash（提交列表 / 详情展示用） */
export function shortGitHash(hash: string | undefined | null, length = 7): string {
  const value = (hash ?? '').trim();
  return value.length > length ? value.slice(0, length) : value;
}
