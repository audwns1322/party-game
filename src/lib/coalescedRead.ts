/**
 * Share overlapping snapshot requests across heartbeat, Realtime and polling.
 * Mutating commands can request a new read after the one already in flight.
 */
export function createCoalescedRead<T>(read: () => Promise<T>) {
  let active: Promise<T> | null = null;
  return async (requireFresh = false): Promise<T> => {
    if (active) {
      const previous = active;
      try {
        const result = await previous;
        if (!requireFresh) return result;
      } catch (error) {
        if (!requireFresh) throw error;
      }
      if (active === previous) active = null;
    }
    if (active) return active;
    const task = Promise.resolve().then(read);
    active = task;
    try { return await task; }
    finally { if (active === task) active = null; }
  };
}
