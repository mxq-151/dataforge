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

export class AgentGatewayServer implements BackendApplicationContribution {
  private service?: AgentService;
  private gateway?: AgentGateway;
  private store?: TranscriptStore;

  async onStart(): Promise<void> {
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
