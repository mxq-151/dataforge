/**
 * 提交调度更新链路：已上线工作流必须先下线再更新（DS 不允许编辑 ONLINE 工作流）。
 */
import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import { updateWorkflowDefinition } from '../src/browser/dataforge/schedule/workflow-update';
import { ExecutionType, ReleaseState, type DolphinSchedulerApi } from '../src/browser/dataforge/types/dolphinscheduler';

function mockApi(
  events: string[],
  opts: { updateCode?: number; offlineCode?: number; updateMsg?: string; offlineMsg?: string } = {}
): DolphinSchedulerApi {
  return {
    workflowDefinition: {
      release: async (_projectCode: number, code: number, state: ReleaseState) => {
        events.push(`release:${code}:${ReleaseState[state]}`);
        return { code: opts.offlineCode ?? 0, msg: opts.offlineMsg ?? 'success', data: null };
      },
      update: async (_projectCode: number, code: number, data: { release?: boolean }) => {
        events.push(`update:${code}:release=${data.release}`);
        return { code: opts.updateCode ?? 0, msg: opts.updateMsg ?? 'success', data: null };
      }
    }
  } as unknown as DolphinSchedulerApi;
}

const payload = {
  name: 'wf',
  description: '',
  executionType: ExecutionType.PARALLEL,
  timeout: 0,
  globalParams: [],
  nodes: [],
  edges: [],
  release: false
};

describe('updateWorkflowDefinition：兼容已上线工作流不可编辑', () => {
  test('已上线：先下线再更新，并按目标状态恢复上线', async () => {
    const events: string[] = [];
    const result = await updateWorkflowDefinition(mockApi(events), 1, 100, { releaseState: 'ONLINE' }, { ...payload, release: true });
    assert.equal(result.autoOfflined, true);
    assert.deepEqual(events, ['release:100:OFFLINE', 'update:100:release=true']);
  });

  test('已上线且目标保持下线：先下线再以 OFFLINE 更新', async () => {
    const events: string[] = [];
    const result = await updateWorkflowDefinition(mockApi(events), 1, 100, { releaseState: ReleaseState.ONLINE }, payload);
    assert.equal(result.autoOfflined, true);
    assert.deepEqual(events, ['release:100:OFFLINE', 'update:100:release=false']);
  });

  test('未上线：直接更新，不调用下线', async () => {
    const events: string[] = [];
    const result = await updateWorkflowDefinition(mockApi(events), 1, 100, { releaseState: 'OFFLINE' }, payload);
    assert.equal(result.autoOfflined, false);
    assert.deepEqual(events, ['update:100:release=false']);
  });

  test('下线失败时终止，不再调用更新', async () => {
    const events: string[] = [];
    await assert.rejects(
      () => updateWorkflowDefinition(mockApi(events, { offlineCode: 500, offlineMsg: 'offline failed' }), 1, 100, { releaseState: 'ONLINE' }, payload),
      /offline failed/
    );
    assert.deepEqual(events, ['release:100:OFFLINE']);
  });

  test('更新失败时透出 DS 错误信息', async () => {
    const events: string[] = [];
    await assert.rejects(
      () =>
        updateWorkflowDefinition(mockApi(events, { updateCode: 10086, updateMsg: 'does not allow edit' }), 1, 100, { releaseState: 'ONLINE' }, payload),
      /does not allow edit/
    );
    assert.deepEqual(events, ['release:100:OFFLINE', 'update:100:release=false']);
  });
});
