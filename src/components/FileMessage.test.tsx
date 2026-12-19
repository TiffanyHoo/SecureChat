import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { attachmentErrorText, FileMessage } from './FileMessage';
import type { ChatMessage } from '../store';

const fileMessage = (overrides: Partial<ChatMessage['attachment']> = {}): ChatMessage => ({
  id: 'f1',
  kind: 'theirs',
  sender: '对方',
  content: '',
  sentAtUnixMs: 0,
  uid: 'file-1',
  attachment: {
    id: 'file-1',
    mime: 'application/pdf',
    name: '报告 v2.pdf',
    size: 1536 * 1024,
    status: 'ready',
    progress: 1,
    ...overrides,
  },
});

describe('FileMessage', () => {
  it('接收完成后可保存，并提示临时文件与安全风险', () => {
    const onSave = vi.fn();
    render(
      <FileMessage message={fileMessage()} mine={false} onSave={onSave} onCancel={() => {}} />,
    );
    expect(screen.getByText('报告 v2.pdf')).toBeInTheDocument();
    expect(screen.getByText(/1\.5 MB · application\/pdf/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(onSave).toHaveBeenCalledWith('file-1', '报告 v2.pdf');
    expect(screen.getByText('临时文件，断开后自动清理')).toBeInTheDocument();
    expect(screen.getByText(/未经病毒扫描/)).toBeInTheDocument();
  });

  it('已保存后显示保存路径且不再提供保存按钮', () => {
    render(
      <FileMessage
        message={fileMessage({ savedPath: 'D:\\Downloads\\报告 v2.pdf' })}
        mine={false}
        onSave={() => {}}
        onCancel={() => {}}
      />,
    );
    expect(screen.queryByRole('button', { name: '保存' })).toBeNull();
    expect(screen.getByText(/D:\\Downloads\\报告 v2\.pdf/)).toBeInTheDocument();
  });

  it('发送中的文件显示进度并可取消；自己发出的文件没有保存入口', () => {
    const onCancel = vi.fn();
    const { rerender } = render(
      <FileMessage
        message={fileMessage({ status: 'sending', progress: 0.25 })}
        mine
        onSave={() => {}}
        onCancel={onCancel}
      />,
    );
    expect(screen.getByText('发送中 · 25%')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(onCancel).toHaveBeenCalledWith('file-1');

    rerender(
      <FileMessage message={fileMessage()} mine onSave={() => {}} onCancel={() => {}} />,
    );
    expect(screen.queryByRole('button', { name: '保存' })).toBeNull();
    expect(screen.getByText('已发送 · 已加密传输')).toBeInTheDocument();
  });

  it('失败原因转换为可读文案', () => {
    render(
      <FileMessage
        message={fileMessage({ status: 'failed', error: 'hash-mismatch' })}
        mine={false}
        onSave={() => {}}
        onCancel={() => {}}
      />,
    );
    expect(screen.getByText('文件完整性校验失败，内容可能已损坏')).toBeInTheDocument();
    expect(attachmentErrorText('unsupported-type', true)).toBe(
      '对方不支持该文件类型，可能版本过低',
    );
    expect(attachmentErrorText('hash-mismatch', false)).toBe('图片完整性校验失败，内容可能已损坏');
  });
});
