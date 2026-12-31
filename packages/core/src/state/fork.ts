import { fail, requireId } from "../errors.js";
import { randomIds, type JsonObject } from "../helpers/json.js";
import type { StorageBackend } from "./storage-ports.js";
import type {
  Checkpoint,
  CheckpointInfo,
  StateQuery,
  ThreadInfo,
} from "./schema.js";
import { StateQueries, checkpointSafety } from "./queries.js";
import { ThreadService } from "./threads.js";
import {
  parseState,
  PluginStateAccess,
  type PluginStateDefinition,
} from "./plugin-state.js";

const CHECKPOINT_PAGE_LIMIT = 200;

export interface ForkOptions {
  id?: string;
  atCheckpointId?: string;
  atMessageId?: string;
  metadata?: JsonObject;
}
export class ForkService {
  constructor(
    private readonly backend: StorageBackend,
    private readonly definitions: readonly PluginStateDefinition<any>[] = [],
    private readonly agentId?: string,
  ) { }
  async fork(
    sourceId: string,
    options: ForkOptions & StateQuery = {},
  ): Promise<ThreadInfo> {
    const queries = new StateQueries(this.backend),
      source = await queries.requireThread(sourceId, options);
    if (options.atCheckpointId && options.atMessageId)
      fail("InvalidConfiguration", "Fork selectors are mutually exclusive");
    let cp = options.atMessageId
      ? await this.firstEndingWith(sourceId, options.atMessageId, options)
      : options.atCheckpointId
        ? await queries.getCheckpoint(sourceId, options.atCheckpointId, options)
        : await queries.snapshot(sourceId, options);
    if (!cp) fail("CheckpointNotFound", "No exact fork checkpoint");
    if (!checkpointSafety(cp).forkable)
      fail("UnsafeForkPoint", "Fork prefix contains unresolved tool calls");
    const targetId = requireId(
      options.id ?? randomIds.next("thread"),
      "thread id",
    );
    const states = cp.state.pluginStates
      .filter((s) => s.ownerType === "thread")
      .map((s) => {
        const definition = this.definitions.find(
          (d) => d.pluginId === s.pluginId && d.namespace === s.namespace,
        );
        if (definition?.fork === "reset")
          return {
            ...s,
            data: parseState(definition, definition.initial),
            version: definition.version,
            revision: 0,
          };
        if (typeof definition?.fork === "function") {
          // The function gets the source value as the definition reads it: migrated and parsed.
          const current = new PluginStateAccess(
            [definition],
            { type: "thread", id: s.ownerId },
            [s],
          ).get(definition);
          return {
            ...s,
            data: parseState(
              definition,
              definition.fork(current, {
                sourceThreadId: sourceId,
                targetThreadId: targetId,
              }),
            ),
            version: definition.version,
            revision: 0,
          };
        }
        return { ...s, revision: 0 };
      });
    return new ThreadService(this.backend).create(
      {
        id: targetId,
        scope: source.scope,
        instructions: cp.state.instructions ?? undefined,
        messages: cp.state.messages,
        metadata: { ...cp.state.metadata, ...options.metadata },
      },
      {
        agentId: this.agentId ?? source.agentId ?? undefined,
        pluginStates: states,
        lineage: { parentThreadId: sourceId, sourceCheckpointId: cp.id },
      },
    );
  }

  /**
   * Oldest checkpoint whose last message is `messageId`. Messages are only appended, so "ends at or after
   * the message" flips once across revisions: binary search it with one history row per probe.
   */
  private async firstEndingWith(
    threadId: string,
    messageId: string,
    query: StateQuery,
  ): Promise<Checkpoint | null> {
    const infos: CheckpointInfo[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.backend.checkpoints.page(threadId, {
        cursor,
        limit: CHECKPOINT_PAGE_LIMIT,
      });
      infos.push(...page.items);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    infos.sort((a, b) => a.revision - b.revision);
    // History pages step back from the newest message: collect ids from the end down to `messageId`.
    const atOrAfter = new Set<string>();
    cursor = undefined;
    do {
      const page = await this.backend.checkpoints.history(
        threadId,
        { cursor, limit: CHECKPOINT_PAGE_LIMIT },
        { scope: query.scope },
      );
      for (const message of [...page.items].reverse()) {
        atOrAfter.add(message.id);
        if (message.id === messageId) break;
      }
      cursor = page.nextCursor ?? undefined;
    } while (!atOrAfter.has(messageId) && cursor);
    if (!atOrAfter.has(messageId)) return null;
    const last = async (info: CheckpointInfo) => (await this.backend.checkpoints.history(
      threadId,
      { atCheckpointId: info.id, limit: 1 },
      { scope: query.scope },
    )).items[0]?.id;
    let low = 0, high = infos.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      const id = await last(infos[middle]!);
      if (id !== undefined && atOrAfter.has(id)) high = middle;
      else low = middle + 1;
    }
    return low < infos.length && await last(infos[low]!) === messageId
      ? this.backend.checkpoints.get(infos[low]!.id)
      : null;
  }
}
