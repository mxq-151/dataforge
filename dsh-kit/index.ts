// @ts-nocheck
/** dsh profile 插件入口：装配问数、本体建模与任务约束。 */
import { registerGuard } from './shared/tools/task-policy';
import { registerOntology } from './shared/tools/ontology';
import { registerQa } from './shared/tools/qa';

export const name = 'dataforge-tools';
export const inject = ['tools', 'systemPrompt'];

export function apply(ctx) {
  registerQa(ctx);
  registerOntology(ctx);
  registerGuard(ctx);
}
