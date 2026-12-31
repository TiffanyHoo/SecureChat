import { useCallback, useEffect, useReducer, useRef } from 'react';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import * as api from '../api';
import {
  initialSessionState,
  isConnected,
  sessionReducer,
  soleUrl,
  type ChatMessage,
  type Prefs,
  type SessionAction,
  type SessionState,
} from '../store';
import { sniffImageMime } from '../lib/image';
import { sendTransferMotion } from '../ui/motion';
import type {
  AttachmentReadyPayload,
  CreateRoomParams,
  JoinRoomParams,
  SessionEvent,
} from '../types';

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
const wait = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_FILE_BYTES = 200 * 1024 * 1024;
/** 输入状态的最小通知间隔 */
const TYPING_INTERVAL_MS = 3000;
/** 对端输入提示无后续帧时的自动消失时间 */
const PEER_TYPING_TIMEOUT_MS = 5000;
/** 鼠标在消息上停留多久才算看完一条消息，之后才回执“已读” */
const READ_DWELL_MS = 2000;
/** 按图片通道发送的扩展名 */
const IMAGE_EXTENSION = /\.(png|jpe?g|gif|webp)$/i;

/** 与 Rust 侧 `mime_for_file_name` 对应；仅用于展示，未知类型回退为二进制流 */
const mimeForFileName = (name: string) => {
  const extension = name.split('.').pop()?.toLowerCase() ?? '';
  switch (extension) {
    case 'txt':
    case 'log':
    case 'md':
      return 'text/plain';
    case 'pdf':
      return 'application/pdf';
    case 'zip':
      return 'application/zip';
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'gif':
      return 'image/gif';
    case 'webp':
      return 'image/webp';
    case 'json':
      return 'application/json';
    case 'mp3':
      return 'audio/mpeg';
    case 'mp4':
      return 'video/mp4';
    default:
      return 'application/octet-stream';
  }
};

/** 释放消息占用的对象地址（图片附件、链接预览图） */
const revokeMessageUrls = (message: ChatMessage) => {
  if (message.attachment?.url) URL.revokeObjectURL(message.attachment.url);
  if (message.preview?.image) URL.revokeObjectURL(message.preview.image);
};

const revokeAttachmentUrls = (messages: ChatMessage[]) => {
  for (const message of messages) revokeMessageUrls(message);
};

const newMessageUid = () =>
  typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `uid-${Date.now()}-${Math.random().toString(36).slice(2)}`;

