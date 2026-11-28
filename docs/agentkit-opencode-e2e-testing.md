# AgentKit E2E 测试手册：获取 Token、启动 opencode sidecar、驱动真实会话

> 适用场景：桌面应用（DataForge Electron）不可用或不想占用它时，在本机自建一套等价的
> opencode sidecar + 凭据环境，端到端驱动 AgentKit 工作流（如需求编写 `write-req`）做验收测试。
>
> 依据 2026-11-25 对 `test_project` 的实测整理；涉及的所有默认值都以
> `dataforge-server/src/main/resources/application.yml` 与 `theia-ext/src/node/opencode-manager.ts` 为准。

---

## 0. 前置条件

| 条件 | 检查方式 | 不满足时 |
|---|---|---|
| dataforge-server 运行（:8082） | `curl -s -o /dev/null -w '%{http_code}' http://localhost:8082/api/ontology/v1/schema-releases/latest` 返回 401/200 | 起 `dataforge-allinone` 容器 |
| agentkit 已物化 | `ls ~/.dataforge/agents/agent` 能看到 doc-orchestrator 等 | `npm run build:agentkits && npm run materialize:agentkits` |
| `~/.opencode` 软链到 `~/.dataforge/agents` | `ls -la ~/.opencode` | 同上（materialize 自动建链） |
| 模型 API Key | 设置页配置的同一份（DeepSeek 等） | 见 §2.3 从应用存储提取 |
| 本体命名空间有已发布快照 | `GET /api/ontology/v1/dataset-snapshots?projectKey=<key>`（需 token，见 §1） | 知识库面板「发布快照」或 `POST /dataset-snapshots` |

> ⚠️ 全程涉及两类敏感值：**后端 JWT**（§1 自签）与 **LLM API Key**（§2.3 提取）。
> 都只写入临时文件/环境变量，不要回显、不要提交进仓库，测完按 §6 清理。

---

## 1. 获取后端 Token

两条路：正式登录（SM2+SM4，复杂）与本地自签 JWT（dev 环境推荐）。**生产/远端实例严禁自签**。

### 1.1 前提：确认 JWT secret 是默认值

容器没有注入 `JWT_SECRET` 时，后端使用 `application.yml` 的开发默认值
（`jwt.secret: ${JWT_SECRET:dataforge-server-jwt-secret-key-2024-very-long-secret}`）。确认方式：

```bash
docker inspect dataforge-allinone --format '{{range .Config.Env}}{{println .}}{{end}}' | grep JWT_SECRET
# 无输出 = 使用默认值，可以自签
```

### 1.2 自签 Token（HS256，claims 与 `JwtTokenUtils.generateToken` 对齐）

```python
# /tmp/mint_token.py
import hmac, hashlib, base64, json, time

secret = b"dataforge-server-jwt-secret-key-2024-very-long-secret"  # 同 application.yml
def b64(d): return base64.urlsafe_b64encode(d).rstrip(b'=')

now = int(time.time())
claims = {"userId": 1, "username": "admin", "role": "ROLE_SUPER_ADMIN", "isAdmin": True,
          "iat": now, "exp": now + 86400}
header  = b64(json.dumps({"alg": "HS256"}).encode().replace(b' ', b''))
payload = b64(json.dumps(claims).encode().replace(b' ', b''))
sig     = b64(hmac.new(secret, header + b'.' + payload, hashlib.sha256).digest())
open('/tmp/df_token.txt', 'w').write((header + b'.' + payload + b'.' + sig).decode())
```

`userId=1` 取 `sys_user` 表 admin 行；`role` 必须带 `ROLE_` 前缀（`RoleType.getAuthority()` 的约定）。

### 1.3 验证

```bash
TOKEN=$(cat /tmp/df_token.txt)
curl -s -H "Authorization: Bearer $TOKEN" \
  "http://localhost:8082/api/ontology/v1/ingest/generations?projectKey=test_project&limit=5"
# {"code":200,"message":"操作成功","data":[]} 即为可用；401 说明 secret 被环境变量覆盖了
```

### 1.4 备选：正式登录（SM2 + SM4 信封）

登录接口不接受明文密码：`POST /api/system/auth/login` 要求
`{username, mode, encryptedKey, iv, ciphertext}`，其中 ciphertext 是
**SM4-CBC(JSON{password,timestamp,nonce})**、encryptedKey 是 **SM2(C1C3C2) 加密的 SM4 密钥**，
公钥从免鉴权的 `GET /api/system/auth/public-key` 获取。前端实现在
`theia-ext/src/browser/dataforge/api/loginCrypto.ts`（依赖 `sm-crypto`），可原样移植成 Node 脚本。
仅当需要真实用户身份/审计留痕时才走这条路。

---

## 2. 启动 opencode sidecar

### 2.1 组装 `OPENCODE_CONFIG_CONTENT`

这是应用的 `buildConfigContent()`（`theia-ext/src/node/opencode-manager.ts:230`）产出的
等价 JSON。字段：

