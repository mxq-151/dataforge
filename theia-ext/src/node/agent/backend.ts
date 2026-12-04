/**
 * P3：把归一化 Agent 网关挂到 Theia 后端（默认 127.0.0.1:4098）。
 *
 * 与旧 4096 桥并行运行；P5 前端切换后再收敛端口。
 */
import type { BackendApplicationContribution } from '@theia/core/lib/node/backend-application';
import * as os from 'node:os';
import * as path from 'node:path';
import { AgentGateway } from './gateway.js';
import { AgentService } from './service.js';
import { TranscriptStore } from './store.js';
import { AGENT_KITS, materializeUserKit } from '../agent-kit';
import { findRepoRoot, moduleDir } from '../repo-root.js';
import * as fs from 'node:fs';

export class AgentGatewayServer implements BackendApplicationContribution {
  private service?: AgentService;
  private gateway?: AgentGateway;
  private store?: TranscriptStore;

  async onStart(): Promise<void> {
    this.materializeAgentKits();
    this.store = new TranscriptStore(path.join(os.homedir(), '.dataforge', 'agent-transcripts.json'));
    this.service = new AgentService({ store: this.store });
    this.gateway = new AgentGateway({ service: this.service });
    try {
      const port = await this.gateway.listen();
      console.log(`[agent-gateway] 归一化 Agent 网关已监听 http://127.0.0.1:${port}`);
    } catch (error) {
      console.error('[agent-gateway] 监听失败:', error);
    }
  }

  /**
   * 五套 AgentKit 共用 ~/.dataforge/agents。启动时同步一次，确保原生
   * opencode 2.4.3 与 dsh 都能看到随包工具；单套失败只告警，不阻断网关。
   */
  private materializeAgentKits(): void {
    const home = os.homedir();
    const appPath = process.env.DATAFORGE_APP_PATH?.trim() || this.repoRoot();
    const resourcesPath = process.resourcesPath ?? '';
    for (const kit of AGENT_KITS) {
      try {
        // 依次探测：显式 env → 打包 Resources/<kit> → 仓库 resources/<kit>（开发态）。
        // dev Electron 也有 process.resourcesPath（指向 electron dist），不能据此判定
        // 是否打包；以 manifest.json 是否存在为准。
        const candidates = [
          process.env.DATAFORGE_RESOURCES_DIR ? path.join(process.env.DATAFORGE_RESOURCES_DIR, kit.dirName) : '',
          resourcesPath ? path.join(resourcesPath, kit.dirName) : '',
          path.join(appPath, 'resources', kit.dirName)
        ].filter((dir): dir is string => !!dir);
        const source = candidates.find(candidate => fs.existsSync(path.join(candidate, 'manifest.json')));
        if (!source) {
          console.warn(`[agent-gateway] 跳过 AgentKit ${kit.kit}：产物不存在（${candidates.join('、')}）`);
          continue;
        }
        const { materialized, link } = materializeUserKit(source, home, {
          appVersion: process.env.npm_package_version ?? '0.1.0',
          stateDir: kit.stateDir
        });
        if (!materialized.ok) {
          console.warn(`[agent-gateway] AgentKit ${kit.kit} 物化失败：${materialized.message ?? materialized.reason}`);
        } else if (link.conflicts.length > 0) {
          console.warn(`[agent-gateway] AgentKit ${kit.kit} 链接冲突：${link.conflicts.join('；')}`);
        }
      } catch (error) {
        console.warn(`[agent-gateway] AgentKit ${kit.kit} 物化异常：`, error);
      }
    }
  }

  /** bundle/tsc 布局通用的仓库根；打包后找不到仓库根时退回 cwd 上一级（仅作最后兜底）。 */
  private repoRoot(): string {
    return findRepoRoot(moduleDir(import.meta.url) ?? process.cwd()) ?? path.resolve(process.cwd(), '..');
  }

  async onStop(): Promise<void> {
    try {
      await this.gateway?.close();
    } catch {
      // 忽略关闭失败
    }
    try {
      await this.service?.stop();
    } catch {
      // 忽略关闭失败
    }
    this.gateway = undefined;
    this.service = undefined;
    this.store?.close();
    this.store = undefined;
  }
}
