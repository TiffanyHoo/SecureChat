import type { ConnectionState, SessionEvent, SessionSnapshot } from './types';

export type OverPhase = 'idle' | 'waiting' | 'peer-asking';
export type MessageKind = 'mine' | 'theirs' | 'system' | 'over-card';

export type ReactionKey = 'like' | 'heart' | 'copythat';

export const REACTION_KEYS: ReactionKey[] = ['like', 'heart', 'copythat'];

export type AttachmentStatus =
  | 'sending'
  | 'receiving'
  | 'ready'
  | 'failed'
  | 'cancelled';

export interface Attachment {
  id: string;
  mime: string;
  size: number;
  width?: number;
  height?: number;
  url?: string;
  status: AttachmentStatus;
  progress: number;
  error?: string;
}

export interface MessageReaction {
  reaction: string;
  self: boolean;
}

export interface ChatMessage {
  id: string;
  kind: MessageKind;
  sender?: string;
  content: string;
  sentAtUnixMs?: number;
  uid?: string;
  reactions?: MessageReaction[];
  attachment?: Attachment;
  /** 被回复消息的 uid */
  replyTo?: string;
}

const QUOTE_MAX_CHARS = 80;

/** 引用块摘要：图片显示占位，文本折叠空白并截断 */
export const quoteSummary = (message: Pick<ChatMessage, 'content' | 'attachment'>) => {
  if (message.attachment) return '[图片]';
  const chars = Array.from(message.content.replace(/\s+/g, ' ').trim());
  return chars.length > QUOTE_MAX_CHARS
    ? `${chars.slice(0, QUOTE_MAX_CHARS).join('')}…`
    : chars.join('');
};

export interface SessionState {
  sessionId: number | null;
  lastSeq: number;
  localSeq: number;
  connectionState: ConnectionState;
  status: string;
  peerName: string;
  /** 对端版本是否支持撤回；旧版未声明能力时为 false */
  peerSupportsRecall: boolean;
  epoch: number;
  fingerprint: string;
  nextRotationUnixMs: number | null;
  generatedCode: string;
  messages: ChatMessage[];
  overPhase: OverPhase;
  overEnding: boolean;
  rekeying: boolean;
}

export const initialSessionState: SessionState = {
  sessionId: null,
  lastSeq: 0,
  localSeq: 0,
  connectionState: 'idle',
  status: '未连接',
  peerName: '',
  peerSupportsRecall: false,
  epoch: 0,
  fingerprint: '',
  nextRotationUnixMs: null,
  generatedCode: '',
  messages: [],
  overPhase: 'idle',
  overEnding: false,
  rekeying: false,
};

export type SessionAction =
  | {
      type: 'session-started';
      sessionId: number;
      status: string;
      roomCode?: string;
    }
  | { type: 'event'; event: SessionEvent }
  | { type: 'snapshot'; snapshot: SessionSnapshot }
  | { type: 'local-message'; sender: string; content: string; uid: string; replyTo?: string }
  | {
      type: 'local-image';
      sender: string;
      uid: string;
      mime: string;
      size: number;
      width?: number;
      height?: number;
      url: string;
    }
  | { type: 'attachment-progress'; uid: string; transferred: number; total: number }
  | { type: 'attachment-sent'; uid: string }
  | { type: 'attachment-hydrated'; uid: string; url: string; mime: string; width?: number; height?: number }
  | { type: 'attachment-failed'; uid: string; reason: string }
  | { type: 'attachment-cancelled'; uid: string }
  | { type: 'command-error'; message: string; status?: string }
  | { type: 'over-requested' }
  | { type: 'over-cancelled' }
  | { type: 'over-failed' }
  | { type: 'over-rejected' }
  | { type: 'over-finish'; reason: string }
  | { type: 'over-complete' }
  | { type: 'rekeying'; value: boolean }
  | { type: 'copied'; ok: boolean }
  | { type: 'toggle-reaction'; uid: string; reaction: string }
  | { type: 'recall'; uid: string }
  | { type: 'local-disconnected' };

