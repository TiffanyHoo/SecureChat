import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MessageList } from './MessageList';
import type { ChatMessage } from '../store';

const baseMessage: ChatMessage = {
  id: 'm1',
  kind: 'theirs',
  sender: '对方',
  content: '收到请回答',
  sentAtUnixMs: 0,
  uid: 'uid-1',
};

const renderList = (messages: ChatMessage[], onRespondOver: (accept: boolean) => void = () => {}) =>
  render(
    <MessageList messages={messages} onRespondOver={onRespondOver} onToggleReaction={() => {}} />,
  );

const overCard = (id = 'over-1'): ChatMessage => ({
  id,
  kind: 'over-card',
  content: '对方按下了 OVER，要结束这次通话吗？',
});

const messageAt = (
  id: string,
  sentAtUnixMs: number | undefined,
  overrides: Partial<ChatMessage> = {},
): ChatMessage => ({
  ...baseMessage,
  id,
  uid: `uid-${id}`,
  sentAtUnixMs,
  ...overrides,
});

const peerGroupHeaders = () => screen.queryAllByText(/^对方 ·/);

describe('MessageList 链接卡片', () => {
  it('卡片由气泡原位生长而成：气泡外框保留，正文收起，不再有内边距', () => {
    const { container } = render(
      <MessageList
        messages={[
          messageAt('link-1', 0, {
            content: 'https://example.com/post/1',
            preview: { url: 'https://example.com/post/1', title: '文章标题' },
          }),
        ]}
        onRespondOver={() => {}}
        onToggleReaction={() => {}}
      />,
    );
    expect(screen.getByText('文章标题')).toBeInTheDocument();
    expect(container.querySelector('[data-message-content]')).not.toBeInTheDocument();
    const bubble = container.querySelector('[data-bubble-id="link-1"]');
    expect(bubble?.className).not.toMatch(/\bpx-3\b|\bpy-2\b/);
    expect(bubble?.className).toMatch(/bg-surface/);
  });

  it('点击卡片通过 onOpenLink 打开链接；本端消息的状态图标显示在卡片下方', () => {
    const onOpenLink = vi.fn();
    render(
      <MessageList
        messages={[
          messageAt('link-2', 0, {
            kind: 'mine',
            content: 'https://example.com/post/2',
            status: 'delivered',
            preview: { url: 'https://example.com/post/2', title: '第二篇' },
          }),
        ]}
        onRespondOver={() => {}}
        onToggleReaction={() => {}}
        onOpenLink={onOpenLink}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /第二篇/ }));
    expect(onOpenLink).toHaveBeenCalledWith('https://example.com/post/2');
    expect(screen.getByLabelText('已送达')).toBeInTheDocument();
  });
});

describe('MessageList 印章动画', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('远端新增 copythat 回应时，消息归属方也显示印章（双方可见）', () => {
    const { rerender } = renderList([baseMessage]);
    expect(screen.queryByRole('img', { name: 'Copy that' })).not.toBeInTheDocument();

    rerender(
      <MessageList
        messages={[{ ...baseMessage, reactions: [{ reaction: 'copythat', self: false }] }]}
        onRespondOver={() => {}}
        onToggleReaction={() => {}}
      />,
    );
    expect(screen.getByRole('img', { name: 'Copy that' })).toBeInTheDocument();
  });

  it('自己的消息被回应 copythat 时同样显示印章', () => {
    const mine: ChatMessage = { ...baseMessage, kind: 'mine' };
    const { rerender } = renderList([mine]);
    rerender(
      <MessageList
        messages={[{ ...mine, reactions: [{ reaction: 'copythat', self: false }] }]}
        onRespondOver={() => {}}
        onToggleReaction={() => {}}
      />,
    );
    expect(screen.getByRole('img', { name: 'Copy that' })).toBeInTheDocument();
  });

  it('印章在一段时间后自动消失；取消回应不会再次触发', () => {
    const reacted = { ...baseMessage, reactions: [{ reaction: 'copythat', self: false }] };
    const { rerender } = renderList([reacted]);
    expect(screen.getByRole('img', { name: 'Copy that' })).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1500);
    });
    rerender(
      <MessageList messages={[baseMessage]} onRespondOver={() => {}} onToggleReaction={() => {}} />,
    );
    expect(screen.queryByRole('img', { name: 'Copy that' })).not.toBeInTheDocument();
  });

  it('like/heart 回应不触发印章', () => {
    const { rerender } = renderList([baseMessage]);
    rerender(
      <MessageList
        messages={[{ ...baseMessage, reactions: [{ reaction: 'like', self: false }] }]}
        onRespondOver={() => {}}
        onToggleReaction={() => {}}
      />,
    );
    expect(screen.queryByRole('img', { name: 'Copy that' })).not.toBeInTheDocument();
  });
});

