/**
 * Per-session serial queue.
 *
 * One chat is processed strictly in order (so a follow-up "确认" never races
 * the previous turn's write), while different chats run concurrently.
 */
const tails = new Map();

export function enqueue(key, fn) {
  const prev = tails.get(key) ?? Promise.resolve();
  const next = prev.then(
    () => fn(),
    () => fn(),
  );
  const tail = next.catch(() => {});
  tails.set(key, tail);
  tail.finally(() => {
    if (tails.get(key) === tail) tails.delete(key);
  });
  return next;
}

export function pendingCount() {
  return tails.size;
}
