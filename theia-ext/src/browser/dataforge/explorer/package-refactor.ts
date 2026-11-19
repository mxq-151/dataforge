/**
 * 包改名/移动后的源码批量改写（纯逻辑 + 最小文件系统适配器，便于用真实目录做测试）。
 *
 * 服务层（FileRenameService）只负责把 Theia 的 FileService 适配成 PackageRefactorFs，
 * 真正的「扫哪些文件、跳过哪些、怎么写」都在这里，因此可以拿真实目录在单测里跑完整流程。
 */
import { PackageRenamePlan, rewritePackageReferences } from './package-rename';
import { isSameOrInside, stripPath } from './file-operations';

/** 改写所需的最小文件系统能力 */
export interface PackageRefactorFs {
  /** 递归列出 root 下的 .java / .scala；实现方负责跳过构建产物目录并对数量设上限 */
  listSourceFiles(root: string): Promise<{ files: string[]; truncated: boolean }>;
  /** 读文本；返回 undefined 表示不能安全按 UTF-8 处理（调用方应跳过，不要写坏文件） */
  readText(path: string): Promise<string | undefined>;
  writeText(path: string, content: string): Promise<void>;
}

export interface PackageRefactorReport {
  /** 实际写入的文件数 */
  updated: number;
  /** 写入了内容的文件（用于刷新已打开的编辑器） */
  changed: string[];
  /** 有未保存修改 / 非 UTF-8：没有写入 */
  skipped: string[];
  /** 读写出错 */
  failed: string[];
  /** 源文件数量超过扫描上限 */
  truncated: boolean;
}

/**
 * 把包改名同步到源码：
 * 1. 新包目录下（含子包）所有源文件的 `package` 声明；
 * 2. 整个 `<module>/src` 下所有源文件的 `import` 语句。
 *
 * 同一个文件只处理一次（两个扫描范围有重叠），脏文件不覆盖。
 */
export async function refactorPackageSources(
  fs: PackageRefactorFs,
  plan: PackageRenamePlan,
  dirtyEditors: ReadonlySet<string> = new Set()
): Promise<PackageRefactorReport> {
  const report: PackageRefactorReport = { updated: 0, changed: [], skipped: [], failed: [], truncated: false };
  const packageScope = await fs.listSourceFiles(plan.targetDir);
  const importScope = await fs.listSourceFiles(plan.scanRoot);
  report.truncated = packageScope.truncated || importScope.truncated;

  const targets = new Set<string>([...packageScope.files, ...importScope.files]);
  for (const file of targets) {
    const normalized = stripPath(file);
    if (dirtyEditors.has(normalized)) {
      report.skipped.push(normalized);
      continue;
    }
    try {
      const text = await fs.readText(normalized);
      if (text === undefined) {
        report.skipped.push(normalized);
        continue;
      }
      const rewritten = rewritePackageReferences(
        text,
        plan.oldPackage,
        plan.newPackage,
        // Scala 包对象（package object ods）只在被改名目录内的文件里改写
        isSameOrInside(normalized, plan.targetDir) ? { packageObjectLeaf: { from: plan.oldLeaf, to: plan.newLeaf } } : {}
      );
      if (!rewritten.changed) {
        continue;
      }
      await fs.writeText(normalized, rewritten.content);
      report.updated += 1;
      report.changed.push(normalized);
    } catch (err) {
      report.failed.push(`${normalized}：${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return report;
}

/** 给用户看的结论（文件树提示条 / 执行结果共用） */
export function describeRefactorReport(report: PackageRefactorReport, scanLimit: number): string {
  const parts: string[] = [];
  if (report.updated === 0 && report.skipped.length === 0 && report.failed.length === 0) {
    parts.push('目录已改名（未找到需要同步的 package / import 声明）');
  } else {
    parts.push(`目录已改名，更新 ${report.updated} 个源文件的 package / import 声明`);
  }
  if (report.skipped.length > 0) {
    const preview = report.skipped.slice(0, 3).join('、');
    parts.push(`${report.skipped.length} 个文件未更新（有未保存修改或非 UTF-8）：${preview}${report.skipped.length > 3 ? ' 等' : ''}`);
  }
  if (report.failed.length > 0) {
    parts.push(`${report.failed.length} 个文件改写失败：${report.failed.slice(0, 2).join('；')}`);
  }
  if (report.truncated) {
    parts.push(`源文件超过 ${scanLimit} 个，仅处理了前 ${scanLimit} 个，其余请手动确认`);
  }
  return parts.join('；');
}
