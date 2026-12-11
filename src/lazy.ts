/** Run `fn` once and share the result; a rejected promise is NOT cached, so the next call tries again. */
export function lazyRetry<T>(fn: () => Promise<T>): () => Promise<T> {
  let p: Promise<T> | undefined;
  return () => {
    if (!p) {
      const mine = (p = fn());
      mine.catch(() => { if (p === mine) p = undefined; });
    }
    return p;
  };
}
