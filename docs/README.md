# DataForge 文档中心

本目录是 DataForge 的文档单一入口，按「优势 → 实战指南（按应用主题）→ 规范」三层组织。写作前请先阅读 [写作约定](#写作约定)。

## 目录结构

```
docs/
├── README.md                        # 本文件：导航 + 写作约定
├── advantages/                      # 一、项目优势（为什么选 DataForge）
│   ├── dev-as-governance.md         # 开发即治理理念（源自根 README 第四节，待展开）
│   ├── comparison-with-ontology.md  # 与传统本体建模对比 ✅（会员/非会员指标示例 + 建模维护与智能问数两条路线）
│   └── demo-metric-writeback.md     # 优势实证 Demo：改指标 → 回写语义规约 → 智能问数 ✅（原 demo.md）
├── guides/                          # 二、实战指南（按应用主题组织，不按模块罗列）
│   ├── quickstart.md                # 快速开始：拉镜像 → 看代码 → 智能问数 ✅（镜像体验版）
│   ├── login-and-settings.md        # 登录与基础设置：后端地址、账号、模型 API Key
│   ├── configure-datasource.md      # 配置数据源：接入、连接管理、数据集成
│   ├── assign-permissions.md        # 分配权限：租户/角色/用户、模块权限、Ranger 数据权限
│   ├── dev-workflow.md              # 数据开发全流程：需求 → 数仓设计 → 生成代码 → 编译校验 → 回写语义规约 → 提交调度 → 运行诊断
│   ├── query-and-analysis.md        # 用数与问数：数据探索、智能问数、分层选表与降层证明
│   ├── asset-and-lineage.md         # 资产与追溯：资产目录、语义资产、数据血缘
│   └── ai-collaboration.md          # 与开发助手协作：模式切换（docs/code/data/general）、上下文管理、回滚
├── specs/                           # 三、规范（长期生效，人与 AI 共同遵守）
│   ├── warehouse-naming-spec.md     # 库表命名规范 ✅（原 docs-agent-warehouse-naming-spec.md）
│   ├── code-agent-coding-spec.md    # code-agent 编码规范：SQL / Spark / Flink ✅
│   ├── agent-output-spec.md         # 各 Agent 输出物规范 ✅
│   └── design-doc-template.md       # 数仓设计文档模板（章节结构与口径写法，待写）
└── images/                          # 教程截图（docs 专用，勿与根 assets/ 混用）
    └── <主题名>/<场景>.png
```

> 说明：docs/ 根下现存的 7 个 `*-plan.md` 为内部工程方案，不属于本文档体系，保持原位不迁移、不在索引中维护。

## 内容分层定义

| 层 | 读者 | 回答的问题 | 写法要求 |
|---|---|---|---|
| advantages/ | 决策者、评估者 | 为什么是 DataForge 而不是传统本体建模 | 讲理念与对比；实证 Demo 以「优势 → 动作 → 可观察证据」组织，不写纯操作步骤 |
| guides/ | 新用户与日常使用者 | 「快速上手」「配置数据」「分配权限」「开发流程」这类事怎么从头做到尾 | 按应用主题串联，操作可跨模块；`quickstart.md` 为最短路径，步骤化、可复制粘贴、每步有预期结果 |
| specs/ | 开发者 + AI | 什么是对的：命名、编码、输出物 | 条款式、可校验、给正反例 |

## 实战指南统一骨架

除 `quickstart.md`（镜像体验型最短路径，按自身结构组织）外，guides/ 下每篇按此结构写，缺省小节可标「暂无」但不删除标题：

```markdown
# <主题名>
> 一句话定位：完成这件事的前后场景与最终产出。

## 前置条件
权限、依赖配置、后端服务、AI 运行时要求。

## 核心操作
按真实场景/步骤推进（可跨多个模块界面），每节含：目标 → 步骤 → 预期结果。
涉及规范的地方链接到 specs/ 对应文档，不复制规则正文。

## 与开发助手协作
本主题中如何唤起/使用 agent，提示词示例，AI 输出如何落回流程。
跨主题通用的技巧（模式切换、上下文、回滚）只写在 ai-collaboration.md，此处链接。

## 常见问题
报错现象 → 原因 → 处理办法。
```

## 写作约定

1. **文件名** kebab-case，一文件一主题；跨层复用的内容用链接而非复制。
2. **按主题不按模块**：一篇指南讲完一件事的完整路径，跨模块操作在同一篇内串联；模块仅作为入口出现（「在 XX 模块打开 YY」）。
3. **互链用相对路径**：如 `../guides/quickstart.md`、`../specs/warehouse-naming-spec.md`。
4. **一级标题唯一**，标题层级不跳级；每篇文档开头有一句话定位。
5. **正文段落首行缩进两个全角空格**（U+3000×2，Markdown 渲染不吞字）；表格、列表、引用块、代码块不缩进。
6. **命令块标注平台差异**：默认给 Git Bash 写法，Windows/macOS 差异用注释标明。
7. **截图**存 `docs/images/<主题名>/`，PNG 格式，文件名用场景英文或拼音；正文紧跟截图配一句要点说明。
8. **规范类文档**必须可校验：给出正例与反例，能被静态检查执行的规则注明检查方式。
9. **涉及设计文档（单一事实源）的内容**以 `specs/design-doc-template.md` 为准，不在指南里重复定义章节结构。
10. 状态标记：目录索引中的 ✅ 已有内容 / 🚧 编写中 / ⬜ 待编写。

## 现有文件迁移映射

> 迁移已于 2026-12-30 执行完毕（git mv）；`dsh-agent/src/shared/naming-rules.ts` 的 `DDL_NAMING_SPEC_PATH` 与各文档相对链接已同步修正。demo-metric-writeback.md 同日由 tutorials/ 移入 advantages/ 并改写为优势实证 Demo；quickstart.md 同日由 tutorials/ 移入 guides/，tutorials/ 目录已删除。images/ 为空目录（.gitkeep 占位）。

| 现路径 | 目标路径 | 说明 |
|---|---|---|
| quickstart.md | guides/quickstart.md | 先由 docs/ 根迁入 tutorials/，同日再移入 guides/ 并改写为「拉起演示镜像 → 看代码 → 问数」体验版；tutorials/ 已删除 |
| demo.md | advantages/demo-metric-writeback.md | 更名以体现场景，并移入 advantages/ 作为对比优势的实证 Demo |
| docs-agent-warehouse-naming-spec.md | specs/warehouse-naming-spec.md | 去掉 agent 前缀，面向人与 AI |
| code-agent-coding-spec.md | specs/code-agent-coding-spec.md | 原样迁移 |
| agent-output-spec.md | specs/agent-output-spec.md | 原样迁移 |
| 其余 7 个 `*-plan.md` | 保持原位 | 内部工程方案，不纳入文档体系 |

## 编写优先级

- **P0（先写）**：advantages 两篇（从根 README 第四节抽出扩写）、guides/quickstart 校对并补镜像地址、guides/dev-workflow、guides/ai-collaboration
- **P1（次之）**：guides/configure-datasource、guides/assign-permissions、guides/query-and-analysis、specs/ 四篇迁移校对与补写
- **P2（补全）**：guides/login-and-settings、guides/asset-and-lineage、advantages/demo-metric-writeback 校对、截图补齐
