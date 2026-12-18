import { describe, expect, it } from 'vitest';
import {
  formatCountdown,
  initialSessionState,
  quoteSummary,
  sessionReducer,
  type SessionState,
} from './store';
import type { SessionEvent } from './types';

const started = () =>
  sessionReducer(initialSessionState, {
    type: 'session-started',
    sessionId: 7,
    status: '正在连接',
  });

const event = (seq: number, kind: SessionEvent['kind'], payload: never): SessionEvent =>
  ({ sessionId: 7, seq, kind, payload }) as SessionEvent;

describe('sessionReducer', () => {
  it('忽略旧会话和重复序号事件', () => {
    const state = started();
    const oldSession = {
      sessionId: 6,
      seq: 1,
      kind: 'message',
      payload: { uid: 'u0', sender: '旧连接', content: '不应出现', sentAtUnixMs: 1 },
    } as const;
    expect(sessionReducer(state, { type: 'event', event: oldSession })).toBe(state);

    const message = event(2, 'message', {
      sender: '对方',
      content: '你好',
      sentAtUnixMs: 1,
    } as never);
    const received = sessionReducer(state, { type: 'event', event: message });
    expect(received.messages.at(-1)?.content).toBe('你好');
    expect(sessionReducer(received, { type: 'event', event: message })).toBe(received);
  });

  it('建立连接时应用密钥快照且只添加一次系统消息', () => {
    const state = started();
    const payload = {
      state: 'established',
      status: '安全会话已建立',
      epoch: 0,
      fingerprint: 'abc123',
      nextRotationUnixMs: 1000,
    } as const;
    const connected = sessionReducer(state, {
      type: 'event',
      event: event(1, 'state', payload as never),
    });
    expect(connected.connectionState).toBe('established');
    expect(connected.fingerprint).toBe('abc123');
    expect(connected.messages).toHaveLength(1);

    const snapshot = sessionReducer(connected, {
      type: 'snapshot',
      snapshot: { sessionId: 7, seq: 1, peerName: '', peerSupportsRecall: true, ...payload },
    });
    expect(snapshot.messages).toHaveLength(1);
    expect(snapshot.peerSupportsRecall).toBe(true);
  });

  it('密钥轮换与发起 OVER 不再插入冗余系统消息', () => {
    const state: SessionState = { ...started(), connectionState: 'established' };
    const rotated = sessionReducer(state, {
      type: 'event',
      event: event(1, 'key-rotated', {
        epoch: 2,
        fingerprint: 'new-fp',
        nextRotationUnixMs: 2000,
      } as never),
    });
    expect(rotated.epoch).toBe(2);
    expect(rotated.messages).toHaveLength(0);

    const waiting = sessionReducer(rotated, { type: 'over-requested' });
    expect(waiting.overPhase).toBe('waiting');
    expect(waiting.messages).toHaveLength(0);
  });

  it('引用回复在本地消息与对方消息上都记录被回复的 uid', () => {
    const state = started();
    const remote = sessionReducer(state, {
      type: 'event',
      event: event(1, 'message', {
        uid: 'u1',
        sender: '对方',
        content: '原消息',
        sentAtUnixMs: 1,
      } as never),
    });
    const local = sessionReducer(remote, {
      type: 'local-message',
      sender: '我',
      content: '本地回复',
      uid: 'u2',
      replyTo: 'u1',
    });
    const replied = sessionReducer(local, {
      type: 'event',
      event: event(2, 'message', {
        uid: 'u3',
        sender: '对方',
        content: '对方回复',
        sentAtUnixMs: 2,
        replyTo: 'u2',
      } as never),
    });

    expect(replied.messages[0]).not.toHaveProperty('replyTo');
    expect(replied.messages[1]).toMatchObject({ content: '本地回复', replyTo: 'u1' });
    expect(replied.messages[2]).toMatchObject({ content: '对方回复', replyTo: 'u2' });
    expect(quoteSummary(replied.messages[0])).toBe('原消息');
  });

  it('表情回应按 uid 归属并支持双方切换', () => {
    const state = started();
    const received = sessionReducer(state, {
      type: 'event',
      event: event(1, 'message', {
        uid: 'u1',
        sender: '对方',
        content: '你好',
        sentAtUnixMs: 1,
      } as never),
    });
    expect(received.messages.at(-1)?.uid).toBe('u1');

    const liked = sessionReducer(received, {
      type: 'toggle-reaction',
      uid: 'u1',
      reaction: 'like',
    });
    expect(liked.messages.at(-1)?.reactions).toEqual([{ reaction: 'like', self: true }]);

    const unliked = sessionReducer(liked, {
      type: 'toggle-reaction',
      uid: 'u1',
      reaction: 'like',
    });
    expect(unliked.messages.at(-1)?.reactions).toEqual([]);

    const peerLiked = sessionReducer(unliked, {
      type: 'event',
      event: event(2, 'reaction', { uid: 'u1', reaction: 'like' } as never),
    });
    expect(peerLiked.messages.at(-1)?.reactions).toEqual([{ reaction: 'like', self: false }]);
  });

  it('撤回仅作用于自己发送的消息并原位替换为系统提示', () => {
    const state = started();
    const withPeer = sessionReducer(state, {
      type: 'event',
      event: event(1, 'message', {
        uid: 'peer-1',
        sender: '对方',
        content: '对方消息',
        sentAtUnixMs: 1,
      } as never),
    });
    const withMine = sessionReducer(withPeer, {
      type: 'local-message',
      sender: '我',
      content: '我的消息',
      uid: 'mine-1',
    });
    const mineId = withMine.messages[1].id;

    const untouched = sessionReducer(withMine, { type: 'recall', uid: 'peer-1' });
    expect(untouched.messages[1]).toMatchObject({ kind: 'mine', content: '我的消息' });

    const recalled = sessionReducer(withMine, { type: 'recall', uid: 'mine-1' });
    expect(recalled.messages).toHaveLength(2);
    expect(recalled.messages[1]).toEqual({
      id: mineId,
      kind: 'system',
      content: '你撤回了一条消息',
    });
    expect(recalled.messages[1]).not.toHaveProperty('uid');
    expect(recalled.messages[1]).not.toHaveProperty('attachment');

    const peerRecalled = sessionReducer(withMine, {
      type: 'event',
      event: event(2, 'recall', { uid: 'peer-1' } as never),
    });
    expect(peerRecalled.messages[0]).toMatchObject({
      kind: 'system',
      content: '对方撤回了一条消息',
    });
    expect(peerRecalled.messages[1]).toMatchObject({ kind: 'mine', content: '我的消息' });

    const peerCannotRecallMine = sessionReducer(withMine, {
      type: 'event',
      event: event(2, 'recall', { uid: 'mine-1' } as never),
    });
    expect(peerCannotRecallMine.messages[1]).toMatchObject({ kind: 'mine', content: '我的消息' });
  });

  it('收到 OVER 请求时插入卡片，撤回时移除', () => {
    const state: SessionState = {
      ...started(),
      connectionState: 'established',
    };
    const asking = sessionReducer(state, {
      type: 'event',
      event: event(1, 'over', { kind: 'request' } as never),
    });
    expect(asking.overPhase).toBe('peer-asking');
    expect(asking.messages.some((message) => message.kind === 'over-card')).toBe(true);

    const cancelled = sessionReducer(asking, {
      type: 'event',
      event: event(2, 'over', { kind: 'cancel' } as never),
    });
    expect(cancelled.overPhase).toBe('idle');
    expect(cancelled.messages.some((message) => message.kind === 'over-card')).toBe(false);
  });

  it('拒绝 OVER 后移除确认卡片，保留已有消息并恢复可发起状态', () => {
    const state: SessionState = { ...started(), connectionState: 'established' };
    const asking = sessionReducer(state, {
      type: 'event',
      event: event(1, 'over', { kind: 'request' } as never),
    });
    const withMessages: SessionState = {
      ...asking,
      messages: [...asking.messages, { id: 'draft-context', kind: 'mine', content: '先继续聊' }],
    };

    const rejected = sessionReducer(withMessages, { type: 'over-rejected' });

    expect(rejected.overPhase).toBe('idle');
    expect(rejected.messages.some((message) => message.kind === 'over-card')).toBe(false);
    expect(rejected.messages.some((message) => message.id === 'draft-context')).toBe(true);
    expect(rejected.messages.at(-1)?.content).toBe('你选择了继续聊天。');
  });

  it('接受 OVER 后移除确认卡片并进入结束状态', () => {
    const state: SessionState = { ...started(), connectionState: 'established' };
    const asking = sessionReducer(state, {
      type: 'event',
      event: event(1, 'over', { kind: 'request' } as never),
    });

    const finished = sessionReducer(asking, {
      type: 'over-finish',
      reason: '对方接受了 OVER',
    });

    expect(finished.overPhase).toBe('idle');
    expect(finished.overEnding).toBe(true);
    expect(finished.messages.some((message) => message.kind === 'over-card')).toBe(false);
    expect(finished.messages.at(-1)?.content).toContain('通话结束');
  });

  it('图片消息从发送进度到完成', () => {
    const state: SessionState = { ...started(), connectionState: 'established' };
    const local = sessionReducer(state, {
      type: 'local-image',
      sender: '我',
      uid: 'img-1',
      mime: 'image/png',
      size: 1000,
      url: 'blob:local',
    });
    expect(local.messages.at(-1)?.attachment?.status).toBe('sending');
    expect(local.messages.at(-1)?.attachment?.progress).toBe(0);

    const progress = sessionReducer(local, {
      type: 'attachment-progress',
      uid: 'img-1',
      transferred: 500,
      total: 1000,
    });
    expect(progress.messages.at(-1)?.attachment?.progress).toBe(0.5);

    const sent = sessionReducer(progress, { type: 'attachment-sent', uid: 'img-1' });
    expect(sent.messages.at(-1)?.attachment).toMatchObject({
      status: 'ready',
      progress: 1,
      url: 'blob:local',
    });
  });

  it('接收图片先建占位，hydrated 后写入 Blob URL', () => {
    const state: SessionState = { ...started(), connectionState: 'established' };
    const startedEvent = sessionReducer(state, {
      type: 'event',
      event: event(1, 'attachment-started', {
        uid: 'img-2',
        mime: 'image/jpeg',
        size: 2048,
        chunks: 1,
        direction: 'inbound',
        from: '对方',
      } as never),
    });
    expect(startedEvent.messages.at(-1)?.attachment).toMatchObject({
      status: 'receiving',
      progress: 0,
    });

    const ready = sessionReducer(startedEvent, {
      type: 'event',
      event: event(2, 'attachment-ready', {
        uid: 'img-2',
        mime: 'image/jpeg',
        size: 2048,
        width: 640,
        height: 480,
      } as never),
    });
    expect(ready.messages.at(-1)?.attachment).toMatchObject({
      status: 'receiving',
      progress: 1,
      width: 640,
      height: 480,
    });

    const hydrated = sessionReducer(ready, {
      type: 'attachment-hydrated',
      uid: 'img-2',
      url: 'blob:remote',
      mime: 'image/jpeg',
      width: 640,
      height: 480,
    });
    expect(hydrated.messages.at(-1)?.attachment).toMatchObject({
      status: 'ready',
      url: 'blob:remote',
    });
  });

  it('图片失败与取消状态可更新', () => {
    const state: SessionState = { ...started(), connectionState: 'established' };
    const local = sessionReducer(state, {
      type: 'local-image',
      sender: '我',
      uid: 'img-3',
      mime: 'image/png',
      size: 100,
      url: 'blob:local',
    });
    const failed = sessionReducer(local, {
      type: 'event',
      event: event(1, 'attachment-failed', { uid: 'img-3', reason: 'too-large' } as never),
    });
    expect(failed.messages.at(-1)?.attachment).toMatchObject({
      status: 'failed',
      error: 'too-large',
    });

    const cancelled = sessionReducer(local, { type: 'attachment-cancelled', uid: 'img-3' });
    expect(cancelled.messages.at(-1)?.attachment?.status).toBe('cancelled');
  });

  it('新会话清空消息、房间码和 OVER 状态', () => {
    const state: SessionState = {
      ...started(),
      generatedCode: 'SC1-secret',
      overPhase: 'waiting',
      overEnding: true,
    };
    const next = sessionReducer(state, {
      type: 'session-started',
      sessionId: 8,
      status: '新会话',
    });
    expect(next.sessionId).toBe(8);
    expect(next.generatedCode).toBe('');
    expect(next.overPhase).toBe('idle');
    expect(next.overEnding).toBe(false);
    expect(next.messages).toHaveLength(0);
  });
});

describe('formatCountdown', () => {
  it('向上取整并 clamp 到零', () => {
    expect(formatCountdown(11_001, 10_000)).toBe('00:00:02');
    expect(formatCountdown(9_000, 10_000)).toBe('00:00:00');
    expect(formatCountdown(null, 10_000)).toBe('--:--:--');
  });
});
