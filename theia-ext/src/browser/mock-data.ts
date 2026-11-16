/**
 * 纯模拟数据：不接真实项目、不接真实后端。
 * 所有 project / 目录树 / 对话 / 执行日志均在此构造，供各 Theia widget 渲染。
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

export interface MockFileNode {
    name: string;
    type: 'folder' | 'file';
    path: string;
    language?: 'scala' | 'sql' | 'md' | 'yaml' | 'xml' | 'json' | 'properties';
    size?: string;
    children?: MockFileNode[];
}

export interface ChatMessage {
    id: string;
    role: 'user' | 'assistant';
    text: string;
    time: string;
    /** 模拟一次工具调用（读文件 / 跑校验），仅展示用 */
    tool?: {
        name: string;
        target: string;
        result: string;
    };
}

export interface LogEntry {
    time: string;
    level: 'INFO' | 'WARN' | 'ERROR' | 'OK';
    text: string;
}

export const PROJECTS: ProjectInfo[] = [
    {
        id: 'p-1001',
        name: '电商数据仓库',
        code: 'ecommerce_dw',
        description: '订单、支付、退款链路的分层建模与离线指标生产，含 DWD/DWS/ADS 三层。',
        owner: '张一鸣',
        updatedAt: '2026-11-16 10:24',
        branch: 'release/2.8',
        fileCount: 128,
        status: 'active',
        accent: '#0078d4'
    },
    {
        id: 'p-1002',
        name: '用户画像平台',
        code: 'user_profile',
        description: '标签宽表与人群圈选服务，覆盖 300+ 用户标签的日常刷新任务。',
        owner: '李思远',
        updatedAt: '2026-11-15 19:02',
        branch: 'feature/tag-v3',
        fileCount: 86,
        status: 'active',
        accent: '#7b61ff'
    },
    {
        id: 'p-1003',
        name: '实时风控引擎',
        code: 'risk_engine',
        description: '交易反欺诈规则集与实时特征计算，秒级延迟的 Flink 作业编排。',
        owner: '王倩',
        updatedAt: '2026-11-14 21:47',
        branch: 'master',
        fileCount: 64,
        status: 'paused',
        accent: '#e2a03f'
    },
    {
        id: 'p-1004',
        name: '供应链分析',
        code: 'supply_chain',
        description: '库存周转、履约时效与缺货预测的指标集市，服务供应链月度复盘。',
        owner: '陈昊',
        updatedAt: '2026-11-13 16:11',
        branch: 'develop',
        fileCount: 97,
        status: 'active',
        accent: '#4ec9b0'
    },
    {
        id: 'p-1005',
        name: '营销归因模型',
        code: 'marketing_attribution',
        description: '多渠道触点归因与投放 ROI 测算，含 Shapley 归因的离线回刷脚本。',
        owner: '赵敏',
        updatedAt: '2026-11-11 09:35',
        branch: 'feature/roi-v2',
        fileCount: 43,
        status: 'active',
        accent: '#d670d6'
    },
    {
        id: 'p-1006',
        name: '财务指标集市',
        code: 'finance_mart',
        description: '收入确认、成本分摊与毛利分析的 ADS 层指标，直接对接经营看板。',
        owner: '周文',
        updatedAt: '2026-11-09 14:20',
        branch: 'release/1.4',
        fileCount: 72,
        status: 'paused',
        accent: '#5b9bd5'
    }
];

function node(path: string, children?: MockFileNode[]): MockFileNode {
    const name = path.slice(path.lastIndexOf('/') + 1);
    return { name, type: 'folder', path, children };
}

function file(path: string, language: MockFileNode['language'], size = '1.2 KB'): MockFileNode {
    const name = path.slice(path.lastIndexOf('/') + 1);
    return { name, type: 'file', path, language, size };
}

