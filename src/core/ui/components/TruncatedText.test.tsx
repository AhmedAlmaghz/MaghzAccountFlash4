import React from 'react';
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { TruncatedText } from './TruncatedText';

/**
 * Guards the contract that makes a free-text table column safe: the row height
 * must never depend on how much the user typed, and nothing may silently
 * disappear. Both properties are enforced in one component, so both are tested
 * here rather than in each of the four list screens that use it.
 */
describe('TruncatedText', () => {
  it('renders the full value, not a sliced one', () => {
    const long = 'دفعة مقدمة عن العقد رقم 2026/114 — تمت المراجعة مع المدير المالي';
    render(<TruncatedText value={long} />);
    // The whole string stays in the DOM; CSS does the clipping. A slice()
    // would make the text unselectable and unsearchable.
    expect(screen.getByText(long)).toBeDefined();
  });

  it('exposes the full value through the title tooltip when clipped', () => {
    const long = 'Payment on account for contract 2026/114, reviewed with the CFO';
    render(<TruncatedText value={long} />);
    const el = screen.getByTitle(long);
    expect(el.textContent).toBe(long);
  });

  it('enforces a single line so a long note cannot grow the row', () => {
    render(<TruncatedText value="any value" />);
    const el = screen.getByTitle('any value');
    expect(el.className).toContain('truncate');
    expect(el.className).toContain('block');
  });

  it('renders an em dash for empty, not a blank cell', () => {
    render(<TruncatedText value="" />);
    expect(screen.getByLabelText('—').textContent).toBe('—');
  });

  it('treats null and undefined as empty', () => {
    const { container: c1 } = render(<TruncatedText value={null} />);
    expect(c1.textContent).toBe('—');
    const { container: c2 } = render(<TruncatedText value={undefined} />);
    expect(c2.textContent).toBe('—');
  });

  it('treats whitespace-only as empty rather than rendering invisible space', () => {
    // Must be an expression, not `value="   \n\t  "` — JSX attribute literals
    // do not interpret backslash escapes, so the latter passes a literal
    // backslash-n and never exercises the whitespace path at all.
    const { container } = render(<TruncatedText value={'   \n\t  '} />);
    expect(container.textContent).toBe('—');
  });

  it('treats a non-breaking-space-only value as empty', () => {
    const { container } = render(<TruncatedText value={'\u00A0\u00A0'} />);
    expect(container.textContent).toBe('—');
  });

  it('keeps a mixed Arabic/Latin note in its own direction', () => {
    // Without `unicode-bidi: plaintext` the punctuation of an RTL note sitting
    // in an RTL table can jump to the wrong end. The style is the guard.
    render(<TruncatedText value="سند رقم INV-2026-0041 مسدد" />);
    const el = screen.getByTitle('سند رقم INV-2026-0041 مسدد');
    expect(el.style.unicodeBidi).toBe('plaintext');
  });

  it('applies the requested max width', () => {
    render(<TruncatedText value="x" maxWidth={140} />);
    expect(screen.getByTitle('x').style.maxWidth).toBe('140px');
  });
});