export function useSession() {
  const [state, reactDispatch] = useReducer(sessionReducer, initialSessionState);
  const stateRef = useRef<SessionState>(state);

  const dispatch = useCallback((action: SessionAction) => {
    stateRef.current = sessionReducer(stateRef.current, action);
    reactDispatch(action);
  }, []);

  const hydrating = useRef(new Set<string>());
  /** 已发起过链接抓取的消息 uid：抓取失败后不再重试 */
  const previewed = useRef(new Set<string>());

  const loadPreview = useCallback(
    async (uid: string, url: string) => {
      // 抓取期间不改动消息：成功后直接出现卡片，失败则保持普通文本
      let meta: Awaited<ReturnType<typeof api.fetchLinkPreview>>;
      try {
        meta = await api.fetchLinkPreview(url);
      } catch {
        return;
      }
      // 消息在抓取期间被撤回时不再展示
      if (!stateRef.current.messages.some((message) => message.uid === uid && !message.preview)) {
        return;
      }
      dispatch({ type: 'link-preview', uid, meta });
      if (!meta.imageUrl) return;
      try {
        const bytes = new Uint8Array(await api.fetchLinkPreviewImage(meta.imageUrl));
        if (!stateRef.current.messages.some((message) => message.uid === uid && message.preview)) return;
        const blob = new Blob([bytes], { type: sniffImageMime(bytes) });
        dispatch({ type: 'link-preview-image', uid, url: URL.createObjectURL(blob) });
      } catch {
        dispatch({ type: 'link-preview-image', uid, url: null });
      }
    },
    [dispatch],
  );

  // 正文恰好是一个链接的消息直接以卡片作为消息体；本端与对端消息都由本机抓取（不随消息传输）
  useEffect(() => {
    for (const message of state.messages) {
      if (message.attachment || message.preview || message.uid === undefined) continue;
      if (message.kind !== 'mine' && message.kind !== 'theirs') continue;
      if (previewed.current.has(message.uid)) continue;
      const url = soleUrl(message.content);
      if (!url) continue;
      previewed.current.add(message.uid);
      // 自己发送的消息要等发送飞行落定后再换成卡片，否则飞行终点会落在骨架上
      const delay = message.kind === 'mine' ? sendTransferMotion.durationMs : 0;
      window.setTimeout(() => void loadPreview(message.uid!, url), delay);
    }
  }, [state.messages, loadPreview]);
  /** 升级重启后正在恢复为加入方（issue #47）：连接建立前就断开时，把原因说明为恢复失败 */
  const restoringJoin = useRef(false);

  const hydrateAttachment = useCallback(
    async (sessionId: number, payload: AttachmentReadyPayload) => {
      if (hydrating.current.has(payload.uid)) return;
      hydrating.current.add(payload.uid);
      try {
        const bytes = await api.getAttachment(sessionId, payload.uid);
        if (stateRef.current.sessionId !== sessionId) return;
        if (!stateRef.current.messages.some((message) => message.uid === payload.uid)) return;
        const url = URL.createObjectURL(new Blob([bytes], { type: payload.mime }));
        if (
          stateRef.current.sessionId !== sessionId ||
          !stateRef.current.messages.some((message) => message.uid === payload.uid)
        ) {
          URL.revokeObjectURL(url);
          return;
        }
        dispatch({
          type: 'attachment-hydrated',
          uid: payload.uid,
          url,
          mime: payload.mime,
          width: payload.width,
          height: payload.height,
        });
      } catch (error) {
        if (stateRef.current.sessionId !== sessionId) return;
        dispatch({
          type: 'attachment-failed',
          uid: payload.uid,
          reason: `图片加载失败：${errorMessage(error)}`,
        });
      }
    },
    [dispatch],
  );

  const finishOver = useCallback(
    async (reason: string) => {
      const current = stateRef.current;
      if (current.sessionId === null || current.overEnding) return;
      const sessionId = current.sessionId;
      dispatch({ type: 'over-finish', reason });
      await wait(1200);
      revokeAttachmentUrls(stateRef.current.messages);
      dispatch({ type: 'over-complete' });
      try {
        await api.disconnect(sessionId, 'OVER 结束');
      } catch (error) {
        dispatch({ type: 'command-error', message: `断开失败：${errorMessage(error)}` });
      }
    },
    [dispatch],
  );

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;

    const handleEvent = (event: SessionEvent) => {
      const current = stateRef.current;
      if (event.sessionId !== current.sessionId || event.seq <= current.lastSeq) return;
      if (event.kind === 'recall') {
        const target = current.messages.find(
          (message) => message.uid === event.payload.uid && message.kind === 'theirs',
        );
        if (target) revokeMessageUrls(target);
      }
      dispatch({ type: 'event', event });

      if (event.kind === 'disconnected') {
        revokeAttachmentUrls(current.messages);
        // 加入方恢复时对方房间已不在（如对方也已退出）：说明是恢复失败而不是普通断开
        if (restoringJoin.current) {
          restoringJoin.current = false;
          dispatch({
            type: 'command-error',
            status: '无法恢复升级前的会话：对方房间已关闭',
            message: '无法恢复升级前的会话，请确认对方仍在房间内后重新加入。',
          });
        }
      } else if (event.kind === 'state' && event.payload.state === 'established') {
        restoringJoin.current = false;
      }

      if (event.kind === 'attachment-ready' && !event.payload.file) {
        void hydrateAttachment(event.sessionId, event.payload);
      } else if (event.kind === 'over' && event.payload.kind === 'accept') {
        void finishOver('对方接受了 OVER');
      } else if (
        event.kind === 'over' &&
        event.payload.kind === 'request' &&
        current.overPhase === 'waiting'
      ) {
        void api
          .sendOver(event.sessionId, 'accept')
          .catch(() => undefined)
          .then(() => finishOver('默契 OVER！你们同时按下了按钮'));
      }
    };

    void api
      .onSessionEvent(handleEvent)
      .then((disposeListener) => {
        if (disposed) disposeListener();
        else unlisten = disposeListener;
      })
      .catch(() => undefined);
    void api
      .getSnapshot()
      .then((snapshot) => {
        if (!disposed) dispatch({ type: 'snapshot', snapshot });
      })
      .catch(() => undefined);

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [dispatch, finishOver, hydrateAttachment]);

  const createRoom = useCallback(
    async (params: CreateRoomParams, options: { restoring?: boolean } = {}) => {
      try {
        const result = await api.createRoom(params);
        revokeAttachmentUrls(stateRef.current.messages);
        dispatch({
          type: 'session-started',
          sessionId: result.sessionId,
          roomCode: result.roomCode,
          status: options.restoring
            ? '正在恢复升级前的会话…'
            : '房间已创建，正在等待对方加入…',
        });
        dispatch({ type: 'snapshot', snapshot: await api.getSnapshot() });
      } catch (error) {
        dispatch(
          options.restoring
            ? {
                type: 'command-error',
                status: `恢复会话失败：${errorMessage(error)}`,
                message: '无法恢复升级前的会话，请重新创建房间。',
              }
            : {
                type: 'command-error',
                status: `创建房间失败：${errorMessage(error)}`,
                message: '创建房间失败，请检查监听地址和端口后重试。',
              },
        );
      }
    },
    [dispatch],
  );

  const joinRoom = useCallback(
    async (params: JoinRoomParams, options: { restoring?: boolean } = {}) => {
      restoringJoin.current = options.restoring === true;
      try {
        const result = await api.joinRoom(params);
        revokeAttachmentUrls(stateRef.current.messages);
        dispatch({
          type: 'session-started',
          sessionId: result.sessionId,
          status: options.restoring ? '正在恢复升级前的会话…' : '正在连接对方…',
        });
        dispatch({ type: 'snapshot', snapshot: await api.getSnapshot() });
      } catch (error) {
        dispatch(
          options.restoring
            ? {
                type: 'command-error',
                status: `恢复会话失败：${errorMessage(error)}`,
                message: '无法恢复升级前的会话，请确认房间码后重新加入。',
              }
            : {
                type: 'command-error',
                status: `加入房间失败：${errorMessage(error)}`,
                message: '加入房间失败，请检查房间码是否完整、是否仍然有效。',
              },
        );
      }
    },
    [dispatch],
  );

  const disconnect = useCallback(async () => {
    const sessionId = stateRef.current.sessionId;
    if (sessionId === null) return;
    restoringJoin.current = false;
    revokeAttachmentUrls(stateRef.current.messages);
    dispatch({ type: 'local-disconnected' });
    try {
      await api.disconnect(sessionId);
    } catch (error) {
      dispatch({ type: 'command-error', message: `断开失败：${errorMessage(error)}` });
    }
  }, [dispatch]);

  // 输入状态（issue #25）：输入时最多每 3 秒通知一次，清空、发送、失焦时通知停止
  const typingRef = useRef({ active: false, sentAt: 0 });

  const sendTyping = useCallback(async (active: boolean) => {
    const current = stateRef.current;
    if (current.sessionId === null || !isConnected(current)) return;
    // 对端未声明能力时不发帧，避免旧版对端因未知帧类型断开
    if (!current.typingEnabled || !current.peerSupportsTyping) return;
    await api.sendTyping(current.sessionId, active).catch(() => undefined);
  }, []);

  const stopTyping = useCallback(() => {
    if (!typingRef.current.active) return;
    typingRef.current.active = false;
    void sendTyping(false);
  }, [sendTyping]);

  const noteTyping = useCallback(
    (text: string) => {
      if (!text.trim()) {
        stopTyping();
        return;
      }
      const now = Date.now();
      if (typingRef.current.active && now - typingRef.current.sentAt < TYPING_INTERVAL_MS) return;
      typingRef.current = { active: true, sentAt: now };
      void sendTyping(true);
    },
    [stopTyping, sendTyping],
  );

  useEffect(() => {
    window.addEventListener('blur', stopTyping);
    return () => window.removeEventListener('blur', stopTyping);
  }, [stopTyping]);

  // 对端输入提示的保底超时：对端失焦或断线前未来得及发送停止帧也能自动消失
  useEffect(() => {
    if (!state.peerTyping) return;
    const timer = setTimeout(() => dispatch({ type: 'typing-timeout' }), PEER_TYPING_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [state.peerTyping, dispatch]);

  // 窗口焦点状态：本端窗口获得 / 失去焦点时通知对端，对端据此点亮或调暗状态灯；
  // 对端未声明能力时不发帧，避免旧版对端因未知帧类型断开
  const focusedRef = useRef(document.hasFocus());
  const sendPresence = useCallback(async () => {
    const current = stateRef.current;
    if (current.sessionId === null || !isConnected(current)) return;
    if (!current.peerSupportsPresence) return;
    await api.sendPresence(current.sessionId, focusedRef.current).catch(() => undefined);
  }, []);

  useEffect(() => {
    const onFocus = () => {
      focusedRef.current = true;
      void sendPresence();
    };
    const onBlur = () => {
      focusedRef.current = false;
      void sendPresence();
    };
    // 窗口隐藏到托盘时部分环境不触发 blur，按可见性补齐
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') onBlur();
    };
    window.addEventListener('focus', onFocus);
    window.addEventListener('blur', onBlur);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [sendPresence]);

  // 会话建立或得知对端支持后，立即同步一次当前焦点状态
  const connected = isConnected(state);
  useEffect(() => {
    if (connected && state.peerSupportsPresence) void sendPresence();
  }, [connected, state.peerSupportsPresence, sendPresence]);

  // 解读 / 已读回执：鼠标移到对端消息上（开始解读）即回执“解读中”，只要鼠标还停在消息上就一直是“解读中”。
  // 鼠标移开且累计停留满 READ_DWELL_MS 才回执“已读”；停留不足就移开的，从首次移入时起算满 READ_DWELL_MS 后再回执。
  // 不再以窗口焦点判定已读，避免后台积累的消息在窗口恢复时被一次性标为已读。
  const readingTimers = useRef(new Map<string, { timer: number; startedAt: number }>());
  useEffect(() => {
    const timers = readingTimers.current;
    return () => {
      timers.forEach((entry) => window.clearTimeout(entry.timer));
      timers.clear();
    };
  }, []);
  const stopReading = useCallback(
    (uid: string) => {
      const entry = readingTimers.current.get(uid);
      if (!entry) return;
      const sessionId = stateRef.current.sessionId;
      if (sessionId === null) {
        readingTimers.current.delete(uid);
        return;
      }
      const remaining = READ_DWELL_MS - (Date.now() - entry.startedAt);
      if (remaining > 0) {
        window.clearTimeout(entry.timer);
        entry.timer = window.setTimeout(() => stopReading(uid), remaining);
        return;
      }
      readingTimers.current.delete(uid);
      dispatch({ type: 'read-sent', uids: [uid] });
      api.sendReceipt(sessionId, 'read', [uid]).catch(() => undefined);
    },
    [dispatch],
  );
  const markReading = useCallback(
    (uid: string) => {
      // 已读过的消息再次移入鼠标也回执“解读中”，让对方看到重新闪烁；已读回执仍只发给尚未回执过已读的消息
      if (stateRef.current.sessionId === null) return;
      const sessionId = stateRef.current.sessionId;
      const existing = readingTimers.current.get(uid);
      if (existing) {
        // 鼠标又回到了消息上：取消上一轮“停留不足”的补发计时，继续保持“解读中”
        window.clearTimeout(existing.timer);
        existing.timer = 0;
        return;
      }
      api.sendReceipt(sessionId, 'reading', [uid]).catch(() => undefined);
      readingTimers.current.set(uid, { timer: 0, startedAt: Date.now() });
    },
    [dispatch],
  );
  // 窗口失焦时鼠标实际已不在消息上（如切换到其他窗口），按移开处理
  useEffect(() => {
    const stopAll = () => {
      Array.from(readingTimers.current.keys()).forEach((uid) => stopReading(uid));
    };
    window.addEventListener('blur', stopAll);
    return () => window.removeEventListener('blur', stopAll);
  }, [stopReading]);

  // 回执开关同步到 Rust 侧：会话建立或偏好变化后立即生效
  useEffect(() => {
    if (state.sessionId === null || state.connectionState !== 'established') return;
    api.setReceiptsEnabled(state.sessionId, state.receiptsEnabled).catch(() => undefined);
  }, [state.sessionId, state.connectionState, state.receiptsEnabled]);

  const setPrefs = useCallback(
    (prefs: Partial<Prefs>) => dispatch({ type: 'prefs', prefs }),
    [dispatch],
  );

  const sendMessage = useCallback(
    async (sender: string, content: string, replyTo?: string) => {
      const current = stateRef.current;
      const text = content.trim();
      if (current.sessionId === null || !isConnected(current) || !text) return false;
      const uid = newMessageUid();
      stopTyping();
      dispatch({ type: 'local-message', sender, content: text, uid, replyTo });
      try {
        await api.sendMessage(current.sessionId, uid, text, replyTo);
        if (stateRef.current.sessionId === current.sessionId) {
          dispatch({ type: 'message-sent', uid });
        }
        return true;
      } catch (error) {
        dispatch({ type: 'command-error', message: `发送失败：${errorMessage(error)}` });
        return false;
      }
    },
    [dispatch, stopTyping],
  );

  const sendImage = useCallback(
    async (sender: string, file: File) => {
      const current = stateRef.current;
      if (current.sessionId === null || !isConnected(current)) return false;
      if (file.size === 0) {
        dispatch({ type: 'command-error', message: '图片为空，无法发送。' });
        return false;
      }
      if (file.size > MAX_IMAGE_BYTES) {
        dispatch({ type: 'command-error', message: '单张图片不能超过 20 MB。' });
        return false;
      }

      let buffer: ArrayBuffer;
      try {
        buffer = await file.arrayBuffer();
      } catch (error) {
        dispatch({ type: 'command-error', message: `读取图片失败：${errorMessage(error)}` });
        return false;
      }
      const bytes = new Uint8Array(buffer);
      const mime = sniffImageMime(bytes);
      if (!mime) {
        dispatch({
          type: 'command-error',
          message: '无法识别图片格式，仅支持 PNG、JPEG、GIF 或 WebP。',
        });
        return false;
      }

      const uid = newMessageUid();
      const url = URL.createObjectURL(new Blob([buffer], { type: mime }));
      dispatch({ type: 'local-image', sender, uid, mime, size: file.size, url });
      try {
        await api.sendImage(current.sessionId, uid, mime, 0, 0, bytes);
        const message = stateRef.current.messages.find((entry) => entry.uid === uid);
        if (message?.attachment?.status === 'cancelled') {
          await api.cancelImage(current.sessionId, uid).catch(() => undefined);
        }
        return true;
      } catch (error) {
        URL.revokeObjectURL(url);
        dispatch({
          type: 'attachment-failed',
          uid,
          reason: `图片发送失败：${errorMessage(error)}`,
        });
        return false;
      }
    },
    [dispatch],
  );

  // 通用文件（issue #24）：内容不经过前端，Rust 侧按分片读盘发送
  const sendFile = useCallback(
    async (sender: string, picked: NonNullable<Awaited<ReturnType<typeof api.pickFile>>>) => {
      const current = stateRef.current;
      if (current.sessionId === null || !isConnected(current)) return false;
      if (!current.peerSupportsFile) {
        dispatch({
          type: 'command-error',
          message: '对方版本不支持文件传输，请让对方升级到最新版本。',
        });
        return false;
      }
      if (picked.size > MAX_FILE_BYTES) {
        dispatch({ type: 'command-error', message: '单个文件不能超过 200 MB。' });
        return false;
      }
      const uid = newMessageUid();
      dispatch({
        type: 'local-file',
        sender,
        uid,
        mime: mimeForFileName(picked.name),
        name: picked.name,
        size: picked.size,
      });
      try {
        await api.sendFile(
          current.sessionId,
          uid,
          mimeForFileName(picked.name),
          picked.name,
          picked.path,
        );
        const message = stateRef.current.messages.find((entry) => entry.uid === uid);
        if (message?.attachment?.status === 'cancelled') {
          await api.cancelImage(current.sessionId, uid).catch(() => undefined);
        }
        return true;
      } catch (error) {
        dispatch({
          type: 'attachment-failed',
          uid,
          reason: `文件发送失败：${errorMessage(error)}`,
        });
        return false;
      }
    },
    [dispatch],
  );

  // 图片与文件共用同一个发送入口：常见图片格式且不超过单张上限时按图片发送（气泡内预览），
  // 其余按通用文件发送
  const sendAttachment = useCallback(
    async (sender: string) => {
      const current = stateRef.current;
      if (current.sessionId === null || !isConnected(current)) return false;
      let picked: Awaited<ReturnType<typeof api.pickFile>>;
      try {
        picked = await api.pickFile();
      } catch (error) {
        dispatch({ type: 'command-error', message: `选择文件失败：${errorMessage(error)}` });
        return false;
      }
      if (!picked) return false;
      if (stateRef.current.sessionId !== current.sessionId) return false;
      if (IMAGE_EXTENSION.test(picked.name) && picked.size <= MAX_IMAGE_BYTES) {
        let buffer: ArrayBuffer;
        try {
          buffer = await api.readImageFile(picked.path);
        } catch (error) {
          dispatch({ type: 'command-error', message: `读取图片失败：${errorMessage(error)}` });
          return false;
        }
        return sendImage(sender, new File([buffer], picked.name));
      }
      return sendFile(sender, picked);
    },
    [dispatch, sendImage, sendFile],
  );

  const saveFile = useCallback(
    async (uid: string, fileName: string) => {
      const current = stateRef.current;
      if (current.sessionId === null) return;
      dispatch({ type: 'file-save-started', uid });
      try {
        const saved = await api.saveFile(current.sessionId, uid, fileName);
        if (saved) dispatch({ type: 'file-saved', uid, path: saved });
        else dispatch({ type: 'file-save-cancelled', uid });
      } catch (error) {
        dispatch({
          type: 'command-error',
          message: `保存文件失败：${errorMessage(error)}`,
        });
        dispatch({ type: 'file-save-cancelled', uid });
      }
    },
    [dispatch],
  );

  // 独立预览窗口（issue #20）：主窗口把 Blob 读出为字节交给 Rust，预览窗口自行取字节
  const openImagePreview = useCallback(
    async (url: string, uid?: string) => {
      try {
        const response = await fetch(url);
        const bytes = new Uint8Array(await response.arrayBuffer());
        await api.openImagePreview(bytes, uid);
      } catch (error) {
        dispatch({ type: 'command-error', message: `打开图片预览失败：${errorMessage(error)}` });
      }
    },
    [dispatch],
  );

  const cancelImage = useCallback(
    async (uid: string) => {
      const current = stateRef.current;
      if (current.sessionId === null || !isConnected(current)) return;
      dispatch({ type: 'attachment-cancelled', uid });
      await api.cancelImage(current.sessionId, uid).catch((error) => {
        dispatch({
          type: 'command-error',
          message: `取消图片失败：${errorMessage(error)}`,
        });
      });
    },
    [dispatch],
  );

  const sendReaction = useCallback(
    async (uid: string, reaction: string) => {
      const current = stateRef.current;
      if (current.sessionId === null || !isConnected(current)) return;
      dispatch({ type: 'toggle-reaction', uid, reaction });
      try {
        await api.sendReaction(current.sessionId, uid, reaction);
      } catch (error) {
        dispatch({ type: 'toggle-reaction', uid, reaction });
        dispatch({ type: 'command-error', message: `回应发送失败：${errorMessage(error)}` });
      }
    },
    [dispatch],
  );

  const recallMessage = useCallback(
    async (uid: string, force = false) => {
      const current = stateRef.current;
      if (current.sessionId === null || !isConnected(current)) return;
      const target = current.messages.find(
        (message) => message.uid === uid && message.kind === 'mine',
      );
      if (!target) return;
      // 对端能力未知：先交给用户确认，确认后以 force 重新调用
      if (!current.peerSupportsRecall && !current.peerRecallUnknown) {
        dispatch({ type: 'command-error', message: '撤回失败：对方版本过低，不支持撤回' });
        return;
      }
      if (!current.peerSupportsRecall && !force) {
        dispatch({ type: 'recall-request', uid });
        return;
      }
      const sessionId = current.sessionId;
      try {
        await api.recallMessage(sessionId, uid, force);
      } catch (error) {
        dispatch({ type: 'command-error', message: `撤回失败：${errorMessage(error)}` });
        return;
      }
      if (stateRef.current.sessionId !== sessionId) return;
      const latest = stateRef.current.messages.find(
        (message) => message.uid === uid && message.kind === 'mine',
      );
      if (!latest) return;
      revokeMessageUrls(latest);
      dispatch({ type: 'recall', uid });
      // 强制发送已成功：对端能处理撤回帧，本次会话内不再重复确认
      if (force) dispatch({ type: 'peer-recall-confirmed' });
    },
    [dispatch],
  );

  /** 用户取消强制撤回 */
  const cancelRecallConfirm = useCallback(() => {
    dispatch({ type: 'recall-confirm-cancel' });
  }, [dispatch]);

  const rekeyNow = useCallback(async () => {
    const current = stateRef.current;
    if (current.sessionId === null || !isConnected(current) || current.rekeying) return;
    dispatch({ type: 'rekeying', value: true });
    try {
      await api.rekeyNow(current.sessionId);
    } catch (error) {
      dispatch({ type: 'command-error', message: `手动换钥失败：${errorMessage(error)}` });
    } finally {
      dispatch({ type: 'rekeying', value: false });
    }
  }, [dispatch]);

  const requestOver = useCallback(async () => {
    const current = stateRef.current;
    if (current.sessionId === null || !isConnected(current) || current.overPhase !== 'idle') return;
    dispatch({ type: 'over-requested' });
    try {
      await api.sendOver(current.sessionId, 'request');
    } catch (error) {
      dispatch({ type: 'over-failed' });
      dispatch({ type: 'command-error', message: `OVER 发送失败：${errorMessage(error)}` });
    }
  }, [dispatch]);

  const cancelOver = useCallback(async () => {
    const current = stateRef.current;
    if (current.sessionId === null || current.overPhase !== 'waiting') return;
    dispatch({ type: 'over-cancelled' });
    await api.sendOver(current.sessionId, 'cancel').catch(() => undefined);
  }, [dispatch]);

  const respondOver = useCallback(
    async (accept: boolean) => {
      const current = stateRef.current;
      if (current.sessionId === null || current.overPhase !== 'peer-asking') return;
      if (accept) {
        await api.sendOver(current.sessionId, 'accept').catch(() => undefined);
        await finishOver('对方接受了 OVER');
      } else {
        dispatch({ type: 'over-rejected' });
        await api.sendOver(current.sessionId, 'reject').catch(() => undefined);
      }
    },
    [dispatch, finishOver],
  );

  const copyRoomCode = useCallback(async () => {
    const code = stateRef.current.generatedCode;
    if (!code) return;
    try {
      await writeText(code);
      dispatch({ type: 'copied', ok: true });
    } catch {
      dispatch({ type: 'copied', ok: false });
    }
  }, [dispatch]);

  return {
    state,
    createRoom,
    joinRoom,
    disconnect,
    sendMessage,
    sendImage,
    sendFile,
    sendAttachment,
    saveFile,
    openImagePreview,
    cancelImage,
    sendReaction,
    recallMessage,
    cancelRecallConfirm,
    rekeyNow,
    requestOver,
    cancelOver,
    respondOver,
    copyRoomCode,
    markReading,
    stopReading,
    noteTyping,
    stopTyping,
    openLink: (url: string) =>
      void api
        .openExternalLink(url)
        .catch((error) =>
          dispatch({ type: 'command-error', message: `打开链接失败：${errorMessage(error)}` }),
        ),
    setPrefs,
  };
}
