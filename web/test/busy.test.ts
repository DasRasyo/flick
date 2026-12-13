import { afterEach, describe, expect, it } from 'vitest';
import { busy, isBusy } from '../src/ui/components';

/** Just enough of a <button> and `document` for busy() (the test environment has no DOM). */
function fakeButton() {
  const attrs = new Map<string, string>();
  const classes = new Set<string>();
  const btn = {
    disabled: false,
    hidden: false,
    isConnected: true,
    setAttribute: (k: string, v: string) => void attrs.set(k, v),
    getAttribute: (k: string) => attrs.get(k) ?? null,
    removeAttribute: (k: string) => void attrs.delete(k),
    hasAttribute: (k: string) => attrs.has(k),
    classList: { add: (c: string) => void classes.add(c), remove: (c: string) => void classes.delete(c), contains: (c: string) => classes.has(c) },
    focus: () => {
      doc.activeElement = btn;
    },
  };
  const doc: { activeElement: unknown; body: object; documentElement: object } = { activeElement: btn, body: {}, documentElement: {} };
  (globalThis as { document?: unknown }).document = doc;
  return { btn: btn as unknown as HTMLButtonElement, doc, classes };
}

afterEach(() => {
  delete (globalThis as { document?: unknown }).document;
});

describe('busy(): the button stays focusable while waiting', () => {
  it('uses aria-disabled (not disabled), keeps focus, shows the spinner class, then restores', async () => {
    const { btn, doc, classes } = fakeButton();
    let release!: () => void;
    const run = busy(btn, () => new Promise<string>((r) => (release = () => r('done'))));
    expect(btn.disabled).toBe(false);
    expect(btn.getAttribute('aria-disabled')).toBe('true');
    expect(btn.getAttribute('aria-busy')).toBe('true');
    expect(classes.has('is-busy')).toBe(true);
    expect(doc.activeElement).toBe(btn);
    expect(isBusy(btn)).toBe(true);
    release();
    await expect(run).resolves.toBe('done');
    expect(btn.getAttribute('aria-disabled')).toBeNull();
    expect(btn.getAttribute('aria-busy')).toBeNull();
    expect(classes.has('is-busy')).toBe(false);
    expect(doc.activeElement).toBe(btn);
  });

  it('ignores a second activation while busy', async () => {
    const { btn } = fakeButton();
    let calls = 0;
    let release!: () => void;
    const first = busy(btn, async () => {
      calls += 1;
      await new Promise<void>((r) => (release = r));
    });
    await expect(busy(btn, async () => void (calls += 1))).resolves.toBeUndefined();
    expect(calls).toBe(1);
    release();
    await first;
    await busy(btn, async () => void (calls += 1));
    expect(calls).toBe(2);
  });

  it('gives focus back when it fell to the page during the action', async () => {
    const { btn, doc } = fakeButton();
    await busy(btn, async () => {
      doc.activeElement = doc.body;
    });
    expect(doc.activeElement).toBe(btn);
  });
});