const toggleReaction = (messages: ChatMessage[], uid: string, reaction: string, self: boolean) =>
  messages.map((message) => {
    if (message.uid !== uid) return message;
    const reactions = message.reactions ?? [];
    const index = reactions.findIndex((entry) => entry.reaction === reaction && entry.self === self);
    return {
      ...message,
      reactions:
        index >= 0
          ? reactions.filter((_, at) => at !== index)
          : [...reactions, { reaction, self }],
    };
  });

const replaceWithRecall = (
  messages: ChatMessage[],
  uid: string,
  kind: 'mine' | 'theirs',
  content: string,
): ChatMessage[] => {
  let changed = false;
  const next = messages.map((message) => {
    if (message.uid !== uid || message.kind !== kind) return message;
    changed = true;
    return { id: message.id, kind: 'system' as const, content };
  });
  return changed ? next : messages;
};

const updateAttachment = (
  messages: ChatMessage[],
  uid: string,
  update: Partial<Attachment>,
): ChatMessage[] =>
  messages.map((message) =>
    message.uid === uid && message.attachment
      ? { ...message, attachment: { ...message.attachment, ...update } }
      : message,
  );

const withSystem = (state: SessionState, content: string): SessionState => {
  const localSeq = state.localSeq + 1;
  return {
    ...state,
    localSeq,
    messages: [
      ...state.messages,
      { id: `system-${state.sessionId ?? 0}-${localSeq}`, kind: 'system', content },
    ],
  };
};

const withoutOverCards = (messages: ChatMessage[]) =>
  messages.filter((message) => message.kind !== 'over-card');

const applySnapshot = (state: SessionState, snapshot: SessionSnapshot): SessionState => {
  if (snapshot.sessionId === null) return state;
  if (state.sessionId !== null && snapshot.sessionId !== state.sessionId) return state;
  if (state.sessionId === snapshot.sessionId && snapshot.seq < state.lastSeq) return state;
  const base = state.sessionId === null
    ? { ...initialSessionState, sessionId: snapshot.sessionId }
    : state;
  const next = {
    ...base,
    lastSeq: snapshot.seq,
    connectionState: snapshot.state,
    status: snapshot.status,
    peerName: snapshot.peerName,
    peerSupportsRecall: snapshot.peerSupportsRecall,
    epoch: snapshot.epoch,
    fingerprint: snapshot.fingerprint,
    nextRotationUnixMs: snapshot.nextRotationUnixMs,
  };
  return snapshot.state === 'established' && state.connectionState !== 'established'
    ? withSystem(next, '已连接，通信已加密。')
    : next;
};

