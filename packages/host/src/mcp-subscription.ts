import type {McpService} from '@n8n-werk/mcp';

import type {JsonDoc} from './data/json-doc';

export type Connection = NonNullable<ReturnType<McpService['eventConnection']>>;
type Stream = Awaited<
  ReturnType<NonNullable<Connection['events']>['subscribe']>
>;
type Push = Stream extends AsyncIterable<infer E> ? E : never;

// Snapshots fill only free slots. Live pushes must instead reject the whole
// checkpoint and reconnect from the last durable cursor when full.
export const INBOX_LIMIT = 500;
export class InboxFull extends Error {}

export function checkpoint<T extends {pending: unknown[]; seen: string[]}>(
  next: T,
) {
  if (next.pending.length > INBOX_LIMIT)
    throw new InboxFull('Event inbox full');
  if (next.seen.length > INBOX_LIMIT) next.seen = next.seen.slice(-INBOX_LIMIT);

  return next;
}

// All subscriptions sharing a document serialize read-modify-write. Publish
// changes only after persistence, retaining object identity for live follows.
export class SubscriptionStore<T> {
  saved!: T;
  writes = Promise.resolve();
  constructor(
    private doc: JsonDoc<T>,
    private changed?: () => void,
  ) {}
  async load() {
    this.saved = await this.doc.read();
  }
  write(change: (rows: T) => T, commit?: () => void) {
    const task = this.writes.then(async () => {
      const next = change(this.saved);
      await this.doc.write(next);
      if (commit) commit();
      else this.saved = next;
      this.changed?.();
    });

    this.writes = task.catch(() =>
      console.warn('[mcp] Could not save subscription:', this.doc.name),
    );

    return task;
  }
}

/** One ordered stream. Consumers own authorization, recovery and delivery. */
export class PushSubscription {
  client: Connection['client'];
  readonly abort = new AbortController();
  stream?: Stream;
  since = Date.now();
  private tail = Promise.resolve();
  retry?: NodeJS.Timeout;
  constructor(
    private current: () => boolean,
    private fail: (err: unknown) => void,
  ) {}

  stop() {
    clearTimeout(this.retry);
    this.abort.abort();
    void this.stream?.cancel().catch(() => {});
    this.stream = undefined;
  }
  reconnect(delay: number, run: () => void) {
    this.stop();
    this.retry = setTimeout(run, delay).unref();
  }
  queue(work: () => Promise<void>) {
    this.tail = this.tail
      .then(() => {
        if (this.current()) return work();
      })
      .catch(this.fail);

    return this.tail;
  }
  readonly read = async (
    name: string,
    args: Record<string, unknown>,
    _meta?: Record<string, string>,
  ) => {
    if (!this.current() || !this.client)
      throw new Error('Subscription stopped.');
    const page = await this.client.callTool(
      {name, arguments: args, _meta},
      {signal: this.abort.signal},
    );

    if (page.isError || !this.current()) throw new Error('Read failed.');

    return page.structuredContent;
  };
  async open(
    conn: Connection,
    input: {event: string; arguments: Record<string, unknown>},
    cursor: string | null,
    onGap: (cursor: string | null) => Promise<void>,
    refreshOnResume = false,
  ) {
    // SDK 2.6 retains argument identity on reopen. Never share it across streams.
    const args = {...input.arguments};
    let gap = false;

    const refresh = () => {
      this.since = Date.now();

      // The first active frame may arrive before subscribe resolves.
      const stream = this.stream;
      if (!stream) gap = true;
      // The SDK advances its safe cursor after notifying us of the gap.
      else void this.queue(() => onGap(stream.cursor));
    };

    const stream = await conn.events!.subscribe({
      name: input.event,
      arguments: args,
      delivery: 'push',
      cursor,
      onGap: refresh,
    });

    if (!this.current()) {
      await stream.cancel();
      throw new Error('Subscription stopped.');
    }

    this.stream = stream;
    this.since = Date.now();

    const active = (name: string, inputArgs: unknown) => {
      if (name !== input.event || inputArgs !== args) return;
      if (refreshOnResume) refresh();
      else this.since = Date.now();
    };

    conn.active?.add(active);
    this.abort.signal.addEventListener(
      'abort',
      () => conn.active?.delete(active),
      {once: true},
    );

    return {cursor: stream.cursor, gap};
  }
  async consume(accept: (event: Push) => Promise<void>) {
    if (!this.stream) return;

    for await (const event of this.stream) {
      if (!this.current()) break;
      await this.queue(() => accept(event));
    }
  }
}
