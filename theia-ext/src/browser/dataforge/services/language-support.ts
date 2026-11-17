/**
 * Java 工程导入触发器。
 *
 * JDT.LS 的 Maven 导入器（includeNested=false）在旧结构里会把 warehouse/<project>
 * 当成一个 Maven 工程，从而不再下钻导入 spark-app/flink-app 的独立 pom。
 * electron-app 的偏好设置里用 java.import.exclusions 的 `!` 反向规则放行了两个 app，
 * 但运行期新增/切换项目后需要显式让 JDT.LS 重新扫描工作区。
 *
 * 这里只做一件事：在启动和项目切换后调用 redhat.java 贡献的
 * `java.project.import.command`；命令尚未注册（插件未激活）时按退避重试。
 * 不修改工作区根、文件浏览器 cwd 或 opencode 的目录下发。
 */
import { injectable, inject } from '@theia/core/shared/inversify';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { CommandRegistry } from '@theia/core/lib/common/command';

import { DataforgeService } from '../../dataforge-service';

const JAVA_IMPORT_COMMAND = 'java.project.import.command';
const RETRY_DELAYS_MS = [1500, 3000, 6000, 10000, 20000, 30000];

@injectable()
export class LanguageSupportContribution implements FrontendApplicationContribution {

    @inject(DataforgeService)
    protected readonly dataforge: DataforgeService;

    @inject(CommandRegistry)
    protected readonly commands: CommandRegistry;

    protected timer: number | undefined;

    onStart(): void {
        this.dataforge.onDidChangeWorkspaceRoot(() => this.scheduleImport(true));
        this.scheduleImport(true);
    }

    protected scheduleImport(retry: boolean): void {
        if (this.timer !== undefined) {
            window.clearTimeout(this.timer);
            this.timer = undefined;
        }
        const delay = retry ? RETRY_DELAYS_MS[0] : 0;
        this.timer = window.setTimeout(() => {
            this.timer = undefined;
            this.triggerImport(0);
        }, delay);
    }

    protected triggerImport(attempt: number): void {
        const command = this.commands.getCommand(JAVA_IMPORT_COMMAND);
        if (!command) {
            // root 切换后插件可能还没激活：有限次退避，避免无意义轮询
            if (attempt < RETRY_DELAYS_MS.length) {
                this.timer = window.setTimeout(() => {
                    this.timer = undefined;
                    this.triggerImport(attempt + 1);
                }, RETRY_DELAYS_MS[attempt]);
            }
            return;
        }
        this.commands.executeCommand(JAVA_IMPORT_COMMAND).catch(error => {
            console.warn('[language-support] java.project.import.command 执行失败', error);
        });
    }
}