describe('MessageList 消息撤回', () => {
  it('仅本人消息显示撤回入口并回调 uid', () => {
    const onRecall = vi.fn();
    const mine: ChatMessage = { ...baseMessage, id: 'mine-1', kind: 'mine', uid: 'uid-mine' };
    render(
      <MessageList
        messages={[baseMessage, mine]}
        onRespondOver={() => {}}
        onToggleReaction={() => {}}
        onRecall={onRecall}
      />,
    );

    const buttons = screen.getAllByRole('button', { name: '撤回这条消息' });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]);
    expect(onRecall).toHaveBeenCalledWith('uid-mine');
  });

  it('文件消息同样显示撤回入口', () => {
    const file: ChatMessage = {
      ...baseMessage,
      id: 'mine-file',
      kind: 'mine',
      uid: 'uid-file',
      attachment: {
        id: 'uid-file',
        mime: 'application/pdf',
        name: '报告.pdf',
        size: 10,
        status: 'ready',
        progress: 1,
      },
    };
    render(
      <MessageList
        messages={[file]}
        onRespondOver={() => {}}
        onToggleReaction={() => {}}
        onRecall={() => {}}
      />,
    );
    expect(screen.getByRole('button', { name: '撤回这条消息' })).toBeInTheDocument();
  });

  it('图片传输中的本人消息不显示撤回入口', () => {
    const mine: ChatMessage = {
      ...baseMessage,
      id: 'mine-img',
      kind: 'mine',
      uid: 'uid-img',
      attachment: {
        id: 'uid-img',
        mime: 'image/png',
        size: 10,
        status: 'sending',
        progress: 0.5,
        url: 'blob:test',
      },
    };
    render(
      <MessageList
        messages={[mine]}
        onRespondOver={() => {}}
        onToggleReaction={() => {}}
        onRecall={() => {}}
      />,
    );
    expect(screen.queryByRole('button', { name: '撤回这条消息' })).not.toBeInTheDocument();
  });

  it('对方版本不支持时撤回入口置灰且不可点击', () => {
    const onRecall = vi.fn();
    const mine: ChatMessage = { ...baseMessage, id: 'mine-1', kind: 'mine', uid: 'uid-mine' };
    render(
      <MessageList
        messages={[mine]}
        onRespondOver={() => {}}
        onToggleReaction={() => {}}
        onRecall={onRecall}
        canRecall={false}
      />,
    );

    const button = screen.getByRole('button', { name: '撤回这条消息' });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title', '对方版本过低，不支持撤回');
    fireEvent.click(button);
    expect(onRecall).not.toHaveBeenCalled();
  });

  it('对端能力未知时显示撤回确认条，可确认或取消', () => {
    const onRecallConfirm = vi.fn();
    const onRecallCancel = vi.fn();
    const mine: ChatMessage = { ...baseMessage, id: 'mine-1', kind: 'mine', uid: 'uid-mine' };
    render(
      <MessageList
        messages={[mine]}
        onRespondOver={() => {}}
        onToggleReaction={() => {}}
        onRecall={() => {}}
        canRecall
        recallConfirmUid="uid-mine"
        onRecallConfirm={onRecallConfirm}
        onRecallCancel={onRecallCancel}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '仍然撤回' }));
    expect(onRecallConfirm).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(onRecallCancel).toHaveBeenCalledTimes(1);
  });
});

