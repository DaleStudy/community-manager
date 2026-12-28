export function memory() {
  const data = new Map();
  return {
    get: (key: string) => structuredClone(data.get(key)),
    put: (key: string, value: unknown) => data.set(key, structuredClone(value)),
    delete: (key: string) => data.delete(key),
    list: ({ prefix = "", end = "" } = {}) =>
      [...data.entries()].filter(([key]) => key.startsWith(prefix) && (!end || key < end)).reverse(),
  } as SyncKvStorage;
}
