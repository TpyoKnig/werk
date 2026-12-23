import {
  type MemoryLearned,
  type MemoryScope,
  memoryScopeKey,
} from '@n8n-werk/protocol';

import type {Grouped} from './group-items';

/**
 * The memory proposals a turn's tool calls made, in order and once each, wherever the calls ended up: in the
 * running turn's activity or folded into a finished turn's work.
 */
export function memoryProposalsIn(items: readonly Grouped[]): string[] {
  const ids: string[] = [];

  const visit = (rows: readonly Grouped[]) => {
    for (const row of rows) {
      if (row.kind === 'worked') visit(row.items);
      else if (row.kind === 'activity')
        for (const item of row.items)
          if (
            item.kind === 'tool' &&
            item.memoryProposal &&
            !ids.includes(item.memoryProposal.id)
          )
            ids.push(item.memoryProposal.id);
    }
  };

  visit(items);

  return ids;
}

/** What a turn saved directly in named projects' memory: one line per project, with how many entries. */
export function projectMemorySaves(learned: readonly MemoryLearned[] = []): {
  scope: Extract<MemoryScope, {kind: 'group'}>;
  projectName?: string;
  count: number;
}[] {
  const saves = new Map<
    string,
    ReturnType<typeof projectMemorySaves>[number]
  >();

  for (const {scope, projectName} of learned) {
    if (scope.kind !== 'group') continue;
    const key = memoryScopeKey(scope);
    const seen = saves.get(key) ?? {scope, projectName, count: 0};
    seen.count++;
    saves.set(key, seen);
  }

  return [...saves.values()];
}
