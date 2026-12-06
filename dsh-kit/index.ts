// @ts-nocheck
/** dsh profile 插件入口：装配本体建模与任务约束。 */
import { registerGuard } from './shared/tools/task-policy';
import { registerOntology } from './shared/tools/ontology';

export const name = 'dataforge-tools';
export const inject = ['tools', 'systemPrompt'];

export function apply(ctx) {
  registerOntology(ctx);
  registerGuard(ctx);
}
