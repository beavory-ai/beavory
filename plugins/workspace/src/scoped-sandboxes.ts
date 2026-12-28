import type { Scope } from "@beavory/core";
import type { Sandbox } from "@beavory/sandbox";
import { invalidConfiguration } from "./errors.js";
import { validateSandbox } from "./workspace.js";

/** Returns a new sandbox for the user, project or other owner a Session's scope names; the plugin closes it. */
export type SandboxForScope = (request: { readonly scope: Scope }) => Sandbox;

interface Opened {
  readonly sandbox: Sandbox;
  /** The Sessions, and the executions without one, that hold it open. */
  readonly holders: Set<string>;
}

// The object is of no use anymore, such as after its machine was removed: the next call asks for a new one.
const LOST_CODES = new Set(["SandboxUnavailable", "SandboxClosed"]);

function isLost(error: unknown): boolean {
  const { code, cause } = (error ?? {}) as { code?: string; cause?: unknown };
  return LOST_CODES.has(code ?? "") || (cause !== undefined && isLost(cause));
}

/** Reading a field the scope lacks throws: `String(scope.userId)` would name one sandbox "undefined" for everyone. */
function strictScope(scope: Scope): Scope {
  return new Proxy(scope, {
    get(target, field) {
      if (typeof field === "string" && !(field in target) && field !== "toJSON")
        invalidConfiguration(`The scope of this Session has no ${field}, so its sandbox is unknown. Set it when the Session is created, such as with server.auth.scope`);
      return Reflect.get(target, field);
    },
  });
}

/** One sandbox per scope, opened by its first tool call and closed with the last Session that used it. */
export class ScopedSandboxes {
  readonly #create: SandboxForScope;
  readonly #calls = new Map<string, { holder: string; scope: Scope }>();
  readonly #opened = new Map<string, Opened>();
  readonly #keys = new Map<string, string>();

  constructor(create: SandboxForScope) {
    this.#create = create;
  }

  /** Tool contexts carry no scope, so `tool.start` records whose call it is. */
  claim(toolExecutionId: string, holder: string, scope: Scope): void {
    this.#calls.set(toolExecutionId, { holder, scope });
  }

  async use<Result>(toolExecutionId: string, signal: AbortSignal | undefined, work: (sandbox: Sandbox) => Promise<Result>): Promise<Result> {
    const call = this.#calls.get(toolExecutionId);
    this.#calls.delete(toolExecutionId);
    if (!call) invalidConfiguration("A sandbox per scope needs the tools of WorkspacePlugin");
    const { holder, scope } = call;
    const key = JSON.stringify(Object.entries(scope).sort(([left], [right]) => left < right ? -1 : 1));
    let opened = this.#opened.get(key);
    if (!opened) {
      const sandbox = this.#create({ scope: strictScope(scope) });
      validateSandbox(sandbox);
      this.#opened.set(key, opened = { sandbox, holders: new Set() });
    }
    opened.holders.add(holder);
    this.#keys.set(holder, key);
    const { sandbox } = opened;
    try {
      await untilAborted(sandbox.start(), signal);
      return await work(sandbox);
    } catch (error) {
      if (isLost(error) && this.#opened.get(key) === opened) {
        this.#opened.delete(key);
        await sandbox.close().catch(() => { });
      }
      throw error;
    }
  }

  /** For a call that recovery asks about: the sandbox closes again unless a Session holds it too. */
  async useOnce<Result>(toolExecutionId: string, scope: Scope, work: (sandbox: Sandbox) => Promise<Result>): Promise<Result> {
    this.claim(toolExecutionId, toolExecutionId, scope);
    try {
      return await this.use(toolExecutionId, undefined, work);
    } finally {
      await this.release(toolExecutionId);
    }
  }

  async release(holder: string): Promise<void> {
    for (const [id, call] of this.#calls) if (call.holder === holder) this.#calls.delete(id);
    const key = this.#keys.get(holder);
    if (key === undefined) return;
    this.#keys.delete(holder);
    const opened = this.#opened.get(key);
    if (!opened?.holders.delete(holder) || opened.holders.size) return;
    this.#opened.delete(key);
    await opened.sandbox.close();
  }

  async dispose(): Promise<void> {
    await Promise.all([...this.#keys.keys()].map((holder) => this.release(holder)));
  }
}

/** A start can wait long for its image or for a free place; nothing ran yet, so a cancelled call need not. */
async function untilAborted(work: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  signal?.throwIfAborted();
  const aborted = Promise.withResolvers<never>();
  const abort = () => aborted.reject(signal!.reason);
  signal?.addEventListener("abort", abort, { once: true });
  try {
    await Promise.race([work, aborted.promise]);
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}
