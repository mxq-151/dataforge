/**
 * 工作台通用类型。
 *
 * 历史说明：本文件原先导出 PROJECTS / buildFileTree 等纯模拟数据，
 * 以及工作台专用项目模型 ProjectInfo（含 branch / accent / fileCount 等造假字段）
 * 与 toWorkbenchProject 适配；这些均已删除：
 * - 项目模型收敛到 `dataforge/types/project`，只保留后端真实字段；
 * - 项目、文件、指标等数据全部来自 dataforge-server 真实接口。
 */

export interface LogEntry {
  time: string;
  level: 'INFO' | 'WARN' | 'ERROR' | 'OK';
  text: string;
}
