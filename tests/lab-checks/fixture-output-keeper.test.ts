import { describe, expect, it } from 'vitest';
import { createOutputKeeper } from '../../src/lab/executors/fixture.ts';

describe('fixture mode keeps each output stream whole', () => {
  it('does not split a marker that arrives in two stdout chunks with a stderr chunk between them', () => {
    const keeper = createOutputKeeper();
    keeper.add('stdout', 'POST /notes body=hello ref bfm-0123');
    keeper.add('stderr', 'warning: slow request\n');
    keeper.add('stdout', '456789abcdef\n');
    const { text, complete } = keeper.output();
    expect(text).toContain('bfm-0123456789abcdef');
    expect(text).toContain('warning: slow request');
    expect(complete).toBe(true);
  });

  it('keeps each stream up to the limit and says when anything was dropped', () => {
    const keeper = createOutputKeeper(10);
    keeper.add('stdout', '0123456789');
    expect(keeper.output()).toEqual({ text: '0123456789', complete: true });
    keeper.add('stderr', 'abc');
    keeper.add('stdout', 'X');
    expect(keeper.output()).toEqual({ text: '0123456789\nabc', complete: false });
  });
});
