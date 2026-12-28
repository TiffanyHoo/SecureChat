import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { LinkCard } from './LinkCard';
import type { LinkPreview } from '../store';

const ready = (overrides: Partial<LinkPreview> = {}): LinkPreview => ({
  url: 'https://example.com/post/1',
  title: '文章标题',
  description: '文章摘要',
  siteName: 'Example',
  ...overrides,
});

describe('LinkCard', () => {
  it('展示站点、标题、描述与域名，点击交给上层打开', () => {
    const onOpen = vi.fn();
    const { container } = render(<LinkCard preview={ready()} onOpen={onOpen} />);
    fireEvent.click(screen.getByRole('button', { name: /文章标题/ }));
    expect(onOpen).toHaveBeenCalledWith('https://example.com/post/1');
    expect(screen.getByText('文章标题')).toBeInTheDocument();
    expect(screen.getByText('文章摘要')).toBeInTheDocument();
    expect(screen.getByText('Example')).toBeInTheDocument();
    expect(screen.getByText('example.com')).toBeInTheDocument();
    // 没有预览图时不预留图片区域
    expect(container.querySelector('img, .animate-pulse')).not.toBeInTheDocument();
  });

  it('预览图下载完成前不占位，下载完成后显示图片', () => {
    const pending: LinkPreview = ready({ imageUrl: 'https://example.com/cover.png' });
    const { rerender, container } = render(<LinkCard preview={pending} onOpen={vi.fn()} />);
    expect(container.querySelector('img')).not.toBeInTheDocument();

    rerender(<LinkCard preview={{ ...pending, image: 'blob:cover' }} onOpen={vi.fn()} />);
    expect(container.querySelector('img')).toHaveAttribute('src', 'blob:cover');
  });

  it('预览图下载失败后退化为无图卡片', () => {
    render(
      <LinkCard
        preview={ready({ imageUrl: 'https://example.com/cover.png', image: null })}
        onOpen={vi.fn()}
      />,
    );
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
    expect(screen.getByText('文章标题')).toBeInTheDocument();
  });
});
