// Per-user update queues (long-poll style) + the ids each user may refer back to.
// A worker only ever receives its own owner's updates.

export function createQueues({ maxQueue = 200, idTtlMs = 6 * 3600_000 } = {}) {
  const users = new Map(); // id -> { seq, items: [{update_id, update}], waiters: [], callbacks: Map, files: Map }

  const slot = (id) => {
    let u = users.get(id);
    if (!u) {
      u = { seq: 0, items: [], waiters: [], callbacks: new Map(), files: new Map() };
      users.set(id, u);
    }
    return u;
  };
  const prune = (map, now) => { for (const [k, t] of map) if (now - t > idTtlMs) map.delete(k); };

  return {
    /** Queue an update for one user; the worker sees its own update_id sequence. */
    push(id, update, { callbackId = null, fileIds = [] } = {}, now = Date.now()) {
      const u = slot(id);
      if (callbackId) u.callbacks.set(String(callbackId), now);
      for (const f of fileIds) u.files.set(String(f), now);
      prune(u.callbacks, now); prune(u.files, now);
      // update_id keeps rising across gateway restarts (time based), so a worker that still holds
      // an offset from before the restart never skips new updates.
      u.seq = Math.max(u.seq + 1, now);
      u.items.push({ ...update, update_id: u.seq });
      if (u.items.length > maxQueue) u.items.splice(0, u.items.length - maxQueue);
      for (const w of u.waiters.splice(0)) w();
    },
    /** Updates with update_id >= offset; waits up to timeoutMs when empty. */
    async take(id, offset, timeoutMs) {
      const u = slot(id);
      u.items = u.items.filter((x) => x.update_id >= offset);
      if (!u.items.length && timeoutMs > 0) {
        await new Promise((resolve) => {
          const t = setTimeout(done, timeoutMs);
          function done() { clearTimeout(t); resolve(); }
          u.waiters.push(done);
        });
      }
      return u.items.filter((x) => x.update_id >= offset).slice(0, 100);
    },
    ownsCallback: (id, cq) => slot(id).callbacks.has(String(cq)),
    ownsFile: (id, f) => slot(id).files.has(String(f)),
    /** A photo the worker uploaded earlier and now re-sends by file_id. */
    rememberFile: (id, f, now = Date.now()) => slot(id).files.set(String(f), now),
    drop(id) { const u = users.get(id); if (u) for (const w of u.waiters.splice(0)) w(); users.delete(id); },
  };
}
