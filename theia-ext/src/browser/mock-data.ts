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
