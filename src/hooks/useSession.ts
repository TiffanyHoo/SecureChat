import { useCallback, useEffect, useReducer, useRef } from 'react';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import * as api from '../api';
import {
  initialSessionState,
  isConnected,
  sessionReducer,
  type ChatMessage,
  type SessionAction,
  type SessionState,
} from '../store';
import { sniffImageMime } from '../lib/image';
import type {
  AttachmentReadyPayload,
  CreateRoomParams,
  JoinRoomParams,
  SessionEvent,
} from '../types';

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
const wait = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

const revokeAttachmentUrls = (messages: ChatMessage[]) => {
  for (const message of messages) {
    if (message.attachment?.url) URL.revokeObjectURL(message.attachment.url);
  }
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
        if (target?.attachment?.url) URL.revokeObjectURL(target.attachment.url);
      }
      dispatch({ type: 'event', event });

      if (event.kind === 'disconnected') {
        revokeAttachmentUrls(current.messages);
      }

      if (event.kind === 'attachment-ready') {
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
    async (params: CreateRoomParams) => {
      try {
        const result = await api.createRoom(params);
        revokeAttachmentUrls(stateRef.current.messages);
        dispatch({
          type: 'session-started',
          sessionId: result.sessionId,
          roomCode: result.roomCode,
          status: '房间已创建，正在等待对方加入…',
        });
        dispatch({ type: 'snapshot', snapshot: await api.getSnapshot() });
      } catch (error) {
        dispatch({
          type: 'command-error',
          status: `创建房间失败：${errorMessage(error)}`,
          message: '创建房间失败，请检查监听地址和端口后重试。',
        });
      }
    },
    [dispatch],
  );

  const joinRoom = useCallback(
    async (params: JoinRoomParams) => {
      try {
        const result = await api.joinRoom(params);
        revokeAttachmentUrls(stateRef.current.messages);
        dispatch({
          type: 'session-started',
          sessionId: result.sessionId,
          status: '正在连接对方…',
        });
        dispatch({ type: 'snapshot', snapshot: await api.getSnapshot() });
      } catch (error) {
        dispatch({
          type: 'command-error',
          status: `加入房间失败：${errorMessage(error)}`,
          message: '加入房间失败，请检查房间码是否完整、是否仍然有效。',
        });
      }
    },
    [dispatch],
  );

  const disconnect = useCallback(async () => {
    const sessionId = stateRef.current.sessionId;
    if (sessionId === null) return;
    revokeAttachmentUrls(stateRef.current.messages);
    dispatch({ type: 'local-disconnected' });
    try {
      await api.disconnect(sessionId);
    } catch (error) {
      dispatch({ type: 'command-error', message: `断开失败：${errorMessage(error)}` });
    }
  }, [dispatch]);

  const sendMessage = useCallback(
    async (sender: string, content: string, replyTo?: string) => {
      const current = stateRef.current;
      const text = content.trim();
      if (current.sessionId === null || !isConnected(current) || !text) return false;
      const uid = newMessageUid();
      dispatch({ type: 'local-message', sender, content: text, uid, replyTo });
      try {
        await api.sendMessage(current.sessionId, uid, text, replyTo);
        return true;
      } catch (error) {
        dispatch({ type: 'command-error', message: `发送失败：${errorMessage(error)}` });
        return false;
      }
    },
    [dispatch],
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
    async (uid: string) => {
      const current = stateRef.current;
      if (current.sessionId === null || !isConnected(current)) return;
      const target = current.messages.find(
        (message) => message.uid === uid && message.kind === 'mine',
      );
      if (!target) return;
      if (!current.peerSupportsRecall) {
        dispatch({ type: 'command-error', message: '撤回失败：对方版本过低，不支持撤回' });
        return;
      }
      const sessionId = current.sessionId;
      try {
        await api.recallMessage(sessionId, uid);
      } catch (error) {
        dispatch({ type: 'command-error', message: `撤回失败：${errorMessage(error)}` });
        return;
      }
      if (stateRef.current.sessionId !== sessionId) return;
      const latest = stateRef.current.messages.find(
        (message) => message.uid === uid && message.kind === 'mine',
      );
      if (!latest) return;
      if (latest.attachment?.url) URL.revokeObjectURL(latest.attachment.url);
      dispatch({ type: 'recall', uid });
    },
    [dispatch],
  );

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
    openImagePreview,
    cancelImage,
    sendReaction,
    recallMessage,
    rekeyNow,
    requestOver,
    cancelOver,
    respondOver,
    copyRoomCode,
  };
}
