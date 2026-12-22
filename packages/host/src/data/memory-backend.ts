import type {Batch, DataBackend} from './backend';
import {RevConflict} from './record';

/**
 * Keeps records in memory only, copying them in and out as a database would. Tests use it, and it's the reference the
 * other backends' contract suite is checked against.
 */
export class MemoryBackend implements DataBackend {
  private readonly kinds = new Map<string, Map<string, unknown>>();
  private readonly versions = new Map<string, number>();
  private versionCounter = 0;
  private epochCounter = 0;
  /** How many writes it took, for tests that check a change saves once. */
  writes = 0;

  constructor(seed: Readonly<Record<string, readonly {id: string}[]>> = {}) {
    for (const [kind, rows] of Object.entries(seed))
      this.kinds.set(kind, new Map(rows.map(r => [r.id, structuredClone(r)])));
  }

  async load(kind: string): Promise<unknown[]> {
    return [...(this.kinds.get(kind)?.values() ?? [])].map(r =>
      structuredClone(r),
    );
  }

  async collectionVersion(kind: string): Promise<number> {
    return this.versions.get(kind) ?? 0;
  }

  async nextEpoch(): Promise<string> {
    return String(++this.epochCounter);
  }

  async write(batch: Batch): Promise<void> {
    this.writes++;

    // Validate every expected revision before mutating anything so a failed batch leaves storage unchanged.
    for (const [kind, write] of Object.entries(batch)) {
      if (!write.expectedRev) continue;
      const rows = this.kinds.get(kind);

      for (const [id, expected] of Object.entries(write.expectedRev)) {
        const current = rows?.get(id) as {rev?: number} | undefined;
        const actual = current ? (current.rev ?? 0) : null;
        if (actual !== expected)
          throw new RevConflict(kind, id, expected, actual);
      }
    }

    for (const [kind, write] of Object.entries(batch)) {
      const rows = this.kinds.get(kind) ?? new Map<string, unknown>();
      for (const id of write.delete) rows.delete(id);

      for (const row of write.put)
        rows.set((row as {id: string}).id, structuredClone(row));

      if (write.order) {
        const ordered = new Map<string, unknown>();

        for (const id of write.order) {
          const row = rows.get(id);
          if (row !== undefined) ordered.set(id, row);
        }

        for (const [id, row] of rows) {
          if (!ordered.has(id)) ordered.set(id, row);
        }

        this.kinds.set(kind, ordered);
      } else this.kinds.set(kind, rows);

      this.versions.set(kind, ++this.versionCounter);
    }
  }

  flush(): Promise<void> {
    return Promise.resolve();
  }
}
