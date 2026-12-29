/** The address of the page: `/agents/<agent>` for a new chat, `/agents/<agent>/chats/<thread>` for a stored one, `/tools` for the tools. */
export interface Route { agentId: string | null; threadId: string | null; page?: "tools" }

const AGENTS = "agents", CHATS = "chats", TOOLS = "tools";

export function parseRoute(pathname: string): Route {
  const [first, agentId, chats, threadId] = pathname.split("/").filter(Boolean).map(decode);
  if (first === TOOLS) return { agentId: null, threadId: null, page: TOOLS };
  if (first !== AGENTS || !agentId) return { agentId: null, threadId: null };
  return { agentId, threadId: chats === CHATS && threadId ? threadId : null };
}
export function routePath({ agentId, threadId, page }: Route): string {
  if (page) return `/${page}`;
  if (agentId === null) return "/";
  return `/${AGENTS}/${encodeURIComponent(agentId)}` + (threadId === null ? "" : `/${CHATS}/${encodeURIComponent(threadId)}`);
}
/** A half-written `%` in the address is not worth an error page. */
function decode(segment: string): string { try { return decodeURIComponent(segment); } catch { return segment; } }
