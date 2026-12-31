import type { Agent } from "../agent.js";
import type { Controller } from "../controller.js";
import { Thread, type AgentThread } from "../thread.js";
import { thread as threadHooks } from "../events/type.js";
import type { AnyEvent } from "../events/definition.js";
import { fail } from "../errors.js";
import { immutable } from "../helpers/json.js";
import { matchesScope } from "./scope.js";
import { canonicalJson } from "./commit.js";
import { countHook } from "../engine/hooks.js";
import { ThreadService, type CreateThreadOptions } from "./threads.js";
import { ForkService, type ForkOptions } from "./fork.js";
import type { PageOptions, StateQuery, ThreadInfo } from "./schema.js";
import type { PluginStateDefinition } from "./plugin-state.js";
import type { SessionHookHandle } from "../plugins/context.js";

// A fork copies the source's messages and instructions, so its preparation may only set these.
const FORK_PREPARE_KEYS = ["id", "scope", "metadata"];
/** Keys only a new Thread takes: a fork drops them from `thread.prepare`, so a create-time default does not break forks. */
const CREATE_ONLY_KEYS = ["title", "instructions", "messages"];

/** Runs `thread.prepare`, which may not change the scope or a supplied id. */
async function dispatchPrepare(
  controller: Controller,
  options: CreateThreadOptions,
  id: string | undefined,
  session?: SessionHookHandle,
): Promise<CreateThreadOptions> {
  const prepared = await controller.hooks.dispatch(
    threadHooks.prepare,
    options,
    {
      session,
      sessionId: session?.id,
      controllerId: controller.id,
      agentId: controller.agent.id,
      scope: options.scope,
    },
  );
  if (
    canonicalJson(prepared.scope ?? {}) !== canonicalJson(options.scope ?? {})
  )
    fail("ThreadScopeMismatch", "Thread preparation cannot change scope");
  if (id !== undefined && prepared.id !== undefined && prepared.id !== id)
    fail(
      "InvalidConfiguration",
      "Thread preparation cannot change a supplied id",
    );
  return prepared;
}

function dispatchStarted(controller: Controller, info: ThreadInfo) {
  return controller.hooks.dispatch(threadHooks.started, info, {
    controllerId: controller.id,
    agentId: controller.agent.id,
    threadId: info.id,
    scope: info.scope,
  });
}

export async function prepareThread(
  controller: Controller,
  options: CreateThreadOptions = {},
  reservedId?: string,
  session?: SessionHookHandle,
): Promise<ThreadInfo> {
  controller.requireReady();
  const id = reservedId ?? options.id;
  // A direct call reserves its Thread: an abort from one of these hooks cannot wait for the admission the hook delays.
  const counted = <T>(event: AnyEvent, dispatch: () => Promise<T>) =>
    reservedId && controller.hooks.handles(event) ? countHook(controller.agent.hooksRunning, reservedId, dispatch) : dispatch();
  const prepared = await counted(threadHooks.prepare, () => dispatchPrepare(controller, options, id, session));
  const info = await new ThreadService(controller.backend).create({
    ...prepared,
    ...(id !== undefined ? { id } : {}),
  }, { agentId: controller.agent.id });
  if (!session)
    await counted(threadHooks.started, () => dispatchStarted(controller, info));
  return info;
}

export async function createThread<A extends Agent<any, any, any>>(
  controller: Controller<A>,
  options: CreateThreadOptions = {},
  session?: SessionHookHandle,
): Promise<AgentThread<A>> {
  return Thread.create(
    controller,
    await prepareThread(controller, options, undefined, session),
  );
}

export async function getThread<A extends Agent<any, any, any>>(
  controller: Controller<A>,
  id: string,
  query: StateQuery = {},
): Promise<AgentThread<A> | null> {
  controller.requireReady();
  const info = await controller.queries.getThread(id, query);
  return info ? Thread.create(controller, info) : null;
}

export function listThreads(
  controller: Controller,
  query: StateQuery & PageOptions = {},
) {
  controller.requireReady();
  return controller.queries.listThreads({ ...query, agentId: controller.agent.id });
}

