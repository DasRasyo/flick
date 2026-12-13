import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { en } from '../src/i18n/en';

const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');

/** `--name: #hex` from the light :root block (first match) or the dark block (second match). */
function token(name: string, theme: 'light' | 'dark'): string {
  const all = [...css.matchAll(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`, 'g'))].map((m) => m[1]);
  const v = theme === 'light' ? all[0] : all[1] ?? all[0];
  if (!v) throw new Error(`no --${name}`);
  return v;
}

function luminance(hex: string): number {
  const [r = 0, g = 0, b = 0] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const x = Math.max(luminance(a), luminance(b));
  const y = Math.min(luminance(a), luminance(b));
  return (x + 0.05) / (y + 0.05);
}

describe('a11y: colour tokens (WCAG 1.4.3 / 1.4.11)', () => {
  for (const theme of ['light', 'dark'] as const) {
    it(`${theme}: links and accent text reach 4.5:1 on every surface`, () => {
      for (const bg of ['surface', 'bg', 'bg-2', 'accent-soft']) {
        expect(contrast(token('accent-strong', theme), token(bg, theme)), `accent-strong on ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
    });

    it(`${theme}: the cancel confirmation has legible text`, () => {
      expect(css).toMatch(/\.btn-danger\s*\{[^}]*--c:\s*var\(--surface\)/);
      expect(contrast(token('error', theme), token('surface', theme))).toBeGreaterThanOrEqual(4.5);
    });

    it(`${theme}: text field borders reach 3:1 against the card and the page`, () => {
      for (const bg of ['surface', 'bg']) {
        expect(contrast(token('input-border', theme), token(bg, theme)), `input-border on ${bg}`).toBeGreaterThanOrEqual(3);
      }
    });
  }

  it('text fields keep a visible focus ring (not only a faint halo)', () => {
    expect(css).toMatch(/\.input:focus-visible\s*\{[^}]*outline:\s*3px solid var\(--focus\)/);
  });

  it('the breakdown has no live region and no <p> notes directly in the <dl>', () => {
    const send = readFileSync(new URL('../src/pages/send.ts', import.meta.url), 'utf8');
    const confirm = readFileSync(new URL('../src/pages/confirm.ts', import.meta.url), 'utf8');
    expect(send).not.toMatch(/'breakdown',\s*'aria-live'/);
    for (const src of [send, confirm]) expect(src).not.toMatch(/h\('p', \{ class: 'bd-note' \}/);
  });
});

describe('a11y: amount controls', () => {
  it('has the quick-amounts group label', () => {
    expect(en['send.quickAmounts']).toBeTruthy();
  });
});