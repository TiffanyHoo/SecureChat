import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { CipherText, cipherGlyphsFor } from './CipherText';

describe('CipherText 密文字符', () => {
  it('同一段文字始终映射到同一组密文字符，按码位一一对应', () => {
    const text = '收到请回答 ok';
    const glyphs = cipherGlyphsFor(text);
    expect(glyphs).toHaveLength(text.length);
    expect(cipherGlyphsFor(text)).toEqual(glyphs);
    expect(cipherGlyphsFor('收到请回答 oj')).not.toEqual(glyphs);
  });

  it('挂载时的密文字符与 cipherGlyphsFor 一致（空白与 \\r 跳过但保留码位），发送幽灵层据此无缝交接', () => {
    const text = '收到 请\r回答';
    const glyphs = cipherGlyphsFor(text);
    const { container } = render(<CipherText text={text} />);
    const rendered = Array.from(
      container.querySelectorAll('.cipher-glyph'),
      (element) => element.textContent,
    );
    expect(rendered).toEqual([glyphs[0], glyphs[1], glyphs[3], glyphs[5], glyphs[6]]);
  });
});