const applyEvent = (state: SessionState, event: SessionEvent): SessionState => {
  if (event.sessionId !== state.sessionId || event.seq <= state.lastSeq) return state;
  const current = { ...state, lastSeq: event.seq };

  switch (event.kind) {
    case 'state': {
      const payload = event.payload;
      const next: SessionState = {
        ...current,
        connectionState: payload.state,
        status: payload.status,
        epoch: payload.epoch,
        fingerprint: payload.fingerprint,
        nextRotationUnixMs: payload.nextRotationUnixMs,
      };
      return payload.state === 'established' && state.connectionState !== 'established'
        ? withSystem(next, '已连接，通信已加密。')
        : next;
    }
    case 'message':
      return {
        ...current,
        messages: [
          ...current.messages,
          {
            id: `remote-${event.sessionId}-${event.seq}`,
            kind: 'theirs',
            sender: event.payload.sender,
            content: event.payload.content,
            sentAtUnixMs: event.payload.sentAtUnixMs,
            uid: event.payload.uid,
            ...(event.payload.replyTo ? { replyTo: event.payload.replyTo } : {}),
          },
        ],
      };
    case 'reaction':
      return {
        ...current,
        messages: toggleReaction(current.messages, event.payload.uid, event.payload.reaction, false),
      };
    case 'recall':
      return {
        ...current,
        messages: replaceWithRecall(
          current.messages,
          event.payload.uid,
          'theirs',
          '对方撤回了一条消息',
        ),
      };
    case 'peer-name':
      return {
        ...current,
        peerName: event.payload.name,
        peerSupportsRecall: event.payload.supportsRecall,
      };
    case 'key-rotated':
      return {
        ...current,
        epoch: event.payload.epoch,
        fingerprint: event.payload.fingerprint,
        nextRotationUnixMs: event.payload.nextRotationUnixMs,
      };
    case 'over':
      switch (event.payload.kind) {
        case 'request':
          if (state.overPhase !== 'idle') return current;
          return {
            ...current,
            overPhase: 'peer-asking',
            messages: [
              ...current.messages,
              {
                id: `over-${event.sessionId}-${event.seq}`,
                kind: 'over-card',
                content: '对方按下了 OVER，要结束这次通话吗？',
              },
            ],
          };
        case 'reject':
          return withSystem(
            { ...current, overPhase: 'idle', messages: withoutOverCards(current.messages) },
            '对方选择了继续聊天。',
          );
        case 'cancel':
          return withSystem(
            { ...current, overPhase: 'idle', messages: withoutOverCards(current.messages) },
            '对方撤回了 OVER，继续聊天。',
          );
        case 'accept':
          return current;
      }
    case 'attachment-started': {
      const { uid, mime, size, direction, from } = event.payload;
      const existing = current.messages.some((message) => message.uid === uid);
      if (existing) {
        return {
          ...current,
          messages: updateAttachment(current.messages, uid, { mime, size }),
        };
      }
      if (direction !== 'inbound') return current;
      return {
        ...current,
        messages: [
          ...current.messages,
          {
            id: `remote-${event.sessionId}-${event.seq}`,
            kind: 'theirs',
            sender: from,
            content: '',
            sentAtUnixMs: Date.now(),
            uid,
            attachment: {
              id: uid,
              mime,
              size,
              status: 'receiving',
              progress: 0,
            },
          },
        ],
      };
    }
    case 'attachment-progress': {
      const { uid, transferred, total } = event.payload;
      const progress = total > 0 ? Math.min(1, Math.max(0, transferred / total)) : 0;
      return {
        ...current,
        messages: updateAttachment(current.messages, uid, { progress }),
      };
    }
    case 'attachment-sent':
      return {
        ...current,
        messages: updateAttachment(current.messages, event.payload.uid, {
          status: 'ready',
          progress: 1,
        }),
      };
    case 'attachment-ready': {
      const { uid, mime, size, width, height } = event.payload;
      return {
        ...current,
        messages: updateAttachment(current.messages, uid, {
          mime,
          size,
          width,
          height,
          status: 'receiving',
          progress: 1,
        }),
      };
    }
    case 'attachment-failed':
      return {
        ...current,
        messages: updateAttachment(current.messages, event.payload.uid, {
          status: 'failed',
          error: event.payload.reason,
        }),
      };
    case 'disconnected':
      return {
        ...current,
        connectionState: 'closed',
        status: `已断开：${event.payload.reason}`,
        nextRotationUnixMs: null,
        generatedCode: '',
        overPhase: 'idle',
        overEnding: false,
        rekeying: false,
        messages: withoutOverCards(current.messages),
      };
  }
};

