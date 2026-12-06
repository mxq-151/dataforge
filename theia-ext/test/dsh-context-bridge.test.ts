import assert from 'node:assert/strict';
import test from 'node:test';
import { DshContextBridge } from '../src/node/dsh/context-bridge.js';

test('context bridge rejects wrong token and serves scoped context', async () => {
  const bridge = new DshContextBridge();
  await bridge.start();
  try {
    bridge.setRunContext('s1', 't1', { apiHost: 'http://localhost:8082', authToken: 'secret' });
    const url = `${bridge.url}/v1/run-context?dataforgeSessionId=s1&turnId=t1`;
    const unauthorized = await fetch(url);
    assert.equal(unauthorized.status, 401);

    const response = await fetch(url, {
      headers: { authorization: `Bearer ${bridge.capabilityToken}` }
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      apiHost: 'http://localhost:8082',
      authToken: 'secret'
    });

    const missing = await fetch(
      `${bridge.url}/v1/run-context?dataforgeSessionId=s1&turnId=other`,
      { headers: { authorization: `Bearer ${bridge.capabilityToken}` } }
    );
    assert.equal(missing.status, 404);
  } finally {
    await bridge.stop();
  }
});

test('context bridge stores outcome and emits events', async () => {
  const bridge = new DshContextBridge();
  const events: Record<string, unknown>[] = [];
  bridge.onEvent(event => events.push(event));
  await bridge.start();
  try {
    const headers = {
      authorization: `Bearer ${bridge.capabilityToken}`,
      'content-type': 'application/json'
    };
    const outcome = {
      dataforgeSessionId: 's1',
      turnId: 't1',
      status: 'blocked',
      state: 'blocked',
      message: 'review failed'
    };
    const put = await fetch(`${bridge.url}/v1/outcome`, {
      method: 'PUT',
      headers,
      body: JSON.stringify(outcome)
    });
    assert.equal(put.status, 204);
    assert.deepEqual(bridge.getOutcome('s1', 't1'), outcome);

    const post = await fetch(`${bridge.url}/v1/events`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ type: 'state.entered', state: 'writing' })
    });
    assert.equal(post.status, 204);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.state, 'writing');
  } finally {
    await bridge.stop();
  }
});
