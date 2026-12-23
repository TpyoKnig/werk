import {invokeCapability} from '@n8n-werk/protocol/host-api/capabilities';
import {
  type InvokeArgs,
  type InvokeName,
  type InvokeResult,
  invokes,
} from '@n8n-werk/protocol/host-api/ipc';

export type Handlers = {
  [K in InvokeName]: (
    ...args: InvokeArgs<K>
  ) => InvokeResult<K> | Promise<InvokeResult<K>>;
};

/**
 * Expected when a client holds a stale project id (e.g. after deletion or cross-window/account sync):
 * callers already ignore the rejection, so `Dispatcher` does not report it as an exception to telemetry.
 */
export class ProjectNotFoundError extends Error {
  constructor(message = 'Project not found.') {
    super(message);
    this.name = 'ProjectNotFoundError';
  }
}

/** Calls whose failures aren't reported: the report's install ID and time would link a sign-up to someone's usage. */
const UNREPORTED_CALLS = new Set<string>(['requestInterview']);

export interface DispatchOptions {
  /** A client on another machine: `local-only` calls are refused. */
  remote?: boolean;
}

/**
 * Serves calls of the host API contract, whatever carries them (Electron IPC, an in-memory client in tests, later a
 * WebSocket). Arguments are parsed against the contract before the handler runs. `handlers` is read on every call, so
 * the table can be swapped (the dev build does when it changes data folder).
 */
export class Dispatcher {
  constructor(
    private readonly handlers: () => Handlers,
    private readonly onError?: (name: string, error: unknown) => void,
  ) {}

  /** Whether `name` is a call in the contract. */
  static has(name: string): name is InvokeName {
    return Object.hasOwn(invokes, name);
  }

  async call(
    name: string,
    raw: readonly unknown[],
    {remote = false}: DispatchOptions = {},
  ): Promise<unknown> {
    try {
      return await this.callSync(name, raw, {remote});
    } catch (err) {
      if (!(err instanceof ProjectNotFoundError) && !UNREPORTED_CALLS.has(name))
        this.onError?.(name, err);
      throw err;
    }
  }

  /** As `call`, but returns what the handler returns, so a synchronous handler's errors throw here. */
  callSync(
    name: string,
    raw: readonly unknown[],
    {remote = false}: DispatchOptions = {},
  ): unknown {
    if (!Dispatcher.has(name)) throw new Error(`Unknown call: ${name}.`);
    if (remote && invokeCapability(name) === 'local-only')
      throw new Error(`${name} only works on the computer running the host.`);
    const parsed = invokes[name].args.safeParse(raw);
    if (!parsed.success)
      throw new Error(parsed.error.issues[0]?.message ?? 'Invalid input.');
    const handler = this.handlers()[name] as (...args: unknown[]) => unknown;

    return handler(...parsed.data);
  }
}
