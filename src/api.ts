import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type {
  CreateRoomParams,
  CreateRoomResult,
  JoinRoomParams,
  JoinRoomResult,
  OverKind,
  SessionEvent,
  SessionSnapshot,
  UpdateStatus,
} from './types';

export const createRoom = (params: CreateRoomParams) =>
  invoke<CreateRoomResult>('create_room', { params });
export const joinRoom = (params: JoinRoomParams) =>
  invoke<JoinRoomResult>('join_room', { params });
export const getSnapshot = () => invoke<SessionSnapshot>('get_snapshot');

export const disconnect = (sessionId: number, reason = '本地主动断开') =>
  invoke<void>('disconnect', { sessionId, reason });
export const sendMessage = (sessionId: number, uid: string, content: string, replyTo?: string) =>
  invoke<void>('send_message', { sessionId, uid, content, replyTo: replyTo ?? null });
export const sendImage = (
  sessionId: number,
  uid: string,
  mime: string,
  width: number,
  height: number,
  bytes: Uint8Array,
) =>
  invoke<void>('send_image', bytes, {
    headers: {
      'x-session-id': String(sessionId),
      'x-uid': uid,
      'x-mime': mime,
      'x-width': String(width),
      'x-height': String(height),
    },
  });
export const cancelImage = (sessionId: number, uid: string) =>
  invoke<void>('cancel_image', { sessionId, uid });
export const getAttachment = (sessionId: number, attachmentId: string) =>
  invoke<ArrayBuffer>('get_attachment', { sessionId, attachmentId });
export const openImagePreview = (bytes: Uint8Array, uid?: string) =>
  invoke<void>('open_image_preview', bytes, uid ? { headers: { 'x-uid': uid } } : undefined);
export const sendReaction = (sessionId: number, uid: string, reaction: string) =>
  invoke<void>('send_reaction', { sessionId, uid, reaction });
export const recallMessage = (sessionId: number, uid: string) =>
  invoke<void>('recall_message', { sessionId, uid });
export const rekeyNow = (sessionId: number) =>
  invoke<void>('rekey_now', { sessionId });
export const sendOver = (sessionId: number, kind: OverKind) =>
  invoke<void>('send_over', { sessionId, kind });

export const onSessionEvent = (handler: (event: SessionEvent) => void) =>
  listen<SessionEvent>('session-event', (event) => handler(event.payload));

export const checkUpdate = (manual: boolean) => invoke<void>('check_update', { manual });
export const installUpdate = () => invoke<void>('install_update');
export const onUpdateStatus = (handler: (status: UpdateStatus) => void) =>
  listen<UpdateStatus>('update-status', (event) => handler(event.payload));