/** 依据项目编码生成一棵“看起来像真实数仓项目”的模拟目录树 */
export function buildFileTree(project: ProjectInfo): MockFileNode[] {
    const pkg = `com/dataforge/${project.code}`;
    const base = `src/main/scala/${pkg}`;

    return [
        node(`${project.code}`, [
            file(`${project.code}/README.md`, 'md', '4.8 KB'),
            file(`${project.code}/pom.xml`, 'xml', '9.1 KB'),
            node(`${project.code}/src`, [
                node(`${project.code}/src/main`, [
                    node(`${project.code}/src/main/scala`, [
                        node(`${project.code}/src/main/scala/com`, [
                            node(`${project.code}/src/main/scala/com/dataforge`, [
                                node(`${base}`, [
                                    node(`${base}/ods`, [
                                        file(`${base}/ods/OdsOrderSync.scala`, 'scala', '3.4 KB'),
                                        file(`${base}/ods/OdsPaymentSync.scala`, 'scala', '2.9 KB'),
                                        file(`${base}/ods/OdsUserSync.scala`, 'scala', '2.1 KB')
                                    ]),
                                    node(`${base}/dwd`, [
                                        file(`${base}/dwd/DwdTradeDetail.scala`, 'scala', '6.7 KB'),
                                        file(`${base}/dwd/DwdRefundDetail.scala`, 'scala', '5.2 KB'),
                                        file(`${base}/dwd/DwdUserProfile.scala`, 'scala', '4.0 KB')
                                    ]),
                                    node(`${base}/dws`, [
                                        file(`${base}/dws/DwsTradeDaily.scala`, 'scala', '7.8 KB'),
                                        file(`${base}/dws/DwsUserActive.scala`, 'scala', '5.5 KB')
                                    ]),
                                    node(`${base}/ads`, [
                                        file(`${base}/ads/AdsGmvOverview.scala`, 'scala', '6.1 KB'),
                                        file(`${base}/ads/AdsChannelRoi.scala`, 'scala', '4.4 KB')
                                    ]),
                                    node(`${base}/udf`, [
                                        file(`${base}/udf/DateUtils.scala`, 'scala', '1.8 KB'),
                                        file(`${base}/udf/JsonExtract.scala`, 'scala', '2.2 KB')
                                    ]),
                                    file(`${base}/ProjectConfig.scala`, 'scala', '1.1 KB')
                                ])
                            ])
                        ])
                    ]),
                    node(`${project.code}/src/main/resources`, [
                        file(`${project.code}/src/main/resources/application.yml`, 'yaml', '2.3 KB'),
                        file(`${project.code}/src/main/resources/sql/dwd_trade_detail.sql`, 'sql', '8.9 KB'),
                        file(`${project.code}/src/main/resources/sql/dws_trade_daily.sql`, 'sql', '5.6 KB'),
                        file(`${project.code}/src/main/resources/sql/ads_gmv_overview.sql`, 'sql', '3.7 KB'),
                        file(`${project.code}/src/main/resources/log4j.properties`, 'properties', '0.8 KB')
                    ])
                ]),
                node(`${project.code}/src/test/scala/${pkg}`, [
                    file(`${project.code}/src/test/scala/${pkg}/DwdTradeDetailTest.scala`, 'scala', '3.1 KB'),
                    file(`${project.code}/src/test/scala/${pkg}/DwsTradeDailyTest.scala`, 'scala', '2.6 KB')
                ])
            ]),
            node(`${project.code}/docs`, [
                file(`${project.code}/docs/口径说明.md`, 'md', '6.3 KB'),
                file(`${project.code}/docs/血缘说明.md`, 'md', '3.4 KB'),
                file(`${project.code}/docs/上线记录.md`, 'md', '2.0 KB')
            ]),
            file(`${project.code}/.gitignore`, 'properties', '0.2 KB')
        ])
    ];
}

export function initialMessages(project: ProjectInfo): ChatMessage[] {
    return [
        {
            id: 'm-1',
            role: 'assistant',
            text: `你好，我是 ${project.name}（${project.code}）的开发助手。\n我已经索引了 ${project.fileCount} 个文件，可以直接帮你改脚本、补口径、查血缘或提交调度。`,
            time: '10:02'
        },
        {
            id: 'm-2',
            role: 'user',
            text: '帮我看一下 DwdTradeDetail 里 GMV 的口径，是否包含退款？',
            time: '10:03'
        },
        {
            id: 'm-3',
            role: 'assistant',
            text: '已读取 DwdTradeDetail.scala 与 dwd_trade_detail.sql：当前 GMV 采用「下单支付成功」口径（order_status in (2,3)），未扣除退款。\n\n建议新增 refund_amount 并单独产出 net_gmv，避免与财务口径冲突。',
            time: '10:03',
            tool: {
                name: 'read_file',
                target: `${project.code}/src/main/scala/com/dataforge/${project.code}/dwd/DwdTradeDetail.scala`,
                result: '142 行 · 命中 gmv / refund 相关逻辑 6 处'
            }
        }
    ];
}

