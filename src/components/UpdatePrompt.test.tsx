import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { UpdateStatus } from '../types';
import { UpdatePrompt } from './UpdatePrompt';

const mocks = vi.hoisted(() => ({
  handler: undefined as ((status: UpdateStatus) => void) | undefined,
  onUpdateStatus: vi.fn(),
  installUpdate: vi.fn(),
}));

vi.mock('../api', () => ({
  onUpdateStatus: mocks.onUpdateStatus,
  installUpdate: mocks.installUpdate,
}));

const available = (notes: string | null): UpdateStatus => ({
  kind: 'available',
  version: '1.4.0',
  currentVersion: '1.3.0',
  notes,
  progress: null,
  message: null,
});

function push(status: UpdateStatus) {
  act(() => mocks.handler?.(status));
}

describe('UpdatePrompt', () => {
  beforeEach(() => {
    mocks.handler = undefined;
    mocks.onUpdateStatus.mockImplementation((handler: (status: UpdateStatus) => void) => {
      mocks.handler = handler;
      return Promise.resolve(() => {});
    });
  });

  it('未收到状态时不显示弹窗', () => {
    render(<UpdatePrompt />);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('更新说明按条目显示并去掉列表符号', async () => {
    render(<UpdatePrompt />);
    await act(async () => {});
    push(available('- 新增诊断日志\n-  修复静默断线 (issue12)\n\n'));

    expect(screen.getByRole('heading').textContent).toBe('发现新版本 v1.4.0');
    expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      '•新增诊断日志',
      '•修复静默断线 (issue12)',
    ]);
  });

  it('没有更新说明时不显示列表', async () => {
    render(<UpdatePrompt />);
    await act(async () => {});
    push(available(null));

    expect(screen.getByRole('heading').textContent).toBe('发现新版本 v1.4.0');
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
  });
});
