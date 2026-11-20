/**
 * Electron 主进程发送守卫（electron-main/web-contents-guard）单测。
 *
 * 覆盖关闭期「渲染帧已销毁」这一类错误的识别、可用性探测与 send 守卫行为，
 * 不依赖真实 Electron 进程。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  guardWebContentsSend,
  isDisposedTargetError,
  isUsableTarget,
  type WebContentsSendTarget
} from '../src/electron-main/web-contents-guard';

interface FakeOptions {
  destroyed?: boolean;
  frameError?: string;
  sendError?: Error;
}

function createTarget(options: FakeOptions = {}): { target: WebContentsSendTarget; sent: Array<{ channel: string; args: unknown[] }> } {
  const sent: Array<{ channel: string; args: unknown[] }> = [];
  const target: WebContentsSendTarget = {
    isDestroyed: () => options.destroyed === true,
    get mainFrame() {
      if (options.frameError) {
        throw new Error(options.frameError);
      }
      return {};
    },
    send: (channel, ...args) => {
      if (options.sendError) {
        throw options.sendError;
      }
      sent.push({ channel, args });
    }
  };
  return { target, sent };
}

describe('isDisposedTargetError', () => {
  test('识别渲染帧已销毁 / 对象已销毁的关闭期错误', () => {
    assert.equal(isDisposedTargetError(new Error('Render frame was disposed before WebFrameMain could be accessed')), true);
    assert.equal(isDisposedTargetError(new Error('Object has been destroyed')), true);
    assert.equal(isDisposedTargetError(new Error('webContents was destroyed')), true);
  });

  test('其他错误不归类为关闭期错误', () => {
    assert.equal(isDisposedTargetError(new Error('network unreachable')), false);
    assert.equal(isDisposedTargetError('some string'), false);
  });
});

describe('isUsableTarget', () => {
  test('未销毁且 mainFrame 可访问时可用', () => {
    const { target } = createTarget();
    assert.equal(isUsableTarget(target), true);
  });

  test('已销毁或 mainFrame 访问抛错时不可用', () => {
    assert.equal(isUsableTarget(createTarget({ destroyed: true }).target), false);
    assert.equal(
      isUsableTarget(createTarget({ frameError: 'Render frame was disposed before WebFrameMain could be accessed' }).target),
      false
    );
    assert.equal(isUsableTarget(null), false);
  });
});

describe('guardWebContentsSend', () => {
  test('正常目标照常发送', () => {
    const { target, sent } = createTarget();
    assert.equal(guardWebContentsSend(target), true);
    target.send('channel-a', 1, 'x');
    assert.deepEqual(sent, [{ channel: 'channel-a', args: [1, 'x'] }]);
  });

  test('目标销毁或渲染帧不可访问时跳过发送', () => {
    const destroyed = createTarget({ destroyed: true });
    guardWebContentsSend(destroyed.target);
    destroyed.target.send('channel-a');
    assert.deepEqual(destroyed.sent, []);

    const disposedFrame = createTarget({ frameError: 'Render frame was disposed before WebFrameMain could be accessed' });
    guardWebContentsSend(disposedFrame.target);
    disposedFrame.target.send('channel-a');
    assert.deepEqual(disposedFrame.sent, []);
  });

  test('发送时抛出的关闭期错误被吞掉，其他异常原样抛出', () => {
    const disposed = createTarget({ sendError: new Error('Object has been destroyed') });
    guardWebContentsSend(disposed.target);
    assert.doesNotThrow(() => disposed.target.send('channel-a'));

    const failed = createTarget({ sendError: new Error('boom') });
    guardWebContentsSend(failed.target);
    assert.throws(() => failed.target.send('channel-a'), /boom/);
  });

  test('重复安装是幂等的', () => {
    const { target } = createTarget();
    assert.equal(guardWebContentsSend(target), true);
    assert.equal(guardWebContentsSend(target), false);
  });
});
