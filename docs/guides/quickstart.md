# 快速开始：拉起演示镜像，先看代码再问数

> 一句话定位：用一条 `docker run` 启动 DataForge 问数演示环境，打开桌面端后先在「开发助手 / 文件浏览器」看示例数仓代码，再到「数据探索」用自然语言问数看效果；不需要自己配置数据源、权限与调度。启动与编译桌面端见根目录 [README.md](../../README.md)。

> **待补充**：镜像仓库地址与标签尚未确定，本文统一用 `<镜像地址:标签>` 占位。当前后端仓库中的构建产物名为 `dataforge-askdata-demo:1.0`（见 `dataforge-server/askdata-demo-docker/build.sh`），确定发布地址后全局替换即可。

## 一、这个镜像里有什么

　　镜像基于后端仓库的 `askdata-demo-docker/Dockerfile` 构建，是只保留「后端 + 数据库」的精简演示环境，不包含 Spark / YARN / DolphinScheduler / Kyuubi / Ranger。

| 组件 | 镜像内状态 | 对演示的作用 |
| --- | --- | --- |
| dataforge-server（JDK 17） | 监听 `8082`，接口前缀 `/api` | 登录、项目、语义管理、智能问数后端 |
| PostgreSQL 18 | 监听 `5432`，数据落在命名卷 | 初始化 `dataforge` 库，执行仓库自带 DDL 与初始化 SQL |
| 初始化数据 | 内置 admin / test 账号、角色、菜单、代理用户、示例项目 | 登录后即可进入工作台，无需手工建用户与授权 |
| 语义种子 | `lexicon:common`（问数语义词典）、`lexicon:olist`（Olist 业务词典） | 问数按规范词汇检索、识别业务口径 |
| 数据源种子 | `postgresql_datasource` 指向容器内置 PostgreSQL / olist 数仓 | 数据探索选中它即可问数；`kyuubi_datasource` 指向外部 Kyuubi，精简镜像中忽略 |
| 问数开关 | `ASKDATA_ENABLED=true`、`ASKDATA_SCOPE_MODE=all` | 演示环境放开检索范围，避免未配置库白名单时查不到表 |

　　镜像只持久化 PostgreSQL 数据卷；每次启动会把镜像内的权威脚本、SQL 与配置同步到 `/opt/dataforge`，因此重建镜像后新版本脚本会生效。

## 二、前置条件

- Docker（能执行 `docker pull` / `docker run`）；
- DataForge 桌面端安装包或本地构建产物，安装与启动见 [README.md](../../README.md)；
- 本机 `8082`、`5432` 端口空闲；被占用时按第六节改用其他宿主机端口；
- 能拉取镜像的网络（如使用私有仓库，先完成登录）。

## 三、拉取并启动演示镜像

1. 拉取镜像（地址待补充）：

```bash
docker pull <镜像地址:标签>
```

2. 启动容器（等价于后端仓库 `askdata-demo-docker/run.sh` 的默认启动方式）：

```bash
docker run -d --name dataforge-askdata-demo \
  -p 8082:8082 \
  -p 5432:5432 \
  -v askdata-demo-pgdata18:/var/lib/postgresql/18/main \
  <镜像地址:标签>
```

　　演示环境可直接用镜像内置默认密钥；正式环境必须覆盖 `-e JWT_SECRET=<至少32字节的密钥>`，并按需覆盖 `-e PG_PASSWORD=<数据库口令>`。若同名容器已存在，先执行 `docker rm -f dataforge-askdata-demo`。

3. 确认启动完成：

```bash
docker logs -f dataforge-askdata-demo
```

　　看到 `[init] ===== askdata demo init done =====` 且后端启动日志不再滚动后，说明数据库初始化与后端服务均已就绪。此时后端地址为 `http://localhost:8082`。

## 四、登录并看代码