```jsonc
{
  "model": "deepseek/deepseek-flash",            // providerID/modelID，作为默认模型
  "permission": {
    "external_directory": { "*": "deny", "/Users/<you>/.dataforge/*": "allow" },
    "edit": { "docs/*_开发需求.md": "deny" },
    "bash": { "*": "allow", "mysql*": "deny", "spark*": "deny", "git push --force*": "deny", "...": "..." }
  },
  "provider": {
    "deepseek": {
      "options": { "apiKey": "<LLM KEY>", "baseURL": "https://api.deepseek.com" },
      "models": { "deepseek-flash": { "options": { "reasoningEffort": "high" } } }
    }
  }
}
```

要点：

- **模型 ID 必须真实存在**。DeepSeek 账号可用模型用 `GET https://api.deepseek.com/models`（带 key）查，
  当前是 `deepseek-flash` / `deepseek-v4-pro`；设置页里的 "ds-flash" 只是显示名，实际 modelID 是 `deepseek-flash`。
  用不存在的 ID 会得到 `ProviderModelNotFoundError`（且提示语会列出可用项，可借此纠正）。
- `permission` 建议照抄应用版本（`opencode-manager.ts:236-270`），否则子代理可能读不到
  `~/.dataforge` 下的派发证据，或放开危险的 bash 命令。
- `reasoningEffort` 仅对支持 effort 的模型有意义（DeepSeek flash 支持 low/high/max）。

**生成 env 文件时不要手写 shell**，用 Python 做两层转义（外层 JSON 字符串转义内层引号）：

```python
import json
config = { ... }  # 上面的结构
with open('/tmp/df_opencode_env.sh', 'w') as f:
    f.write("export OPENCODE_CONFIG_CONTENT=" + json.dumps(json.dumps(config, ensure_ascii=False)) + "\n")
    f.write('export OPENCODE_CONFIG_DIR="$HOME/.dataforge"\n')
    f.write('export DATAFORGE_API_HOST="http://localhost:8082"\n')
    f.write('export DATAFORGE_OPENCODE_URL="http://127.0.0.1:4096"\n')
    f.write(f'export DATAFORGE_AUTH_TOKEN="{open("/tmp/df_token.txt").read().strip()}"\n')
```

### 2.2 从应用存储提取 LLM Key（可选）

设置页的 LLM 配置存在 Electron 渲染进程 localStorage，落盘在
`~/Library/Application Support/DataForge/Local Storage/leveldb/`。
配置值被 LevelDB 前缀压缩打碎，直接 strings 会缺字符，稳妥做法：

```python
import re, glob
for f in glob.glob('/Users/<you>/Library/Application Support/DataForge/Local Storage/leveldb/*'):
    raw = open(f, 'rb').read()
    for m in re.finditer(rb'sk-[A-Za-z0-9]{16,64}', raw):
        print(f.split('/')[-1], m.group(0).decode()[:8] + '…' + f' (len {len(m.group(0))})')
```

**坑**：key 后面紧跟 JSON 收尾引号 `"`，正则 `{16,64}` 可能把它吞进匹配（长度 36 而真实 35）。
截取后务必检查 `key.endswith('"')`，或用 `/models` 接口实测——尾部带引号的 key 会报
`Authentication Fails, Your api key: ****xxx" is invalid`（掩码里那个引号就是罪证）。

### 2.3 启动与健康检查

```bash
source /tmp/df_opencode_env.sh
"$HOME/Desktop/dataforge-new/electron-app/resources/binaries/opencode-darwin-arm64" \
  serve --hostname=127.0.0.1 --port=4096 --print-logs --log-level INFO
```

- **必须放在受管后台里跑**（`run_in_background` / `nohup`+独立会话）。普通 `cmd &` 会在
  shell 退出时被杀——表现为「健康检查 200，几秒后 connection refused」。
- 端口 4096 与应用互斥：应用开着会占端口（或反之）。先确认
  `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:4096/health`，200 = 已有实例在跑。
- 就绪后 `GET /doc` 返回 OpenAPI（162 个路径），`GET /agent` 应能看到
  `doc-orchestrator` / `write-req` 等 agentkit 条目；看不到说明物化或软链有问题。

---

## 3. 驱动会话

所有请求带目录作用域（二者任选，建议都带）：
`?directory=<项目工作区>` + 头 `x-opencode-directory: <项目工作区>`。
测试目录用 `~/.dataforge/localhost_8082/warehouse/test_project`。

### 3.1 创建会话

```bash
WS="$HOME/.dataforge/localhost_8082/warehouse/test_project"
curl -s -X POST "http://127.0.0.1:4096/session?directory=$WS" \
  -H "x-opencode-directory: $WS" -H "Content-Type: application/json" \
  -d '{"title":"req-doc e2e test"}'
# 响应里的 id 即 sessionID（^ses_）
```

### 3.2 发 AgentKit 命令（对应应用的 session.command 路由）

