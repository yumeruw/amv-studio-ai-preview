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

  return {
    invalidate,
    publish,
    read(force = false): Promise<T> {
      if (current) return current;
      if (!force && cached && Date.now() < cached.expires) return Promise.resolve(cached.value);
      cached = undefined;
      const started = revision;
      current = Promise.resolve().then(load).then((value) => {
        if (revision === started) cached = { value, expires: Date.now() + ttlMs };
        return value;
      }).finally(() => {
        if (revision === started) current = undefined;
      });
      return current;
    },
  };
}
