import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import App from './App';
import { DISPLAY_NAME_STORAGE_KEY } from './components/NameSetup';
import type { SessionEvent, SessionSnapshot } from './types';

const mocks = vi.hoisted(() => ({
  createRoom: vi.fn(),
  joinRoom: vi.fn(),
  disconnect: vi.fn(),
  sendMessage: vi.fn(),
  sendImage: vi.fn(),
  openImagePreview: vi.fn(),
  cancelImage: vi.fn(),
  getAttachment: vi.fn(),
  sendReaction: vi.fn(),
  recallMessage: vi.fn(),
  rekeyNow: vi.fn(),
  sendOver: vi.fn(),
  sendTyping: vi.fn().mockResolvedValue(undefined),
  sendPresence: vi.fn().mockResolvedValue(undefined),
  sendReceipt: vi.fn().mockResolvedValue(undefined),
  setReceiptsEnabled: vi.fn().mockResolvedValue(undefined),
  eventHandler: undefined as ((event: SessionEvent) => void) | undefined,
  onSessionEvent: vi.fn(),
  getSnapshot: vi.fn(),
  takeSessionRestore: vi.fn(),
  writeText: vi.fn(),
}));

vi.mock('./api', () => ({
  createRoom: mocks.createRoom,
  joinRoom: mocks.joinRoom,
  disconnect: mocks.disconnect,
  sendMessage: mocks.sendMessage,
  sendImage: mocks.sendImage,
  openImagePreview: mocks.openImagePreview,
  cancelImage: mocks.cancelImage,
  getAttachment: mocks.getAttachment,
  sendReaction: mocks.sendReaction,
  recallMessage: mocks.recallMessage,
  rekeyNow: mocks.rekeyNow,
  sendOver: mocks.sendOver,
  sendTyping: mocks.sendTyping,
  sendPresence: mocks.sendPresence,
  sendReceipt: mocks.sendReceipt,
  setReceiptsEnabled: mocks.setReceiptsEnabled,
  onSessionEvent: mocks.onSessionEvent,
  getSnapshot: mocks.getSnapshot,
  takeSessionRestore: mocks.takeSessionRestore,
}));

vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({ writeText: mocks.writeText }));

const emptySnapshot: SessionSnapshot = {
  sessionId: null,
  seq: 0,
  state: 'idle',
  status: '未连接',
  peerName: '',
  peerSupportsRecall: true,
  peerRecallUnknown: false,
  peerSupportsReceipt: false,
  peerSupportsTyping: false,
  peerSupportsPresence: false,
  epoch: 0,
  fingerprint: '',
  nextRotationUnixMs: null,
};