```bash
SID=<sessionID>
curl -s -X POST "http://127.0.0.1:4096/session/$SID/command?directory=$WS" \
  -H "x-opencode-directory: $WS" -H "Content-Type: application/json" \
  -d '{"command":"write-req","arguments":"帮我编写客户行为分析和客户画像需求文档","agent":"doc-orchestrator","model":"deepseek/deepseek-flash"}'
```

要点：

- 命令名 / agent 名与 `theia-ext/.../agentKitTasks.ts` 的 `AGENTKIT_TASKS` 一致
  （write-req ↔ doc-orchestrator）。
- **会话会记住首次使用的 model**。如果会话是用旧配置建的，后续 command 必须显式带
  `model` 覆盖，否则报 `ProviderModelNotFoundError: Model not found: …`。
- 失败响应是 `{"name":"UnknownError","data":{"message":"…","ref":"err_xxx"}}` + HTTP 500；
  拿 `ref` 去 sidecar stdout（或 `~/.local/share/opencode/log/opencode.log`）定位。
- 纯对话（非任务参数）走 `POST /session/{id}/prompt_async`（HTTP 204，异步执行），
  body 为 `{"parts":[{"type":"text","text":"…"}],"agent":"doc-orchestrator","model":{"providerID":"…","modelID":"…"}}`。

### 3.3 轮询进展

```bash
curl -s "http://127.0.0.1:4096/session/$SID/message?directory=$WS" -H "x-opencode-directory: $WS"
```

每条消息的 `parts[]` 里：`type=tool` 的项带 `tool` 名与 `state.status`；
关注 `req-dataset → req-domain×N → req-render → req-validate → req-finalize` 的顺序与状态。
`req-finalize` completed 即全流程结束，最后一条 assistant 文本是完整汇报（产物路径都在里面）。

---

## 4. 实测记录（2026-11-25，test_project）

前置：为 `test_project` 发布快照 `snap-9e57e489…`（455 实体 v4，手工发布无 manifest）。

| 阶段 | 结果 |
|---|---|
| S0 `req-dataset` | ✅ 未传 `--snapshot`，自动兜底命中手工快照（`resolvedBy=manual`），`integrity=ok` |
| S1 `req-domain`×6 | ✅ 六域上下文全取到 |
| S2 `req-render` | dryRun 先被 `E_DATASET_UNGATED` 拦（预期门禁）；用户确认 `allowUngated=true` 后渲染 4 域 9 章 |
| S3 `req-validate` | `pass=false`，8 个阻断全是本体数据缺口（6×`E_NO_METRIC` + 2 域未渲染），非链路错误 |
| S4 `req-finalize` | ✅ `allowPartial=true`，handoff v2 写入，`missing=[logistics,product]` 如实标注 |

产物：`~/.dataforge/localhost_8082/warehouse/test_project/requirement-docs/{域}/*_开发需求.md`
与 `…/procs/test_project/runs/req-*/req-doc/`（delivery-map、review-report、handoff.json）。

已知语义：run 内后续工具经 `loadFromRun` 用钉住的 snapshotId 重载，`resolvedBy` 显示
`explicit`（仅首个 S0 是 `manual`）——不是 bug。

已知遗留：`req-validate` 的 `checkGraph` 在不带实体选择器时返回 `E_GRAPH_UNAVAILABLE`
（stored 模式要求 entityIds/entityTypes/domainCode 至少一个），本次仅结构闭合检查、无图级校验。

---

## 5. 常见故障速查

| 症状 | 原因 | 处理 |
|---|---|---|
| 健康检查 200 后几秒 connection refused | sidecar 被退出中的 shell 杀掉 | 放到受管后台任务里跑 |
| `Authentication Fails, Your api key: ****xxx" is invalid` | key 尾部混进了 leveldb 的收尾引号 | 截取 35 位 / 检查 `endswith('"')`；用 `/models` 实测 |
| `ProviderModelNotFoundError: Model not found: …` | 模型 ID 不存在，或会话记住了旧 model | 用 `/models` 查真实 ID；command 显式传 `model` |
| 500 + `ref=err_xxx` | 见 sidecar stdout / opencode.log | 按 ref 搜日志 |
| agent 列表里没有 doc-orchestrator | agentkit 未物化 / 软链断 | `npm run materialize:agentkits` |
| 工具报「未注入 DATAFORGE_API_HOST」 | env 没传进 sidecar | 确认 `source` 在同一 shell、变量名拼写 |

## 6. 清理

```bash
# 停 sidecar（受管任务用 TaskStop / kill 对应 pid）
lsof -iTCP:4096 -sTCP:LISTEN   # 确认已释放
rm -f /tmp/df_token.txt /tmp/df_opencode_env.sh   # 凭据类临时文件必删
```

测试产物（快照、生成的需求文档）保留即可——它们就是交付物。若要重置本体：
知识库面板或 `POST /seed/tpcds` 重新播种后**必须再发布一次快照**（seed 不产快照）。
