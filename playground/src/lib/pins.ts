const PINS = "beavory.pins";
const keyOf = (agentId: string, threadId: string): string => JSON.stringify([agentId, threadId]);

/**
 * The chats this browser keeps at the top of their list. A server cannot change what it stores about a chat, other than
 * its name. A browser that blocks site data refuses `localStorage`; the pins then last until a reload.
 */
export function savedPins(otherwise: readonly string[] = []): readonly string[] {
  try { const saved: unknown = JSON.parse(localStorage.getItem(PINS) ?? "[]"); return Array.isArray(saved) ? saved : []; } catch { return otherwise; }
}
export const isPinned = (pins: readonly string[], agentId: string, threadId: string): boolean => pins.includes(keyOf(agentId, threadId));
/** Starts from what is saved, because another tab may have pinned one since. */
export function setPinned(now: readonly string[], agentId: string, threadId: string, pinned: boolean): readonly string[] {
  const key = keyOf(agentId, threadId), others = savedPins(now).filter(other => other !== key), next = pinned ? [...others, key] : others;
  try { localStorage.setItem(PINS, JSON.stringify(next)); } catch { /* See savedPins. */ }
  return next;
}
