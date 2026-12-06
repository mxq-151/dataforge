/** 读取 Adapter 写入的任务简报（$DSH_HOME/dataforge-tasks/<sessionId>.json）。 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface TaskContextFile {
  taskProfile: string;
  label?: string;
  systemPrompt: string;
  outputContract?: string;
  dataTools?: string[];
  context?: string;
}

export function taskDir(): string {
  return join(process.env.DSH_HOME || process.cwd(), 'dataforge-tasks');
}

export function readTask(sessionId: string): TaskContextFile | null {
  try {
    return JSON.parse(readFileSync(join(taskDir(), `${sessionId}.json`), 'utf8')) as TaskContextFile;
  } catch {
    return null;
  }
}
