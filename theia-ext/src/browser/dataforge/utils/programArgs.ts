/**
 * 代码头 `@程序参数` 解析与调度参数派生。
 *
 * 约定：`@程序参数: --dt ${dt} --env ${env}`，时间类变量映射到
 * DolphinScheduler 内置时间变量（如 `$[yyyyMMdd]`），其余变量保留 `${变量}`。
 */
import type { DSLocalParam } from '../types/dolphinscheduler';

export interface ParsedProgramArg {
  key: string;
  rawValue: string;
  /** 值为 `${变量}` 时的变量名。 */
  variable?: string;
  /** 非变量形式的字面量值。 */
  literal?: string;
}

/** 平台内置时间变量映射：变量名 → DolphinScheduler 内置变量。 */
export const PROGRAM_ARG_BUILTIN_VALUES: Record<string, string> = {
  dt: '$[yyyyMMdd]',
  hr: '$[HH]'
};

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  )) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function tokenize(raw: string): string[] {
  return raw.match(/"[^"]*"|'[^']*'|[^\s"']+/g) ?? [];
}

/** 解析 `@程序参数` 声明原文；空值/「无」返回空数组。 */
export function parseProgramArgs(raw: string | null | undefined): ParsedProgramArg[] {
  const text = String(raw ?? '').trim();
  if (!text || text === '无') return [];
  const tokens = tokenize(text);
  const args: ParsedProgramArg[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (!token.startsWith('--')) continue;
    let key = '';
    let value = '';
    const eq = token.indexOf('=');
    if (eq > 0) {
      key = token.slice(2, eq).trim();
      value = stripQuotes(token.slice(eq + 1));
    } else {
      key = token.slice(2).trim();
      const next = tokens[i + 1];
      if (next && !next.startsWith('--')) {
        value = stripQuotes(next);
        i += 1;
      }
    }
    if (!key) continue;
    const varMatch = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value);
    if (varMatch?.[1]) {
      args.push({ key, rawValue: value, variable: varMatch[1] });
    } else {
      args.push({ key, rawValue: value, literal: value });
    }
  }
  return args;
}

/** `@程序参数` → Spark/Flink 任务 mainArgs（内置时间变量映射，其余保留 `${变量}`）。 */
export function programArgsToMainArgs(raw: string | null | undefined): string {
  return parseProgramArgs(raw)
    .map((arg) => {
      if (arg.variable) {
        const mapped = PROGRAM_ARG_BUILTIN_VALUES[arg.variable] ?? `\${${arg.variable}}`;
        return `--${arg.key} ${mapped}`;
      }
      return arg.literal ? `--${arg.key} ${arg.literal}` : `--${arg.key}`;
    })
    .join(' ')
    .trim();
}

/** `@程序参数` → SQL/Shell/Python 任务 localParams（仅登记可映射的内置时间变量）。 */
export function programArgsToLocalParams(raw: string | null | undefined): DSLocalParam[] {
  const out: DSLocalParam[] = [];
  const seen = new Set<string>();
  for (const arg of parseProgramArgs(raw)) {
    if (!arg.variable || seen.has(arg.variable)) continue;
    const mapped = PROGRAM_ARG_BUILTIN_VALUES[arg.variable];
    if (!mapped) continue;
    seen.add(arg.variable);
    out.push({ prop: arg.variable, direct: 'IN', type: 'VARCHAR', value: mapped });
  }
  return out;
}

/** 未映射为内置变量的 ${变量} 清单（供校验/提示，不阻断）。 */
export function unresolvedProgramVariables(raw: string | null | undefined): string[] {
  const out: string[] = [];
  for (const arg of parseProgramArgs(raw)) {
    if (arg.variable && !PROGRAM_ARG_BUILTIN_VALUES[arg.variable] && !out.includes(arg.variable)) {
      out.push(arg.variable);
    }
  }
  return out;
}
