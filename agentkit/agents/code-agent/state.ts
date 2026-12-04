/**
 * code-agent 的状态机（阶段表唯一事实源）。
 */
import type { GuardConfig } from "../shared/state-guard"

export const codeGuard: GuardConfig = {
  agentId: "code-agent",
  initial: "load-doc",
  finalStage: "write",
  finalizeTool: "code-finalize",
  labels: {
    "load-doc": "读取需求文档并校验指纹",
    plan: "读取表字段并生成编码计划",
    generate: "生成代码草稿",
    check: "自检文件与 SQL",
    write: "最终写入",
    done: "完成",
  },
  notes: {
    check: "code-check ok=false 时状态不推进：按 issues 修复后重新 code-write → code-check；ok=true 才进入 write。指纹不一致（DOC_HASH_MISMATCH）是终态，不要重试。",
    generate: "生成的文件先经 code-check 自检；SQL 含 DROP DATABASE/TRUNCATE 会被拒绝。",
  },
  allowed: {
    "load-doc": ["code-load-doc"],
    plan: ["code-context", "code-plan"],
    generate: ["code-write", "code-context"],
    check: ["code-check", "code-write"],
    write: ["code-write", "code-check"],
    done: [],
  },
  advance: {
    "code-load-doc": "plan",
    "code-plan": "generate",
    "code-write": "check",
    "code-check": "write",
  },
  finalizeStages: ["write"],
}
