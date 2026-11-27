// Keep the same id across retries of identical content when the first outcome is unknown.
export function supportMessageId(pending, requestId, text, photos, randomUUID = () => globalThis.crypto?.randomUUID?.()) {
  const signature = JSON.stringify([text.trim(), photos]);
  const existing = pending[requestId];
  if (existing?.signature === signature) return existing.id;
  const id = randomUUID();
  if (!id) return null;
  pending[requestId] = { id, signature };
  return id;
}

export function forgetSupportMessageId(pending, requestId, id) {
  if (pending[requestId]?.id === id) delete pending[requestId];
}
