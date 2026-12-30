import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import LoadingButton from './LoadingButton';

describe('LoadingButton', () => {
  it('翻訳機能が文言を <font> に置き換えた後でも、読み込み中の表示に切り替わる', () => {
    const { rerender } = render(
      <LoadingButton loading={false}>保存</LoadingButton>,
    );
    const text = screen.getByText('保存').firstChild!;
    const font = document.createElement('font');
    font.textContent = 'Save';
    text.parentNode!.replaceChild(font, text);

    rerender(<LoadingButton loading>保存</LoadingButton>);

    expect(screen.getByRole('button')).toHaveAttribute('aria-busy', 'true');
  });
});
