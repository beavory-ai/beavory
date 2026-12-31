import { json, noContent, type EndpointRequest, type EndpointRouter } from "../endpoint.js";
import { threadDescriptor } from "../descriptors.js";
import { body, query, required, bad, ROUTE_PARAM, HTTP_STATUS, PAGE_QUERY_FIELDS } from "../protocol.js";
import type { ErrorView } from "../error-view.js";
import type { RuntimeRegistry } from "../../runtime/runtime-registry.js";
import type { SessionRegistry } from "../../runtime/session-registry.js";
import { controllerId, SESSION_PATH } from "./sessions.js";
import { readQuery } from "../access.js";

const THREADS_PATH = SESSION_PATH + "/threads";
export const THREAD_PATH = THREADS_PATH + "/:threadId";
const HISTORY_QUERY_FIELDS = [...PAGE_QUERY_FIELDS, "atCheckpointId"] as const;
const EXECUTION_QUERY_FIELDS = ["status", ...PAGE_QUERY_FIELDS] as const;
const PERMANENT_QUERY = "permanent";
export function registerThreads(app: EndpointRouter, runtimes: () => RuntimeRegistry, sessions: () => SessionRegistry, errors: ErrorView) {
  const get = (c: EndpointRequest, scope = c.scope) => sessions().get(controllerId(runtimes(), c), c.param(ROUTE_PARAM.SESSION_ID)!, scope);
  /** For GET routes: `?scope` filters the Session the Thread is read through, like the Session's own reads; `fields` are the route's other query parameters. */
  const read = async (c: EndpointRequest, fields?: readonly string[]) => {
    const { scope, query } = readQuery(c, fields);
    return { thread: required(await (await get(c, scope)).thread.get(c.param(ROUTE_PARAM.THREAD_ID)!)), query };
  };
  app.post(THREADS_PATH, async c => json(threadDescriptor(await (await get(c)).thread.create(
    await body(c, ["id", "title", "messages", "metadata"]))), HTTP_STATUS.CREATED));
  app.get(THREADS_PATH, async c => {
    const { scope, query: page } = readQuery(c, PAGE_QUERY_FIELDS);
    return json(await (await get(c, scope)).thread.list(page));
  });
  app.get(THREAD_PATH, async c => json(threadDescriptor((await read(c)).thread)));
  app.put(SESSION_PATH + "/thread", async c => {
    const { threadId } = await body(c, ["threadId"]);
    if (typeof threadId !== "string") bad("threadId is required");
    return json(threadDescriptor(await (await get(c)).thread.switch(threadId)));
  });
  app.patch(THREAD_PATH, async c => {
    const { title } = await body(c, ["title"]);
    if (typeof title !== "string") bad("title is required");
    await (await get(c)).thread.rename(title, { threadId: c.param(ROUTE_PARAM.THREAD_ID) }); return noContent();
  });
  app.post(THREAD_PATH + "/fork", async c => json(threadDescriptor(await (await get(c)).thread.fork({
    ...await body(c, ["id", "atCheckpointId", "atMessageId", "metadata"]), threadId: c.param(ROUTE_PARAM.THREAD_ID),
  })), HTTP_STATUS.CREATED));
  app.delete(THREAD_PATH, async c => {
    const { permanent } = query(c, [PERMANENT_QUERY]);
    if (permanent !== undefined && permanent !== "true" && permanent !== "false") bad("permanent must be true or false");
    const session = await get(c), threadId = c.param(ROUTE_PARAM.THREAD_ID);
    await (permanent === "true" ? session.thread.purge({ threadId }) : session.thread.delete({ threadId }));
    return noContent();
  });
  app.get(THREAD_PATH + "/snapshot", async c => json(await (await read(c)).thread.snapshot()));
  app.get(THREAD_PATH + "/history", async c => { const { thread, query } = await read(c, HISTORY_QUERY_FIELDS); return json(await thread.getHistory(query)); });
  app.get(THREAD_PATH + "/checkpoints", async c => { const { thread, query } = await read(c, PAGE_QUERY_FIELDS); return json(await thread.listCheckpoints(query)); });
  app.get(THREAD_PATH + "/checkpoints/:checkpointId", async c => json(required(await (await read(c)).thread.getCheckpoint(c.param(ROUTE_PARAM.CHECKPOINT_ID)!))));
  app.get(THREAD_PATH + "/streams/:streamId", async c => {
    const record = required(await (await read(c)).thread.getStream(c.param(ROUTE_PARAM.STREAM_ID)!));
    return json(errors.record(record));
  });
  app.get(THREAD_PATH + "/interrupts/:interruptId", async c => json(required(await (await read(c)).thread.getInterrupt(c.param(ROUTE_PARAM.INTERRUPT_ID)!))));
  for (const [path, operation] of [
    ["streams", "listStreams"], ["turns", "listTurns"], ["model-attempts", "listModelAttempts"],
    ["tool-executions", "listToolExecutions"], ["interrupts", "listInterrupts"],
  ] as const) app.get(THREAD_PATH + "/" + path, async c => {
    const { thread, query } = await read(c, EXECUTION_QUERY_FIELDS);
    const page = await thread[operation](query);
    return json({ ...page, items: page.items.map(record => "error" in record ? errors.record(record) : record) });
  });
}