const REPLIES: { match: RegExp; text: (project: ProjectInfo) => string; tool?: ChatMessage['tool'] }[] = [
    {
        match: /退款|refund|口径/,
        text: () =>
            '核对结果：退款金额目前只在 DwdRefundDetail 中落表，DwdTradeDetail 未做关联。\n\n可以这样改：\n1. 在 DwdTradeDetail 左关联 DwdRefundDetail（按 order_id）；\n2. 新增 refund_amount / net_gmv 两个字段；\n3. 同步更新 docs/口径说明.md，避免下游看板口径漂移。\n需要我直接生成这段 diff 吗？',
        tool: {
            name: 'grep_files',
            target: 'src/main/resources/sql/*.sql',
            result: '匹配 3 个文件 · refund 出现 11 次'
        }
    },
    {
        match: /调度|上线|提交|任务/,
        text: (project) =>
            `已为 ${project.code} 生成调度草稿：\n\n· 任务名：${project.code}_dwd_trade_detail_daily\n· Cron：0 30 2 * * ?（每日 02:30）\n· 依赖：${project.code}_ods_order_sync\n· 环境：prod（需二次确认）\n\n草稿保存在项目调度配置中，确认后才会真正提交。`,
        tool: { name: 'build_schedule_draft', target: 'scheduler/config.yaml', result: '生成 1 个任务草稿 · 未提交' }
    },
    {
        match: /血缘|lineage|依赖/,
        text: (project) =>
            `已梳理 ${project.code} 的关键血缘（模拟）：\n\nods_order_sync → dwd_trade_detail → dws_trade_daily → ads_gmv_overview\n\n下游共 4 个看板、2 个指标引用 dws_trade_daily，改动字段时需要通知：经营分析、财务对账。`,
        tool: { name: 'trace_lineage', target: 'dws_trade_daily', result: '上游 2 层 · 下游 4 个节点' }
    },
    {
        match: /测试|校验|单测|test/,
        text: () =>
            '本地校验已完成（模拟）：\n\n· 编译：PASS（bloop 增量编译 12.4s）\n· 单测：18 passed / 0 failed\n· SQL 语法：PASS（3 个文件）\n\n执行结果面板里可以看到完整日志。',
        tool: { name: 'run_tests', target: 'src/test/scala', result: '18 passed, 0 failed' }
    }
];

export function fakeReply(input: string, project: ProjectInfo): ChatMessage {
    const hit = REPLIES.find(r => r.match.test(input));
    const time = new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
    if (hit) {
        return { id: `m-${Date.now()}`, role: 'assistant', text: hit.text(project), time, tool: hit.tool };
    }
    return {
        id: `m-${Date.now()}`,
        role: 'assistant',
        text: `收到：「${input}」\n\n（模拟回复）我会先定位相关脚本与口径文档，再给出改动方案。当前项目 ${project.code} 处于 ${project.branch} 分支，工作区无未提交改动。`,
        time,
        tool: { name: 'search_workspace', target: project.code, result: `扫描 ${project.fileCount} 个文件 · 0.8s` }
    };
}

export function initialLogs(project: ProjectInfo): LogEntry[] {
    return [
        { time: '10:04:02', level: 'INFO', text: `[agent] workspace ready: ~/.dataforge/${project.code}/src/${project.code}` },
        { time: '10:04:02', level: 'INFO', text: `[agent] branch ${project.branch} · 工作区干净` },
        { time: '10:04:05', level: 'INFO', text: '[bloop] incremental compile → target/scala-2.12/classes' },
        { time: '10:04:17', level: 'OK', text: '[bloop] compile finished in 12.4s (0 errors, 2 warnings)' },
        { time: '10:04:18', level: 'WARN', text: '[sql] dws_trade_daily.sql: SELECT * 未显式列出字段（建议收敛）' },
        { time: '10:04:21', level: 'OK', text: '[test] 18 passed, 0 failed, 0 ignored' },
        { time: '10:04:22', level: 'INFO', text: '[git] diff --stat → 0 files changed' },
        { time: '10:04:23', level: 'INFO', text: '[agent] 就绪，等待指令…' }
    ];
}