1. 启动 DataForge 桌面端；登录页填写后端地址 `http://localhost:8082`（容器若映射到其他端口，按实际端口填写）。
2. 账号使用镜像内置的演示账号：`admin`（超级管理员）或 `test`（测试用户）；口令为镜像内置的演示口令，仅用于本地演示，正式环境必须修改。登录页只保存「主机 + 用户名」，不落盘密码。
3. 进入「开发助手」，在项目列表选择示例项目：优先选择镜像预置的 olist 演示项目（如 `postgresql` / `demo`）；若当前镜像只包含初始化种子，则选择 `test_project`（名称「测试项目」）。
4. 在「文件浏览器」查看工作区代码。典型目录为 `~/.dataforge/localhost_8082/warehouse/<项目编码>/`，可看到：

| 路径 | 看什么 |
| --- | --- |
| `docs/<域>/<域>_数仓设计.md` | 分层、物理表映射、指标口径、清洗 / 质检规则的唯一事实源 |
| `ddl/postgresql/...` | 各层建表 DDL，与文档中的表一一对应 |
| `sql/postgresql/...`、`spark-app/...` | ETL SQL 与 Java / Scala 工程代码，SQL 中带 `@metric` / `@cleaning` / `@quality` 锚点 |

　　若镜像版本未预置示例工作区，在「开发助手」用数仓设计任务生成一份 olist 电商示例即可，代码会落到上述目录；完整链路示例见 [改指标 → 发布 → 问数生效](../advantages/demo-metric-writeback.md)。

## 五、看问数效果

1. 进入「数据探索」，在数据源下拉框选择 `postgresql_datasource`（容器内置 PostgreSQL / olist 数仓）。精简镜像中没有 Kyuubi，请勿选 `kyuubi_datasource`。
2. 任务类型选择「智能问数」，直接输入业务问题，例如：

```text
交易总额 GMV 怎么算
按客户所在州统计订单数怎么算
按商品品类统计平均评分怎么算
```

3. 预期效果：

- 口径段能识别「GMV / 交易额」「客户州」「商品品类」等规范词汇，这些词来自镜像内置的 `lexicon:common`；
- 检索结果优先给出高层汇总表（如 ADS 层的销售、评价类表），并按数仓分层优先级解释选表；
- 若镜像版本还预置了已发布的语义资产，口径段会显示 `publishVersion`，问数直接复用已发布的指标定义；SQL 校验通过后返回查询结果。

　　只装上镜像时看到的是「词典 + 检索 + 选表」效果；要看到「发布口径驱动出数」的完整效果，按 [改指标 → 发布 → 问数生效](../advantages/demo-metric-writeback.md) 走一次回写审批与全局发布。

## 六、常见问题

| 现象 | 排查方向 |
| --- | --- |
| 桌面端提示未探测到 dataforge-server | `docker ps` 看容器是否在运行；`docker logs` 看后端是否报错；登录页后端地址是否为 `http://localhost:8082`（含映射端口） |
| `8082` / `5432` 已被占用 | 改用 `-p 18082:8082 -p 15432:5432` 启动，桌面端后端地址相应改为 `http://localhost:18082` |
| 问数没有任何表命中 | 是否选了 `postgresql_datasource`；镜像内 `ASKDATA_ENABLED` 是否为 `true`；若使用外部数据源，检查库表元数据与语义词典是否已同步 |
| 「数据探索」里的数据源连不上 | 精简镜像只有 PostgreSQL；`kyuubi_datasource` 是外部引擎种子，此处不可用，换回 `postgresql_datasource` |
| 文件浏览器为空或看不到示例项目 | 确认已选择项目；工作区位于 `~/.dataforge/<后端主机>/warehouse/<项目编码>/`，可先用开发助手生成示例设计与代码 |
| 登录失败 | 确认使用镜像内置演示账号与口令；后端地址与端口是否匹配；SM2 登录密钥对异常时按镜像说明重新生成 |

## 七、下一步

- 想理解「为什么代码与口径不会两张皮」：看 [开发即治理](../advantages/comparison-with-ontology.md)；
- 想复核一次完整的「改指标 → 发布 → 问数」：看 [Demo](../advantages/demo-metric-writeback.md)；
- 需要按自己的环境从零配置数据源、权限与调度时，再参考后续实战指南，演示镜像不需要这些步骤。