export function sessionReducer(state: SessionState, action: SessionAction): SessionState {
  switch (action.type) {
    case 'session-started':
      return {
        ...initialSessionState,
        sessionId: action.sessionId,
        connectionState: 'connecting',
        status: action.status,
        generatedCode: action.roomCode ?? '',
      };
    case 'event':
      return applyEvent(state, action.event);
    case 'snapshot':
      return applySnapshot(state, action.snapshot);
    case 'local-message': {
      const localSeq = state.localSeq + 1;
      return {
        ...state,
        localSeq,
        messages: [
          ...state.messages,
          {
            id: `local-${state.sessionId ?? 0}-${localSeq}`,
            kind: 'mine',
            sender: action.sender,
            content: action.content,
            sentAtUnixMs: Date.now(),
            uid: action.uid,
            ...(action.replyTo ? { replyTo: action.replyTo } : {}),
          },
        ],
      };
    }
    case 'local-image': {
      const localSeq = state.localSeq + 1;
      return {
        ...state,
        localSeq,
        messages: [
          ...state.messages,
          {
            id: `local-${state.sessionId ?? 0}-${localSeq}`,
            kind: 'mine',
            sender: action.sender,
            content: '',
            sentAtUnixMs: Date.now(),
            uid: action.uid,
            attachment: {
              id: action.uid,
              mime: action.mime,
              size: action.size,
              width: action.width,
              height: action.height,
              url: action.url,
              status: 'sending',
              progress: 0,
            },
          },
        ],
      };
    }
    case 'attachment-progress': {
      const progress =
        action.total > 0 ? Math.min(1, Math.max(0, action.transferred / action.total)) : 0;
      return {
        ...state,
        messages: updateAttachment(state.messages, action.uid, { progress }),
      };
    }
    case 'attachment-sent':
      return {
        ...state,
        messages: updateAttachment(state.messages, action.uid, {
          status: 'ready',
          progress: 1,
        }),
      };
    case 'attachment-hydrated':
      return {
        ...state,
        messages: updateAttachment(state.messages, action.uid, {
          url: action.url,
          mime: action.mime,
          width: action.width,
          height: action.height,
          status: 'ready',
          progress: 1,
          error: undefined,
        }),
      };
    case 'attachment-failed':
      return {
        ...state,
        messages: updateAttachment(state.messages, action.uid, {
          status: 'failed',
          error: action.reason,
        }),
      };
    case 'attachment-cancelled':
      return {
        ...state,
        messages: updateAttachment(state.messages, action.uid, {
          status: 'cancelled',
          error: '已取消',
        }),
      };
    case 'toggle-reaction':
      return {
        ...state,
        messages: toggleReaction(state.messages, action.uid, action.reaction, true),
      };
    case 'recall':
      return {
        ...state,
        messages: replaceWithRecall(state.messages, action.uid, 'mine', '你撤回了一条消息'),
      };
    case 'command-error':
      return withSystem({ ...state, ...(action.status ? { status: action.status } : {}) }, action.message);
    case 'over-requested':
      return { ...state, overPhase: 'waiting' };
    case 'over-cancelled':
      return withSystem({ ...state, overPhase: 'idle' }, '你撤回了 OVER，继续聊天。');
    case 'over-failed':
      return { ...state, overPhase: 'idle' };
    case 'over-rejected':
      return withSystem(
        { ...state, overPhase: 'idle', messages: withoutOverCards(state.messages) },
        '你选择了继续聊天。',
      );
    case 'over-finish':
      return withSystem(
        {
          ...state,
          overPhase: 'idle',
          overEnding: true,
          status: '通话已结束（OVER）',
          messages: withoutOverCards(state.messages),
        },
        `OVER & OUT · ${action.reason}，通话结束，回见！`,
      );
    case 'over-complete':
      return { ...state, messages: [], generatedCode: '' };
    case 'rekeying':
      return { ...state, rekeying: action.value };
    case 'copied':
      return {
        ...state,
        status: action.ok
          ? '房间码已复制，通过你信任的渠道发给对方即可'
          : '复制失败，请手动选中房间码复制',
      };
    case 'local-disconnected':
      return {
        ...state,
        connectionState: 'closed',
        status: '已断开：本地主动断开',
        generatedCode: '',
        nextRotationUnixMs: null,
        overPhase: 'idle',
        overEnding: false,
      };
  }
}

export const isConnected = (state: SessionState) => state.connectionState === 'established';
export const isBusy = (state: SessionState) =>
  state.connectionState === 'listening' ||
  state.connectionState === 'connecting' ||
  state.connectionState === 'handshaking';

export function formatCountdown(nextRotationUnixMs: number | null, now: number): string {
  if (nextRotationUnixMs === null) return '--:--:--';
  const total = Math.max(0, Math.ceil((nextRotationUnixMs - now) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return [hours, minutes, seconds].map((part) => String(part).padStart(2, '0')).join(':');
}
