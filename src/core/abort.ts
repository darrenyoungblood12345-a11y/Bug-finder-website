/**
 * The result of `work`, or `reason()` as a rejection as soon as `signal` aborts. The work itself
 * is not stopped, only no longer waited for: whatever it still ends in is dropped.
 */
export function orAborted<T>(work: Promise<T>, signal: AbortSignal, reason: () => Error): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(reason());
    // Removed again afterwards: the signal may live as long as the process.
    const done = () => signal.removeEventListener('abort', stop);
    work.then(
      (value) => {
        done();
        resolve(value);
      },
      (error: unknown) => {
        done();
        reject(error as Error);
      },
    );
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  });
}
