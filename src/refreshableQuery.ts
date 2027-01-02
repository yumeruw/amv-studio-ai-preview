export function createRefreshableQuery<T>(load: () => Promise<T>, ttlMs: number) {
  let revision = 0;
  let cached: { value: T; expires: number } | undefined;
  let current: Promise<T> | undefined;

  const invalidate = () => {
    revision++;
    cached = undefined;
    current = undefined;
  };
  const publish = (value: T) => {
    invalidate();
    cached = { value, expires: Date.now() + ttlMs };
  };
  const peek = () => cached && Date.now() < cached.expires ? cached.value : undefined;

  return {
    invalidate,
    publish,
    peek,
    pending: () => current,
    read(force = false): Promise<T> {
      if (current) return current;
      if (!force && cached && Date.now() < cached.expires) return Promise.resolve(cached.value);
      cached = undefined;
      const started = revision;
      current = Promise.resolve().then(load).then((value) => {
        if (revision === started) cached = { value, expires: Date.now() + ttlMs };
        // A newer publication wins even for subscribers to a previous request.
        return revision === started ? value : peek() ?? value;
      }, (error) => {
        if (revision !== started && cached && Date.now() < cached.expires) return cached.value;
        throw error;
      }).finally(() => {
        if (revision === started) current = undefined;
      });
      return current;
    },
  };
}