describe('MessageList 消息分组', () => {
  it('同一发送者的相邻消息在五分钟内合并，恰好五分钟仍属于同组', () => {
    renderList([
      messageAt('m1', 0),
      messageAt('m2', 60_000),
      messageAt('m3', 360_000),
    ]);

    expect(peerGroupHeaders()).toHaveLength(1);
    expect(screen.getAllByRole('listitem')).toHaveLength(3);
    expect(document.querySelectorAll('time')).toHaveLength(3);
  });

  it('超过五分钟时开始新分组', () => {
    renderList([messageAt('m1', 0), messageAt('m2', 300_001)]);

    expect(peerGroupHeaders()).toHaveLength(2);
  });

  it('发送方向或发送者变化时开始新分组', () => {
    renderList([
      messageAt('m1', 0),
      messageAt('m2', 1_000, { kind: 'mine', sender: '我' }),
      messageAt('m3', 2_000, { sender: '另一位' }),
    ]);

    expect(peerGroupHeaders()).toHaveLength(1);
    expect(screen.getByText(/^我 ·/)).toBeInTheDocument();
    expect(screen.getByText(/^另一位 ·/)).toBeInTheDocument();
  });

  it.each(['system', 'over-card'] as const)('%s 消息会打断分组', (kind) => {
    renderList([
      messageAt('m1', 0),
      messageAt('divider', 60_000, { kind, sender: undefined, uid: undefined }),
      messageAt('m2', 120_000),
    ]);

    expect(peerGroupHeaders()).toHaveLength(2);
  });

  it('缺少时间或时间倒序时不合并消息', () => {
    const { rerender } = renderList([messageAt('m1', 0), messageAt('m2', undefined)]);
    expect(peerGroupHeaders()).toHaveLength(2);

    rerender(
      <MessageList
        messages={[messageAt('m1', 60_000), messageAt('m2', 59_999)]}
        onRespondOver={() => {}}
        onToggleReaction={() => {}}
      />,
    );
    expect(peerGroupHeaders()).toHaveLength(2);
  });

  it('回应变化不打断分组，已有回应才渲染回应区域', () => {
    const first = messageAt('m1', 0);
    const second = messageAt('m2', 60_000);
    const { rerender } = renderList([first, second]);

    expect(screen.queryByLabelText('消息回应')).not.toBeInTheDocument();
    expect(screen.queryByRole('group', { name: '添加回应' })).not.toBeInTheDocument();

    rerender(
      <MessageList
        messages={[
          first,
          { ...second, reactions: [{ reaction: 'like', self: false }] },
        ]}
        onRespondOver={() => {}}
        onToggleReaction={() => {}}
      />,
    );

    expect(peerGroupHeaders()).toHaveLength(1);
    expect(screen.getByLabelText('消息回应')).not.toHaveClass('absolute');
  });
});

