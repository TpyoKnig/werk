import {JsonDoc} from '../data/json-doc';
import type {DocumentStore} from '../data/storage';

export interface PendingDelete {
  boxId: string;
  /** The workspace whose machine it was; absent for a thread's own box. */
  workspaceId?: string;
}

const same = (a: PendingDelete, b: PendingDelete) =>
  a.boxId === b.boxId && a.workspaceId === b.workspaceId;

/**
 * Boxes that are to be deleted and aren't yet, kept so that a delete that failed, or that a quit cut off, can be tried
 * again. One document, changed one write at a time.
 * ponytail: two hosts sharing a database could drop each other's entry; give it a table if that happens.
 */
export class PendingDeletes {
  private readonly doc: JsonDoc<PendingDelete[]>;
  private last: Promise<void> = Promise.resolve();

  constructor(documents: DocumentStore) {
    this.doc = new JsonDoc(documents, 'cloud/pending-deletes.json', []);
  }

  async list(): Promise<PendingDelete[]> {
    await this.last;

    return this.doc.read();
  }

  add(entry: PendingDelete): Promise<void> {
    return this.change(all =>
      all.some(e => same(e, entry)) ? all : [...all, entry],
    );
  }

  remove(entry: PendingDelete): Promise<void> {
    return this.change(all => all.filter(e => !same(e, entry)));
  }

  /** Never rejects: a list that can't be saved mustn't stop the delete it is about. */
  private change(
    edit: (all: PendingDelete[]) => PendingDelete[],
  ): Promise<void> {
    this.last = this.last
      .then(async () => {
        const all = await this.doc.read();
        const next = edit(all);
        if (next.length !== all.length) await this.doc.write(next);
      })
      .catch(err => {
        console.warn("Couldn't record a cloud box to delete:", err);
      });

    return this.last;
  }
}
