import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

const script = readFileSync(new URL('../../public/waiting.js', import.meta.url), 'utf8');
const styles = readFileSync(new URL('../../public/style.css', import.meta.url), 'utf8');

describe('accessible live updates and controls', () => {
  it('postpones list refresh while focus is inside either changing list', () => {
    let tick: (() => void) | undefined;
    let focusedList: string | null = 'chat-list';
    let requests = 0;
    const activeElement = {};
    const lists = Object.fromEntries(['conversation', 'chat-list'].map((id) => [id, {
      getAttribute: (name: string) => name === 'data-pending' ? 'true' : null,
      contains: (element: object) => element === activeElement && focusedList === id,
    }]));
    const document = {
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: (id: string) => lists[id] ?? null,
      hidden: false,
      activeElement,
    };
    const window = {
      fetch: () => { requests++; return new Promise<never>(() => {}); },
      DOMParser: class {},
      location: { pathname: '/agent', search: '' },
      setInterval: (callback: () => void) => { tick = callback; return 1; },
      clearInterval: () => {},
    };
    runInNewContext(script, { document, window });
    expect(tick).toBeDefined();
    tick!();
    expect(requests).toBe(0);
    focusedList = 'conversation';
    tick!();
    expect(requests).toBe(0);
    focusedList = null;
    tick!();
    expect(requests).toBe(1);
  });

  it('uses control borders distinguishable from their actual light surfaces', () => {
    const luminance = (hex: string) => {
      const components = [1, 3, 5].map((offset) => {
        const value = parseInt(hex.slice(offset, offset + 2), 16) / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * components[0]! + 0.7152 * components[1]! + 0.0722 * components[2]!;
    };
    const contrast = (a: string, b: string) => {
      const [lo, hi] = [luminance(a), luminance(b)].sort((x, y) => x - y);
      return (hi! + 0.05) / (lo! + 0.05);
    };
    for (const background of ['#ffffff', '#fffdf9', '#f5f1e9', '#e8ede5']) {
      expect(contrast('#687b70', background)).toBeGreaterThanOrEqual(3);
    }
    expect(styles).toContain('border: 1px solid #687b70');
    expect(styles).toContain('.button { min-height: 44px;');
    expect(styles).toContain("content: 'Scroll sideways if needed'");
  });
});