describe('App', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    mocks.eventHandler = undefined;
    mocks.onSessionEvent.mockImplementation((handler) => {
      mocks.eventHandler = handler;
      return Promise.resolve(vi.fn());
    });
    mocks.getSnapshot.mockResolvedValue(emptySnapshot);
    mocks.takeSessionRestore.mockResolvedValue(null);
    mocks.createRoom.mockResolvedValue({ sessionId: 1, roomCode: 'SC1-test-room' });
    mocks.sendMessage.mockResolvedValue(undefined);
    mocks.sendImage.mockResolvedValue(undefined);
    mocks.cancelImage.mockResolvedValue(undefined);
    mocks.getAttachment.mockResolvedValue(new ArrayBuffer(0));
    mocks.sendOver.mockResolvedValue(undefined);
    mocks.recallMessage.mockResolvedValue(undefined);
    mocks.disconnect.mockResolvedValue(undefined);
  });

  // 首次启动会先弹出显示名设置引导（issue #7），此辅助完成设置流程
  const completeNameSetup = (name: string) => {
    fireEvent.change(screen.getByPlaceholderText('输入显示名'), { target: { value: name } });
    fireEvent.click(screen.getByRole('button', { name: '保存并继续' }));
  };

  it('首次启动要求设置显示名并保存到 localStorage', () => {
    render(<App />);
    expect(screen.getByRole('button', { name: '保存并继续' })).toBeInTheDocument();

    completeNameSetup('阿汤');

    expect(window.localStorage.getItem(DISPLAY_NAME_STORAGE_KEY)).toBe('阿汤');
    expect(screen.getByLabelText('我的显示名')).toHaveValue('阿汤');
    expect(screen.queryByPlaceholderText('输入显示名')).not.toBeInTheDocument();
  });

  it('已保存过名称时启动直接使用，不再弹设置引导', () => {
    window.localStorage.setItem(DISPLAY_NAME_STORAGE_KEY, '老用户');
    render(<App />);

    expect(screen.queryByRole('button', { name: '保存并继续' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('我的显示名')).toHaveValue('老用户');
  });

/** 会话状态事件；established 带密钥信息，其余状态为占位值 */
const stateEvent = (seq: number, state: 'listening' | 'handshaking' | 'established') => ({
  sessionId: 1,
  seq,
  kind: 'state' as const,
  payload: {
    state,
    status:
      state === 'listening'
        ? '房间已创建，等待对方加入…'
        : state === 'handshaking'
          ? '正在协商端到端加密密钥…'
          : '安全会话已建立',
    epoch: 0,
    fingerprint: state === 'established' ? 'abc' : '',
    nextRotationUnixMs: state === 'established' ? Date.now() + 600_000 : null,
  },
});

  it('创建后进入房间并展示可复制的房间码', async () => {
    render(<App />);
    await waitFor(() => expect(mocks.onSessionEvent).toHaveBeenCalled());
    completeNameSetup('小明');
    fireEvent.click(screen.getByRole('button', { name: '创建房间' }));

    await waitFor(() =>
      expect(mocks.createRoom).toHaveBeenCalledWith({ displayName: '小明' }),
    );
    expect(screen.getByText('等待对方加入…')).toBeInTheDocument();
    act(() => {
      mocks.eventHandler?.(stateEvent(1, 'listening'));
    });
    expect(screen.getByRole('button', { name: '复制房间码' })).toBeEnabled();
  });

  it('建立连接后通过原生表单发送消息', async () => {
    render(<App />);
    await waitFor(() => expect(mocks.eventHandler).toBeDefined());
    completeNameSetup('小明');
    fireEvent.click(screen.getByRole('button', { name: '创建房间' }));
    await screen.findByLabelText('消息内容');
    act(() => {
      mocks.eventHandler?.(stateEvent(1, 'listening'));
    });
    // 等待对方加入时房间码仍需分享
    expect(screen.getByRole('button', { name: '复制房间码' })).toBeInTheDocument();

    act(() => {
      mocks.eventHandler?.(stateEvent(2, 'handshaking'));
    });
    // 对端已开始连接，房间码不再需要分享（issue #17）
    expect(screen.queryByRole('button', { name: '复制房间码' })).not.toBeInTheDocument();

    act(() => {
      mocks.eventHandler?.(stateEvent(3, 'established'));
    });
    // 双方已连通，房间码不再需要分享（issue #17）
    expect(screen.queryByRole('button', { name: '复制房间码' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '取消等待' })).not.toBeInTheDocument();

    const input = screen.getByLabelText('消息内容');
    fireEvent.change(input, { target: { value: '加密消息' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() =>
      expect(mocks.sendMessage).toHaveBeenCalledWith(
        1,
        expect.any(String),
        '加密消息',
        undefined,
      ),
    );
    expect(input).toHaveValue('');
    expect(screen.getByLabelText('加密消息')).toBeInTheDocument();
  });

  // 进入已建立的会话，返回消息输入框
  const enterEstablishedChat = async () => {
    render(<App />);
    await waitFor(() => expect(mocks.eventHandler).toBeDefined());
    completeNameSetup('小明');
    fireEvent.click(screen.getByRole('button', { name: '创建房间' }));
    await screen.findByLabelText('消息内容');
    act(() => {
      mocks.eventHandler?.({
        sessionId: 1,
        seq: 1,
        kind: 'state',
        payload: {
          state: 'established',
          status: '安全会话已建立',
          epoch: 0,
          fingerprint: 'abc',
          nextRotationUnixMs: Date.now() + 600_000,
        },
      });
    });
    return screen.getByLabelText('消息内容');
  };

  it('OVER 确认期间和拒绝后都能继续聊天，并保留未发送草稿', async () => {
    const input = await enterEstablishedChat();

    act(() => {
      mocks.eventHandler?.({
        sessionId: 1,
        seq: 2,
        kind: 'over',
        payload: { kind: 'request' },
      });
    });
    expect(screen.getByRole('region', { name: 'OVER 通话确认' })).toBeInTheDocument();

    fireEvent.change(input, { target: { value: 'OVER 期间继续聊' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() =>
      expect(mocks.sendMessage).toHaveBeenCalledWith(
        1,
        expect.any(String),
        'OVER 期间继续聊',
        undefined,
      ),
    );
    expect(screen.getByRole('region', { name: 'OVER 通话确认' })).toBeInTheDocument();

    fireEvent.change(input, { target: { value: '拒绝后的草稿' } });
    fireEvent.click(screen.getByRole('button', { name: '不 OVER，继续聊' }));

    await waitFor(() => expect(mocks.sendOver).toHaveBeenCalledWith(1, 'reject'));
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: 'OVER 通话确认' })).not.toBeInTheDocument(),
    );
    expect(mocks.disconnect).not.toHaveBeenCalled();
    expect(input).toHaveValue('拒绝后的草稿');
    expect(input).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() =>
      expect(mocks.sendMessage).toHaveBeenCalledWith(
        1,
        expect.any(String),
        '拒绝后的草稿',
        undefined,
      ),
    );
  });

  it('己方撤回 OVER 后恢复聊天操作，不断开会话', async () => {
    const input = await enterEstablishedChat();

    fireEvent.click(screen.getByRole('button', { name: 'OVER' }));
    await waitFor(() => expect(mocks.sendOver).toHaveBeenCalledWith(1, 'request'));
    expect(screen.getByRole('button', { name: '撤回' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '撤回' }));

    await waitFor(() => expect(mocks.sendOver).toHaveBeenCalledWith(1, 'cancel'));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: '撤回' })).not.toBeInTheDocument(),
    );
    expect(screen.getByRole('button', { name: 'OVER' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'OVER 通话确认' })).not.toBeInTheDocument();
    expect(mocks.disconnect).not.toHaveBeenCalled();
    expect(input).toBeEnabled();
  });

  it('对端支持焦点状态时，本端窗口焦点变化同步给对端，状态灯随之切换', async () => {
    await enterEstablishedChat();
    // 对端尚未声明能力：不发帧
    fireEvent.blur(window);
    fireEvent.focus(window);
    expect(mocks.sendPresence).not.toHaveBeenCalled();

    const light = document.querySelector<HTMLElement>('[aria-hidden].relative.inline-flex span');
    // 状态未知：亮绿静止
    expect(light).toHaveClass('bg-emerald-500');
    expect(light).not.toHaveClass('dark:bg-emerald-600');

    act(() => {
      mocks.eventHandler?.({
        sessionId: 1,
        seq: 2,
        kind: 'peer-name',
        payload: { name: '对方', supportsRecall: true, supportsPresence: true },
      });
    });
    // 得知对端支持后立即同步一次当前焦点
    await waitFor(() => expect(mocks.sendPresence).toHaveBeenCalledWith(1, true));

    fireEvent.blur(window);
    await waitFor(() => expect(mocks.sendPresence).toHaveBeenCalledWith(1, false));
    fireEvent.focus(window);
    await waitFor(() => expect(mocks.sendPresence).toHaveBeenLastCalledWith(1, true));

    // 对端失焦：暗绿静止、没有涟漪；对端聚焦：亮绿并有涟漪
    act(() => {
      mocks.eventHandler?.({ sessionId: 1, seq: 3, kind: 'presence', payload: { focused: false } });
    });
    expect(light).toHaveClass('bg-emerald-800');
    expect(light).not.toHaveClass('bg-emerald-500');
    expect(document.querySelector('.border-emerald-400')).not.toBeInTheDocument();

    act(() => {
      mocks.eventHandler?.({ sessionId: 1, seq: 4, kind: 'presence', payload: { focused: true } });
    });
    expect(light).toHaveClass('bg-emerald-500');
    expect(document.querySelectorAll('.border-emerald-400')).toHaveLength(1);
    // 连接前琥珀色灯的呼吸动画不能残留 opacity，否则两侧灯亮度随机不一致
    await waitFor(() => expect(light!.style.opacity).toBe('1'));
  });

  it('回车发送，Shift/Alt+Enter 只换行不发送且保留多行内容', async () => {
    const input = await enterEstablishedChat();
    mocks.sendMessage.mockClear();

    fireEvent.change(input, { target: { value: '第一行' } });
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    fireEvent.keyDown(input, { key: 'Enter', altKey: true });
    expect(mocks.sendMessage).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: '第一行\n第二行' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() =>
      expect(mocks.sendMessage).toHaveBeenCalledWith(
        1,
        expect.any(String),
        '第一行\n第二行',
        undefined,
      ),
    );
  });

  it('输入框随内容增高并最多三行', async () => {
    const input = await enterEstablishedChat();
    const textarea = input as HTMLTextAreaElement;

    Object.defineProperty(textarea, 'scrollHeight', { configurable: true, value: 32 });
    fireEvent.change(textarea, { target: { value: '一行' } });
    // 32px 内容（含上下内边距），输入框无边框
    expect(textarea.style.height).toBe('32px');
    expect(textarea.style.overflowY).toBe('hidden');

    Object.defineProperty(textarea, 'scrollHeight', { configurable: true, value: 200 });
    fireEvent.change(textarea, { target: { value: '多行\n多行\n多行\n多行' } });
    // 三行上限：行高 20px × 3 + 上下内边距 12px
    expect(textarea.style.height).toBe('72px');
    expect(textarea.style.overflowY).toBe('auto');
  });

  // 进入已建立的会话并收到一条来自对方的消息，返回该消息的 uid
  const enterChatWithPeerMessage = async (content: string) => {
    render(<App />);
    await waitFor(() => expect(mocks.eventHandler).toBeDefined());
    completeNameSetup('小明');
    fireEvent.click(screen.getByRole('button', { name: '创建房间' }));
    await screen.findByLabelText('消息内容');
    act(() => {
      mocks.eventHandler?.({
        sessionId: 1,
        seq: 1,
        kind: 'state',
        payload: {
          state: 'established',
          status: '安全会话已建立',
          epoch: 0,
          fingerprint: 'abc',
          nextRotationUnixMs: Date.now() + 600_000,
        },
      });
      mocks.eventHandler?.({
        sessionId: 1,
        seq: 2,
        kind: 'message',
        payload: { uid: 'uid-peer', sender: '对方', content, sentAtUnixMs: 1 },
      });
    });
    return 'uid-peer';
  };

  it('点击回复后显示回复条，发送时带上被回复消息的 uid 并在气泡中显示引用', async () => {
    mocks.sendMessage.mockResolvedValue(true);
    await enterChatWithPeerMessage('原消息');
    expect(screen.queryByRole('group', { name: '正在回复' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '回复这条消息' }));
    const bar = screen.getByRole('group', { name: '正在回复' });
    expect(bar).toHaveTextContent('正在回复 对方');
    expect(bar).toHaveTextContent('原消息');
    expect(screen.getByLabelText('消息内容')).toHaveFocus();

    fireEvent.change(screen.getByLabelText('消息内容'), { target: { value: '回复内容' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() =>
      expect(mocks.sendMessage).toHaveBeenCalledWith(
        1,
        expect.any(String),
        '回复内容',
        'uid-peer',
      ),
    );
    await waitFor(() =>
      expect(screen.queryByRole('group', { name: '正在回复' })).not.toBeInTheDocument(),
    );
    // 引用块与原消息各显示一次原文（消息正文为密文态，通过密文组件的 aria-label 查询）
    expect(screen.getByRole('button', { name: /原消息/ })).toBeInTheDocument();
    expect(screen.getByLabelText('原消息')).toBeInTheDocument();
  });

  it('对端撤回能力未知时先确认，确认后强制撤回且本次会话不再询问', async () => {
    const input = await enterEstablishedChat();
    fireEvent.change(input, { target: { value: '待确认撤回' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    expect(screen.getByLabelText('待确认撤回')).toBeInTheDocument();

    act(() => {
      mocks.eventHandler?.({
        sessionId: 1,
        seq: 2,
        kind: 'peer-name',
        payload: { name: '旧版', supportsRecall: false, recallUnknown: true },
      });
    });
    fireEvent.click(screen.getByRole('button', { name: '撤回这条消息' }));
    expect(mocks.recallMessage).not.toHaveBeenCalled();
    expect(screen.getByLabelText('撤回确认')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '仍然撤回' }));
    await waitFor(() =>
      expect(mocks.recallMessage).toHaveBeenCalledWith(1, expect.any(String), true),
    );
    await waitFor(() =>
      expect(screen.queryByLabelText('撤回确认')).not.toBeInTheDocument(),
    );
    expect(screen.getByText('你撤回了一条消息')).toBeInTheDocument();
  });

  it('撤回自己发送的消息后原位显示系统提示，对方撤回事件同样生效', async () => {
    const input = await enterEstablishedChat();
    fireEvent.change(input, { target: { value: '要撤回的消息' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() =>
      expect(mocks.sendMessage).toHaveBeenCalledWith(1, expect.any(String), '要撤回的消息', undefined),
    );
    expect(screen.getByLabelText('要撤回的消息')).toBeInTheDocument();

    // 尚未收到对端的能力声明（如旧版）时撤回入口置灰，不会发出撤回请求
    expect(screen.getByRole('button', { name: '撤回这条消息' })).toBeDisabled();
    act(() => {
      mocks.eventHandler?.({
        sessionId: 1,
        seq: 2,
        kind: 'peer-name',
        payload: { name: '对方', supportsRecall: true },
      });
    });
    expect(screen.getByRole('button', { name: '撤回这条消息' })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: '撤回这条消息' }));
    await waitFor(() =>
      expect(mocks.recallMessage).toHaveBeenCalledWith(1, expect.any(String), false),
    );
    await waitFor(() => expect(screen.getByText('你撤回了一条消息')).toBeInTheDocument());
    expect(screen.queryByLabelText('要撤回的消息')).not.toBeInTheDocument();

    act(() => {
      mocks.eventHandler?.({
        sessionId: 1,
        seq: 3,
        kind: 'message',
        payload: { uid: 'uid-peer', sender: '对方', content: '对方要撤回', sentAtUnixMs: 1 },
      });
      mocks.eventHandler?.({
        sessionId: 1,
        seq: 4,
        kind: 'recall',
        payload: { uid: 'uid-peer' },
      });
    });
    expect(screen.getByText('对方撤回了一条消息')).toBeInTheDocument();
    expect(screen.queryByLabelText('对方要撤回')).not.toBeInTheDocument();
  });

  it('在输入框按 Esc 或点击取消回复会清除回复条', async () => {
    await enterChatWithPeerMessage('原消息');
    fireEvent.click(screen.getByRole('button', { name: '回复这条消息' }));

    fireEvent.keyDown(screen.getByLabelText('消息内容'), { key: 'Escape' });
    expect(screen.queryByRole('group', { name: '正在回复' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '回复这条消息' }));
    fireEvent.click(screen.getByRole('button', { name: '取消回复' }));
    expect(screen.queryByRole('group', { name: '正在回复' })).not.toBeInTheDocument();
  });

  it('对方发来的回复消息按引用块展示', async () => {
    render(<App />);
    await waitFor(() => expect(mocks.eventHandler).toBeDefined());
    completeNameSetup('小明');
    fireEvent.click(screen.getByRole('button', { name: '创建房间' }));
    await screen.findByLabelText('消息内容');
    act(() => {
      mocks.eventHandler?.({
        sessionId: 1,
        seq: 1,
        kind: 'message',
        payload: { uid: 'uid-a', sender: '对方', content: '提问', sentAtUnixMs: 1 },
      });
      mocks.eventHandler?.({
        sessionId: 1,
        seq: 2,
        kind: 'message',
        payload: {
          uid: 'uid-b',
          sender: '对方',
          content: '回答',
          sentAtUnixMs: 2,
          replyTo: 'uid-a',
        },
      });
    });

    const quote = screen.getByRole('button', { name: /提问/ });
    expect(quote).toHaveTextContent('对方');
    expect(quote).toHaveTextContent('提问');
    expect(screen.getByLabelText('回答')).toBeInTheDocument();
  });

  // 升级重启后自动回到升级前的房间（issue #47）
  describe('升级后恢复会话', () => {
    const restorePlan = (role: 'host' | 'join') => ({
      role,
      roomCode: 'SC1-restore-room',
      displayName: '小明',
      savedAtUnixMs: 1,
    });

    it('没有恢复上下文时不会自动创建或加入房间', async () => {
      window.localStorage.setItem(DISPLAY_NAME_STORAGE_KEY, '小明');
      render(<App />);
      await waitFor(() => expect(mocks.takeSessionRestore).toHaveBeenCalledTimes(1));
      expect(mocks.createRoom).not.toHaveBeenCalled();
      expect(mocks.joinRoom).not.toHaveBeenCalled();
    });

    it('创建方按原房间码在同一端口重新监听', async () => {
      window.localStorage.setItem(DISPLAY_NAME_STORAGE_KEY, '小明');
      mocks.takeSessionRestore.mockResolvedValue(restorePlan('host'));
      render(<App />);

      await waitFor(() =>
        expect(mocks.createRoom).toHaveBeenCalledWith({
          displayName: '小明',
          restoreRoomCode: 'SC1-restore-room',
        }),
      );
      expect(mocks.joinRoom).not.toHaveBeenCalled();
      expect(screen.getByText('等待对方加入…')).toBeInTheDocument();
    });

    it('加入方用原房间码重新加入，面板回填房间码以便失败后重试', async () => {
      window.localStorage.setItem(DISPLAY_NAME_STORAGE_KEY, '小明');
      mocks.takeSessionRestore.mockResolvedValue(restorePlan('join'));
      mocks.joinRoom.mockResolvedValue({ sessionId: 1 });
      render(<App />);

      await waitFor(() =>
        expect(mocks.joinRoom).toHaveBeenCalledWith({
          roomCode: 'SC1-restore-room',
          displayName: '小明',
        }),
      );
      expect(mocks.createRoom).not.toHaveBeenCalled();
      // 连接开始后面板暂时进入等待状态，对方不可达时回到面板，房间码应已回填
      act(() => {
        mocks.eventHandler?.({
          sessionId: 1,
          seq: 1,
          kind: 'disconnected',
          payload: { reason: '连接被拒绝' },
        });
      });
      expect(await screen.findByLabelText('对方房间码')).toHaveValue('SC1-restore-room');
    });

    it('创建方恢复失败时在连接面板说明原因', async () => {
      window.localStorage.setItem(DISPLAY_NAME_STORAGE_KEY, '小明');
      mocks.takeSessionRestore.mockResolvedValue(restorePlan('host'));
      mocks.createRoom.mockRejectedValue('端口被占用');
      render(<App />);

      expect(await screen.findByRole('status')).toHaveTextContent('恢复会话失败：端口被占用');
    });

    it('加入方恢复时对方房间已关闭，提示无法恢复而不是普通断开', async () => {
      window.localStorage.setItem(DISPLAY_NAME_STORAGE_KEY, '小明');
      mocks.takeSessionRestore.mockResolvedValue(restorePlan('join'));
      mocks.joinRoom.mockResolvedValue({ sessionId: 1 });
      render(<App />);
      await waitFor(() => expect(mocks.joinRoom).toHaveBeenCalled());

      act(() => {
        mocks.eventHandler?.({
          sessionId: 1,
          seq: 1,
          kind: 'disconnected',
          payload: { reason: '连接被拒绝' },
        });
      });

      expect(await screen.findByRole('status')).toHaveTextContent(
        '无法恢复升级前的会话：对方房间已关闭',
      );
    });
  });
});
