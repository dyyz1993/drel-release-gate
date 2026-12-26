function access(values: Map<string, unknown>) {
  return {
    get: async (key: string) => values.get(key),
    put: async (key: string, value: unknown) => {
      values.set(key, value);
    },
    delete: async (key: string) => values.delete(key),
  };
}

// A transaction sees the last commit, and publishes its changes only on success.
export function makeState() {
  const values = new Map<string, unknown>();
  let queue = Promise.resolve();
  const storage = {
    ...access(values),
    transaction<T>(callback: (txn: ReturnType<typeof access>) => Promise<T>) {
      const result = queue.then(async () => {
        const snapshot = new Map(values);
        const response = await callback(access(snapshot));
        values.clear();
        for (const [key, value] of snapshot) values.set(key, value);
        return response;
      });
      queue = result.then(() => {}, () => {});
      return result;
    },
  };
  return { state: { storage } as unknown as DurableObjectState, values };
}
