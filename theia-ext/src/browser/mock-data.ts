/**
 * 工作台共用类型定义。
 *
 * 历史说明：本文件原先还导出了 PROJECTS / buildFileTree 等纯模拟数据
 * （假项目、假目录树、假文件大小）。这些常量已不再被任何页面使用，
 * 且其中的 ecommerce_dw / user_profile 等项目编码曾被用来生成演示指标，
 * 属于需要清理的 mock 数据，已整体删除。
 * 当前项目、文件、指标等数据全部来自 dataforge-server 真实接口：
 * - 项目：/api/development/project/list
 * - 指标：/api/metadata/indicators/list
 * - 文件：Theia FileService / 后端文件桥
 */

export interface ProjectInfo {
    id: string;
    name: string;
    code: string;
    description: string;
    owner: string;
    updatedAt: string;
    branch: string;
    fileCount: number;
    status: 'active' | 'paused';
    accent: string;
}

export interface LogEntry {
    time: string;
    level: 'INFO' | 'WARN' | 'ERROR' | 'OK';
    text: string;
}