describe('MessageList 图片消息', () => {
  const imageMessage: ChatMessage = {
    ...baseMessage,
    id: 'img-m1',
    uid: 'img-uid',
    content: '',
    sentAtUnixMs: 1,
    attachment: {
      id: 'img-uid',
      mime: 'image/png',
      size: 2048,
      status: 'ready',
      progress: 1,
      url: 'blob:image',
    },
  };

  it('点击已就绪的图片时交由外部打开独立预览窗口', () => {
    const onOpenImage = vi.fn();
    render(
      <MessageList
        messages={[imageMessage]}
        onRespondOver={() => {}}
        onToggleReaction={() => {}}
        onOpenImage={onOpenImage}
      />,
    );
    expect(screen.getByRole('img', { name: '来自 对方 的图片' })).toHaveAttribute(
      'src',
      'blob:image',
    );

    fireEvent.click(screen.getByRole('button', { name: '查看图片' }));

    expect(onOpenImage).toHaveBeenCalledWith('blob:image', imageMessage.uid);
    expect(screen.queryByRole('dialog', { name: '图片预览' })).not.toBeInTheDocument();
  });

  it('发送中的图片显示取消按钮并回调 uid', () => {
    const onCancelImage = vi.fn();
    render(
      <MessageList
        messages={[
          {
            ...imageMessage,
            kind: 'mine',
            attachment: { ...imageMessage.attachment!, status: 'sending', progress: 0.3 },
          },
        ]}
        onRespondOver={() => {}}
        onToggleReaction={() => {}}
        onCancelImage={onCancelImage}
      />,
    );

    expect(screen.getByText(/发送中/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(onCancelImage).toHaveBeenCalledWith('img-uid');
  });

  it('图片消息的回应面板不提供 COPY THAT', () => {
    renderList([imageMessage]);
    fireEvent.contextMenu(screen.getByRole('group', { name: '消息：图片' }));

    expect(screen.getByRole('button', { name: '回应：赞' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '回应：Copy that' })).not.toBeInTheDocument();
  });
});

describe('MessageList 右键回应面板', () => {
  it('默认不显示，右键对方消息后打开并显示完整回应选项', () => {
    renderList([baseMessage]);
    const bubble = screen.getByRole('group', { name: `消息：${baseMessage.content}` });

    expect(screen.queryByRole('group', { name: '添加回应' })).not.toBeInTheDocument();
    fireEvent.contextMenu(bubble);

    expect(screen.getByRole('group', { name: '添加回应' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '回应：Copy that' })).toHaveTextContent('📻');
    expect(bubble).toHaveAttribute('aria-expanded', 'true');
  });

  it('面板使用消息气泡的坐标定位在其正上方', async () => {
    renderList([baseMessage]);
    const bubble = screen.getByRole('group', { name: `消息：${baseMessage.content}` });
    vi.spyOn(bubble, 'getBoundingClientRect').mockReturnValue({
      x: 120,
      y: 200,
      width: 160,
      height: 40,
      top: 200,
      right: 280,
      bottom: 240,
      left: 120,
      toJSON: () => ({}),
    });

    fireEvent.contextMenu(bubble);
    const panel = screen.getByRole('group', { name: '添加回应' });

    await waitFor(() => {
      expect(panel).toHaveStyle({ left: '120px', top: '192px' });
    });
  });

  it('自己的消息不打开回应面板', () => {
    renderList([{ ...baseMessage, kind: 'mine' }]);

    fireEvent.contextMenu(screen.getByLabelText(baseMessage.content));

    expect(screen.queryByRole('group', { name: '添加回应' })).not.toBeInTheDocument();
  });

  it('Shift+F10 也可以打开回应面板', () => {
    renderList([baseMessage]);
    const bubble = screen.getByRole('group', { name: `消息：${baseMessage.content}` });

    fireEvent.keyDown(bubble, { key: 'F10', shiftKey: true });

    expect(screen.getByRole('group', { name: '添加回应' })).toBeInTheDocument();
  });

  it('完成回应后执行回调并进入关闭动画', async () => {
    const onToggleReaction = vi.fn();
    render(
      <MessageList
        messages={[baseMessage]}
        onRespondOver={() => {}}
        onToggleReaction={onToggleReaction}
      />,
    );
    const bubble = screen.getByRole('group', { name: `消息：${baseMessage.content}` });
    fireEvent.contextMenu(bubble);

    fireEvent.click(screen.getByRole('button', { name: '回应：赞' }));

    expect(onToggleReaction).toHaveBeenCalledWith('uid-1', 'like');
    await waitFor(() => expect(bubble).toHaveAttribute('aria-expanded', 'false'));
    expect(screen.getByRole('group', { name: '添加回应' })).toHaveStyle({ opacity: 0 });
  });

  it('点击外部后关闭面板', async () => {
    renderList([baseMessage]);
    const bubble = screen.getByRole('group', { name: `消息：${baseMessage.content}` });

    fireEvent.contextMenu(bubble);
    fireEvent.pointerDown(document.body);

    await waitFor(() => expect(bubble).toHaveAttribute('aria-expanded', 'false'));
  });

  it('按 Esc 后关闭面板并将焦点还给消息', async () => {
    renderList([baseMessage]);
    const bubble = screen.getByRole('group', { name: `消息：${baseMessage.content}` });

    fireEvent.contextMenu(bubble);
    fireEvent.keyDown(document, { key: 'Escape' });

    await waitFor(() => expect(bubble).toHaveAttribute('aria-expanded', 'false'));
    expect(bubble).toHaveFocus();
  });

  it('右键另一条消息时直接切换锚点，只保留一个面板', () => {
    const first = messageAt('m1', 0, { content: '第一条' });
    const second = messageAt('m2', 60_000, { content: '第二条' });
    renderList([first, second]);
    const firstBubble = screen.getByRole('group', { name: '消息：第一条' });
    const secondBubble = screen.getByRole('group', { name: '消息：第二条' });

    fireEvent.contextMenu(firstBubble);
    expect(firstBubble).toHaveAttribute('aria-expanded', 'true');

    fireEvent.pointerDown(secondBubble);
    fireEvent.contextMenu(secondBubble);
    expect(screen.getAllByRole('group', { name: '添加回应' })).toHaveLength(1);
    expect(firstBubble).toHaveAttribute('aria-expanded', 'false');
    expect(secondBubble).toHaveAttribute('aria-expanded', 'true');
  });
});

describe('MessageList 引用回复', () => {
  const original = messageAt('m1', 0, { content: '需要被回复的原消息' });
  const reply = (overrides: Partial<ChatMessage> = {}): ChatMessage => ({
    ...messageAt('m2', 60_000, { content: '这是回复' }),
    replyTo: original.uid,
    ...overrides,
  });

  it('点击回复按钮回调被回复消息的 uid，自己的消息也可以回复', () => {
    const onReply = vi.fn();
    render(
      <MessageList
        messages={[original, messageAt('m2', 60_000, { kind: 'mine', sender: '我', uid: 'uid-mine' })]}
        onRespondOver={() => {}}
        onToggleReaction={() => {}}
        onReply={onReply}
      />,
    );

    fireEvent.click(screen.getAllByRole('button', { name: '回复这条消息' })[0]);
    fireEvent.click(screen.getAllByRole('button', { name: '回复这条消息' })[1]);

    expect(onReply.mock.calls).toEqual([['uid-m1'], ['uid-mine']]);
  });

  it('回复消息显示引用块，包含原作者与原文摘要', () => {
    renderList([original, reply()]);

    const quote = screen.getByRole('button', { name: /需要被回复的原消息/ });
    expect(quote).toHaveTextContent('对方');
    expect(quote).toHaveTextContent('需要被回复的原消息');
    expect(screen.getByLabelText('这是回复')).toBeInTheDocument();
  });

  it('引用图片时显示占位文本，引用本地不存在的消息时提示不可用', () => {
    const image = messageAt('img', 0, {
      content: '',
      attachment: {
        id: 'uid-img',
        mime: 'image/png',
        size: 2048,
        status: 'ready',
        progress: 1,
      },
    });
    const { rerender } = renderList([image, reply({ replyTo: 'uid-img' })]);
    expect(screen.getByRole('button', { name: /\[图片\]/ })).toBeInTheDocument();

    rerender(
      <MessageList
        messages={[reply({ replyTo: 'uid-missing' })]}
        onRespondOver={() => {}}
        onToggleReaction={() => {}}
      />,
    );
    expect(screen.getByText('引用内容不可用')).toBeInTheDocument();
    expect(screen.queryByTitle('跳转到被回复的消息')).not.toBeInTheDocument();
  });

  it('点击引用块滚动到原消息并高亮', () => {
    const scrollIntoView = vi.fn();
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoView,
    });
    try {
      renderList([original, reply()]);
      const bubble = screen.getByRole('group', { name: '消息：需要被回复的原消息' });

      fireEvent.click(screen.getByRole('button', { name: /需要被回复的原消息/ }));

      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center' });
      expect(bubble).toHaveClass('ring-2');
    } finally {
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });
});

describe('MessageList OVER 确认', () => {
  it('OVER 后追加多条消息，接受和拒绝操作仍在聊天滚动区之外', () => {
    const card = overCard();
    const { rerender } = renderList([baseMessage, card]);
    const list = screen.getByRole('list', { name: '聊天记录' });

    rerender(
      <MessageList
        messages={[
          baseMessage,
          card,
          messageAt('m2', 60_000, { content: '继续聊天一' }),
          messageAt('m3', 120_000, { kind: 'mine', sender: '我', content: '继续聊天二' }),
        ]}
        onRespondOver={() => {}}
        onToggleReaction={() => {}}
      />,
    );

    const confirmation = screen.getByRole('region', { name: 'OVER 通话确认' });
    expect(confirmation).toHaveAttribute('aria-live', 'polite');
    for (const name of ['OVER，拜拜', '不 OVER，继续聊']) {
      const button = screen.getByRole('button', { name });
      expect(list).not.toContainElement(button);
    }
  });

  it('接受和拒绝分别回调对应选择，确认条移除后不再显示操作', () => {
    const onRespondOver = vi.fn();
    const { rerender } = renderList([baseMessage, overCard()], onRespondOver);

    fireEvent.click(screen.getByRole('button', { name: 'OVER，拜拜' }));
    expect(onRespondOver).toHaveBeenLastCalledWith(true);

    fireEvent.click(screen.getByRole('button', { name: '不 OVER，继续聊' }));
    expect(onRespondOver).toHaveBeenLastCalledWith(false);
    expect(onRespondOver).toHaveBeenCalledTimes(2);

    rerender(
      <MessageList
        messages={[baseMessage, messageAt('m2', 60_000, { content: '继续聊天' })]}
        onRespondOver={onRespondOver}
        onToggleReaction={() => {}}
      />,
    );
    expect(screen.queryByRole('region', { name: 'OVER 通话确认' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'OVER，拜拜' })).not.toBeInTheDocument();
  });
});

describe('MessageList 新消息提示', () => {
  const scrolledUpList = () => {
    const list = screen.getByRole('list', { name: '聊天记录' });
    Object.defineProperties(list, {
      scrollHeight: { configurable: true, value: 600 },
      clientHeight: { configurable: true, value: 200 },
    });
    list.scrollTop = 0;
    fireEvent.scroll(list);
    return list;
  };

  it('翻阅历史时收到的对方消息累加计数，点击后回到最新并清除提示', async () => {
    const { rerender } = renderList([baseMessage]);
    const list = scrolledUpList();

    const second = messageAt('m2', 60_000, { content: '新消息一' });
    rerender(
      <MessageList
        messages={[baseMessage, second]}
        onRespondOver={() => {}}
        onToggleReaction={() => {}}
      />,
    );
    expect(screen.getByRole('button', { name: '跳转到最新消息，1 条新消息' })).toHaveTextContent(
      '1 条新消息',
    );

    const third = messageAt('m3', 120_000, { content: '新消息二' });
    rerender(
      <MessageList
        messages={[baseMessage, second, third]}
        onRespondOver={() => {}}
        onToggleReaction={() => {}}
      />,
    );
    const jump = screen.getByRole('button', { name: '跳转到最新消息，2 条新消息' });
    expect(jump).toHaveTextContent('2 条新消息');

    fireEvent.click(jump);

    expect(list.scrollTop).toBe(600);
    // jsdom 中退出动画不会真正移除节点，以不可见作为提示已消失的判定
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /条新消息/ })).not.toBeVisible(),
    );
  });

  it('贴底时收到新消息不显示提示，并继续跟随底部', () => {
    const { rerender } = renderList([baseMessage]);
    const list = screen.getByRole('list', { name: '聊天记录' });
    Object.defineProperty(list, 'scrollHeight', { configurable: true, value: 600 });

    rerender(
      <MessageList
        messages={[baseMessage, messageAt('m2', 60_000)]}
        onRespondOver={() => {}}
        onToggleReaction={() => {}}
      />,
    );

    expect(screen.queryByRole('button', { name: /条新消息/ })).not.toBeInTheDocument();
    expect(list.scrollTop).toBe(600);
  });

  it('翻阅历史时自己发送消息仍回到最新并清除提示', async () => {
    const { rerender } = renderList([baseMessage]);
    const list = scrolledUpList();

    const second = messageAt('m2', 60_000, { content: '新消息一' });
    rerender(
      <MessageList
        messages={[baseMessage, second]}
        onRespondOver={() => {}}
        onToggleReaction={() => {}}
      />,
    );
    expect(screen.getByRole('button', { name: /1 条新消息/ })).toBeInTheDocument();

    rerender(
      <MessageList
        messages={[
          baseMessage,
          second,
          messageAt('m3', 120_000, { kind: 'mine', sender: '我', content: '我的回复' }),
        ]}
        onRespondOver={() => {}}
        onToggleReaction={() => {}}
      />,
    );

    expect(list.scrollTop).toBe(600);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /条新消息/ })).not.toBeVisible(),
    );
  });

  it('会话清空后重置未读计数', async () => {
    const { rerender } = renderList([baseMessage]);
    scrolledUpList();

    rerender(
      <MessageList
        messages={[baseMessage, messageAt('m2', 60_000)]}
        onRespondOver={() => {}}
        onToggleReaction={() => {}}
      />,
    );
    expect(screen.getByRole('button', { name: /1 条新消息/ })).toBeInTheDocument();

    rerender(
      <MessageList messages={[]} onRespondOver={() => {}} onToggleReaction={() => {}} />,
    );
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /条新消息/ })).not.toBeVisible(),
    );
  });
});

describe('MessageList 回应后的滚动', () => {
  const reactedMessage = {
    ...baseMessage,
    reactions: [{ reaction: 'like', self: false }],
  };

  it('贴底时回应变化后继续跟随底部', () => {
    const { rerender } = renderList([baseMessage]);
    const list = screen.getByRole('list', { name: '聊天记录' });
    Object.defineProperty(list, 'scrollHeight', { configurable: true, value: 600 });

    rerender(
      <MessageList
        messages={[reactedMessage]}
        onRespondOver={() => {}}
        onToggleReaction={() => {}}
      />,
    );

    expect(list.scrollTop).toBe(600);
  });

  it('向上翻阅时回应变化不会强制拉回底部', () => {
    const { rerender } = renderList([baseMessage]);
    const list = screen.getByRole('list', { name: '聊天记录' });
    Object.defineProperties(list, {
      scrollHeight: { configurable: true, value: 600 },
      clientHeight: { configurable: true, value: 200 },
    });
    list.scrollTop = 0;
    fireEvent.scroll(list);

    rerender(
      <MessageList
        messages={[reactedMessage]}
        onRespondOver={() => {}}
        onToggleReaction={() => {}}
      />,
    );

    expect(list.scrollTop).toBe(0);
  });
});
