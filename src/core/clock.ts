export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

/** A clock for tests. `advance` moves it forward. */
export function fixedClock(start: string | Date = '2026-12-19T12:00:00.000Z'): Clock & { advance(ms: number): void; set(d: string | Date): void } {
  let current = new Date(start).getTime();
  return {
    now: () => new Date(current),
    advance(ms: number) {
      current += ms;
    },
    set(d: string | Date) {
      current = new Date(d).getTime();
    },
  };
}
