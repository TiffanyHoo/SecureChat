import { describe, expect, it } from 'vitest';
import {
  formatCountdown,
  initialSessionState,
  isFileAttachment,
  quoteSummary,
  sessionReducer,
  soleUrl,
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
      snapshot: {
        sessionId: 7,
        seq: 1,
        peerName: '',
        peerSupportsRecall: true,
        peerRecallUnknown: false,
        peerSupportsReceipt: false,
        peerSupportsTyping: false,
        peerSupportsPresence: false,
        ...payload,
      },
    });
    expect(snapshot.messages).toHaveLength(1);
    expect(snapshot.peerSupportsRecall).toBe(true);
  });

  const peerSupportsReceipts = (state: SessionState) =>
    sessionReducer(state, {
      type: 'event',
      event: event(2, 'peer-name', {
        name: '对方',
        supportsRecall: true,
        supportsReceipt: true,
        supportsTyping: true,
      } as never),
    });

  const sendOwn = (state: SessionState, uid: string) => {
    const pending = sessionReducer(state, {
      type: 'local-message',
      sender: '我',
      content: '你好',
      uid,
    });
    return sessionReducer(pending, { type: 'message-sent', uid });
  };

  it('消息状态按 发送中 → 已发送 → 已送达 → 已读 推进且不回退（issue #25）', () => {
    let state = peerSupportsReceipts(started());
    const pending = sessionReducer(state, {
      type: 'local-message',
      sender: '我',
      content: '你好',
      uid: 'm1',
    });
    expect(pending.messages.at(-1)?.status).toBe('sending');
    state = sendOwn(state, 'm1');
    expect(state.messages.at(-1)?.status).toBe('sent');

    state = sessionReducer(state, {
      type: 'event',
      event: event(3, 'receipt', { kind: 'read', uids: ['m1'] } as never),
    });
    expect(state.messages.at(-1)?.status).toBe('read');
    // 迟到的送达回执不能把已读改回已送达
    state = sessionReducer(state, {
      type: 'event',
      event: event(4, 'receipt', { kind: 'delivered', uids: ['m1'] } as never),
    });
    expect(state.messages.at(-1)?.status).toBe('read');
  });

  it('对方解读中回执把状态推进到解读中，之后的已读再推进到已读（issue #25）', () => {
    let state = sendOwn(peerSupportsReceipts(started()), 'm1');
    state = sessionReducer(state, {
      type: 'event',
      event: event(3, 'receipt', { kind: 'reading', uids: ['m1'] } as never),
    });
    expect(state.messages.at(-1)?.status).toBe('reading');
    // 解读中之后收到迟到的送达回执，不回退
    state = sessionReducer(state, {
      type: 'event',
      event: event(4, 'receipt', { kind: 'delivered', uids: ['m1'] } as never),
    });
    expect(state.messages.at(-1)?.status).toBe('reading');
    state = sessionReducer(state, {
      type: 'event',
      event: event(5, 'receipt', { kind: 'read', uids: ['m1'] } as never),
    });
    expect(state.messages.at(-1)?.status).toBe('read');
  });

  it('已读的消息被对方再次解读时回到解读中，看完后再次变为已读（issue #25）', () => {
    let state = sendOwn(peerSupportsReceipts(started()), 'm1');
    state = sessionReducer(state, {
      type: 'event',
      event: event(3, 'receipt', { kind: 'read', uids: ['m1'] } as never),
    });
    expect(state.messages.at(-1)?.status).toBe('read');
    state = sessionReducer(state, {
      type: 'event',
      event: event(4, 'receipt', { kind: 'reading', uids: ['m1'] } as never),
    });
    expect(state.messages.at(-1)?.status).toBe('reading');
    state = sessionReducer(state, {
      type: 'event',
      event: event(5, 'receipt', { kind: 'read', uids: ['m1'] } as never),
    });
    expect(state.messages.at(-1)?.status).toBe('read');
  });

  it('对端不支持回执或本端关闭回执时不展示消息状态（issue #25）', () => {
    const unsupported = sendOwn(started(), 'm1');
    expect(unsupported.messages.at(-1)?.status).toBeUndefined();

    const disabled = sendOwn(
      sessionReducer(peerSupportsReceipts(started()), { type: 'prefs', prefs: { receiptsEnabled: false } }),
      'm1',
    );
    expect(disabled.receiptsEnabled).toBe(false);
    expect(disabled.messages.at(-1)?.status).toBeUndefined();
    expect(JSON.parse(window.localStorage.getItem('schat-prefs') ?? '{}')).toEqual({
      receiptsEnabled: false,
      typingEnabled: true,
    });
  });

  it('关闭再打开“分享消息状态”后，已有消息的状态仍然保留（issue #25）', () => {
    let state = sendOwn(peerSupportsReceipts(started()), 'm1');
    state = sessionReducer(state, { type: 'prefs', prefs: { receiptsEnabled: false, typingEnabled: false } });
    expect(state.messages.at(-1)?.status).toBe('sent');
    // 关闭期间对端发来的回执照常记录
    state = sessionReducer(state, {
      type: 'event',
      event: event(3, 'receipt', { kind: 'read', uids: ['m1'] } as never),
    });
    state = sessionReducer(state, { type: 'prefs', prefs: { receiptsEnabled: true, typingEnabled: true } });
    expect(state.messages.at(-1)?.status).toBe('read');
  });

  it('收到对端消息清除输入提示，回执已读后移出待读列表（issue #25）', () => {
    let state = peerSupportsReceipts(started());
    state = sessionReducer(state, { type: 'event', event: event(3, 'typing', { active: true } as never) });
    expect(state.peerTyping).toBe(true);
    state = sessionReducer(state, {
      type: 'event',
      event: event(4, 'message', {
        uid: 'r1',
        sender: '对方',
        content: '来了',
        sentAtUnixMs: 1,
      } as never),
    });
    expect(state.peerTyping).toBe(false);
    expect(state.unreadPeerUids).toEqual(['r1']);

    state = sessionReducer(state, { type: 'read-sent', uids: ['r1'] });
    expect(state.unreadPeerUids).toEqual([]);

    // 断开后输入提示与待读列表必须清空
    state = sessionReducer(state, { type: 'event', event: event(5, 'typing', { active: true } as never) });
    state = sessionReducer(state, {
      type: 'event',
      event: event(6, 'disconnected', { reason: '对端断开' } as never),
    });
    expect(state.peerTyping).toBe(false);
    expect(state.unreadPeerUids).toEqual([]);
  });

  it('记录对端窗口焦点状态，断开后回到未知（状态灯）', () => {
    let state: SessionState = { ...started(), connectionState: 'established' };
    expect(state.peerFocused).toBeNull();

    state = sessionReducer(state, {
      type: 'event',
      event: event(1, 'peer-name', { name: '对方', supportsRecall: true, supportsPresence: true } as never),
    });
    expect(state.peerSupportsPresence).toBe(true);
    state = sessionReducer(state, {
      type: 'event',
      event: event(2, 'presence', { focused: true } as never),
    });
    expect(state.peerFocused).toBe(true);
    state = sessionReducer(state, {
      type: 'event',
      event: event(3, 'presence', { focused: false } as never),
    });
    expect(state.peerFocused).toBe(false);

    state = sessionReducer(state, {
      type: 'event',
      event: event(4, 'disconnected', { reason: '对端断开' } as never),
    });
    expect(state.peerFocused).toBeNull();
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
    expect(finished.messages.at(-1)?.content).toBe('通话已结束，回见！');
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

  it('发送文件：本地占位、完成、失败文案均按文件处理', () => {
    const state: SessionState = { ...started(), connectionState: 'established' };
    const local = sessionReducer(state, {
      type: 'local-file',
      sender: '我',
      uid: 'file-1',
      mime: 'application/pdf',
      name: '报告 v2.pdf',
      size: 5 * 1024 * 1024,
    });
    expect(local.messages.at(-1)?.attachment).toMatchObject({
      name: '报告 v2.pdf',
      status: 'sending',
      progress: 0,
    });
    expect(isFileAttachment(local.messages.at(-1)!.attachment!)).toBe(true);
    expect(quoteSummary(local.messages.at(-1)!)).toBe('[文件]');

    const sent = sessionReducer(local, {
      type: 'event',
      event: event(1, 'attachment-sent', { uid: 'file-1' } as never),
    });
    expect(sent.messages.at(-1)?.attachment).toMatchObject({ status: 'ready' });
    expect(isFileAttachment(local.messages.at(-1)!.attachment!)).toBe(true);

    const failed = sessionReducer(local, {
      type: 'attachment-failed',
      uid: 'file-1',
      reason: '文件发送失败：无法读取文件',
    });
    expect(failed.messages.at(-1)?.attachment).toMatchObject({
      status: 'failed',
      error: '文件发送失败：无法读取文件',
    });
  });

  it('接收文件：ready 后无需拉取内容即可保存，并记录保存结果', () => {
    const state: SessionState = { ...started(), connectionState: 'established' };
    const startedEvent = sessionReducer(state, {
      type: 'event',
      event: event(1, 'attachment-started', {
        uid: 'file-2',
        mime: 'application/zip',
        size: 1024,
        chunks: 1,
        direction: 'inbound',
        from: '对方',
        name: '资料.zip',
      } as never),
    });
    expect(startedEvent.messages.at(-1)?.attachment).toMatchObject({
      name: '资料.zip',
      status: 'receiving',
    });

    const ready = sessionReducer(startedEvent, {
      type: 'event',
      event: event(2, 'attachment-ready', {
        uid: 'file-2',
        mime: 'application/zip',
        size: 1024,
        width: 0,
        height: 0,
        name: '资料.zip',
        file: true,
      } as never),
    });
    expect(ready.messages.at(-1)?.attachment).toMatchObject({ status: 'ready', progress: 1 });

    const saving = sessionReducer(ready, { type: 'file-save-started', uid: 'file-2' });
    expect(saving.messages.at(-1)?.attachment).toMatchObject({ saving: true });
    const saved = sessionReducer(saving, {
      type: 'file-saved',
      uid: 'file-2',
      path: 'D:\\Downloads\\资料.zip',
    });
    expect(saved.messages.at(-1)?.attachment).toMatchObject({
      saving: false,
      savedPath: 'D:\\Downloads\\资料.zip',
    });

    const cancelled = sessionReducer(saving, { type: 'file-save-cancelled', uid: 'file-2' });
    expect(cancelled.messages.at(-1)?.attachment).toMatchObject({ saving: false });
    expect(cancelled.messages.at(-1)?.attachment?.savedPath).toBeUndefined();
  });

  it('旧版对端未声明 file 能力时记录为不支持', () => {
    const state: SessionState = { ...started(), connectionState: 'established' };
    const named = sessionReducer(state, {
      type: 'event',
      event: event(1, 'peer-name', { name: '旧版', supportsRecall: false } as never),
    });
    expect(named.peerSupportsFile).toBe(false);
    const modern = sessionReducer(state, {
      type: 'event',
      event: event(1, 'peer-name', {
        name: '新版',
        supportsRecall: true,
        supportsFile: true,
      } as never),
    });
    expect(modern.peerSupportsFile).toBe(true);
  });

  it('对端撤回能力未知时进入确认流程，确认后本会话内不再询问', () => {
    const state: SessionState = { ...started(), connectionState: 'established' };
    const unknown = sessionReducer(state, {
      type: 'event',
      event: event(1, 'peer-name', {
        name: '旧版',
        supportsRecall: false,
        recallUnknown: true,
      } as never),
    });
    expect(unknown.peerSupportsRecall).toBe(false);
    expect(unknown.peerRecallUnknown).toBe(true);

    const asked = sessionReducer(unknown, { type: 'recall-request', uid: 'msg-1' });
    expect(asked.recallConfirmUid).toBe('msg-1');
    expect(
      sessionReducer(asked, { type: 'recall-confirm-cancel' }).recallConfirmUid,
    ).toBeNull();

    const confirmed = sessionReducer(asked, { type: 'peer-recall-confirmed' });
    expect(confirmed.recallConfirmUid).toBeNull();
    expect(confirmed.peerSupportsRecall).toBe(true);
    expect(confirmed.peerRecallUnknown).toBe(false);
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

describe('soleUrl', () => {
  it('只在正文恰好是一个链接时返回它', () => {
    expect(soleUrl('https://example.com/a?b=1')).toBe('https://example.com/a?b=1');
    expect(soleUrl('  https://example.com/post/1  ')).toBe('https://example.com/post/1');
  });

  it('去掉链接末尾的标点，保留链接内部的括号', () => {
    expect(soleUrl('https://example.com/a.')).toBe('https://example.com/a');
    expect(soleUrl('https://en.wikipedia.org/wiki/Foo_(bar)')).toBe(
      'https://en.wikipedia.org/wiki/Foo_(bar)',
    );
  });

  it('链接夹杂其他内容或有多个链接时不生成卡片', () => {
    expect(soleUrl('看这里：https://example.com/post/1')).toBeNull();
    expect(soleUrl('https://a.com https://b.com')).toBeNull();
    expect(soleUrl('看这里 https://example.com/post/1，很有意思')).toBeNull();
    expect(soleUrl('见 https://en.wikipedia.org/wiki/Foo_(bar) 吧')).toBeNull();
    expect(soleUrl('(https://example.com)')).toBeNull();
    expect(soleUrl('https://example.com/post/1，很有意思')).toBeNull();
  });

  it('没有合法 http 链接时返回 null', () => {
    expect(soleUrl('没有链接的普通消息')).toBeNull();
    expect(soleUrl('ftp://example.com/file')).toBeNull();
    expect(soleUrl('https://')).toBeNull();
  });
});

describe('链接卡片状态', () => {
  const received = () =>
    sessionReducer(started(), {
      type: 'event',
      event: event(1, 'message', {
        uid: 'u1',
        sender: '对方',
        content: 'https://example.com/post',
        sentAtUnixMs: 1,
      } as never),
    });

  it('抓取成功后才生成卡片，预览图下载后填充', () => {
    const ready = sessionReducer(received(), {
      type: 'link-preview',
      uid: 'u1',
      meta: {
        url: 'https://example.com/post?id=1',
        title: '文章标题',
        description: '摘要',
        siteName: 'Example',
        imageUrl: 'https://example.com/cover.png',
      },
    });
    // 卡片打开的仍是正文里写的地址
    expect(ready.messages[0].preview).toMatchObject({
      url: 'https://example.com/post',
      title: '文章标题',
      siteName: 'Example',
      imageUrl: 'https://example.com/cover.png',
    });
    expect(ready.messages[0].preview?.image).toBeUndefined();

    const withImage = sessionReducer(ready, {
      type: 'link-preview-image',
      uid: 'u1',
      url: 'blob:preview',
    });
    expect(withImage.messages[0].preview?.image).toBe('blob:preview');
  });

  it('页面没有预览图时标记为无图', () => {
    const noImage = sessionReducer(received(), {
      type: 'link-preview',
      uid: 'u1',
      meta: { url: 'https://example.com/post', title: '只有标题' },
    });
    expect(noImage.messages[0].preview).toMatchObject({ image: null });
  });

  it('消息已被撤回时迟到的抓取结果不再生成卡片', () => {
    const recalled = sessionReducer(received(), {
      type: 'event',
      event: event(2, 'recall', { uid: 'u1' } as never),
    });
    const late = sessionReducer(recalled, {
      type: 'link-preview',
      uid: 'u1',
      meta: { url: 'https://example.com/post', title: '文章标题' },
    });
    expect(late.messages[0].preview).toBeUndefined();
    expect(late.messages[0].kind).toBe('system');
  });
});