export async function deleteThread(
  controller: Controller,
  id: string,
  query: StateQuery = {},
  session?: SessionHookHandle,
): Promise<void> {
  controller.requireReady();
  query = immutable(query);
  const context = {
    ...(await threadContext(controller, id, query)),
    session,
    sessionId: session?.id,
  };
  await controller.hooks.authorize(
    threadHooks.beforeDelete,
    immutable({ threadId: id, permanent: false }),
    context,
  );
  controller.requireReady();
  await new ThreadService(controller.backend).delete(id, query);
  if (!session)
    await controller.hooks.dispatch(
      threadHooks.deleted,
      { threadId: id, permanent: false },
      context,
    );
}

export async function purgeThread(
  controller: Controller,
  id: string,
  query: StateQuery = {},
  session?: SessionHookHandle,
): Promise<void> {
  controller.requireReady();
  query = immutable(query);
  const info = await controller.backend.threads.get(id, {
    includeDeleted: true,
  });
  if (!info || !matchesScope(info.scope, query.scope))
    fail("ThreadNotFound", "Thread does not match query");
  const context = {
    session,
    sessionId: session?.id,
    controllerId: controller.id,
    agentId: controller.agent.id,
    threadId: id,
    scope: info.scope,
    thread: Thread.create(controller, info),
  };
  const payload = immutable({ threadId: id, permanent: true });
  await controller.hooks.authorize(threadHooks.beforeDelete, payload, context);
  controller.requireReady();
  await new ThreadService(controller.backend).purge(id, query);
  if (!session)
    await controller.hooks.dispatch(threadHooks.deleted, payload, context);
}

export async function renameThread(
  controller: Controller,
  id: string,
  title: string,
  query: StateQuery = {},
  session?: SessionHookHandle,
): Promise<void> {
  controller.requireReady();
  query = immutable(query);
  const context = {
    ...(await threadContext(controller, id, query)),
    session,
    sessionId: session?.id,
  };
  const payload = immutable({ threadId: id, title });
  await controller.hooks.authorize(threadHooks.beforeRename, payload, context);
  controller.requireReady();
  await new ThreadService(controller.backend).rename(id, title, query);
  if (!session)
    await controller.hooks.dispatch(threadHooks.renamed, payload, context);
}

export async function forkThread<A extends Agent<any, any, any>>(
  controller: Controller<A>,
  id: string,
  options: ForkOptions & StateQuery = {},
  session?: SessionHookHandle,
): Promise<AgentThread<A>> {
  controller.requireReady();
  options = immutable(options);
  const context = {
    ...(await threadContext(controller, id, options)),
    session,
    sessionId: session?.id,
  };
  const { scope: _scope, ...forkOptions } = options;
  await controller.hooks.authorize(
    threadHooks.beforeFork,
    immutable({ threadId: id, options: forkOptions }),
    context,
  );
  controller.requireReady();
  const prepared = await dispatchPrepare(
    controller,
    {
      ...(options.id !== undefined ? { id: options.id } : {}),
      scope: context.scope,
      ...(options.metadata ? { metadata: options.metadata } : {}),
    },
    options.id,
    session,
  );
  if (Object.keys(prepared).some((key) => !FORK_PREPARE_KEYS.includes(key) && !CREATE_ONLY_KEYS.includes(key)))
    fail(
      "InvalidConfiguration",
      "Fork preparation accepts id, scope and metadata only",
    );
  controller.requireReady();
  const defs = controller.hooks
    .registrations()
    .filter((r) => r.kind === "state")
    .map((r) => r.value as PluginStateDefinition<any>);
  // Like prepareThread, a supplied id wins; the prepared metadata replaces the supplied one.
  const info = await new ForkService(controller.backend, defs, controller.agent.id).fork(id, {
    ...options,
    id: options.id ?? prepared.id,
    metadata: prepared.metadata,
  });
  if (!session) {
    await dispatchStarted(controller, info);
    await controller.hooks.dispatch(
      threadHooks.forked,
      { threadId: id, forkedThreadId: info.id },
      context,
    );
  }
  return Thread.create(controller, info);
}

async function threadContext(
  controller: Controller,
  id: string,
  query: StateQuery,
) {
  const info = await controller.queries.requireThread(id, query);
  return {
    controllerId: controller.id,
    agentId: controller.agent.id,
    threadId: id,
    scope: info.scope,
    thread: Thread.create(controller, info),
  };
}
