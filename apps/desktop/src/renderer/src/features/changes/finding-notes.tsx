import type {ReviewFinding} from '@n8n-werk/protocol/host-api/review';
import type {ReactNode} from 'react';

import {findingAnchor} from './anchors';
import type {DiffNote} from './diff-viewer';
import {FindingNote, type FindingWords} from './review-view';
import type {ReviewApi} from './use-review';

/** How PR Review mode shows findings: only some of them, with their own pill and words. */
export interface FindingNoteOptions {
  only?: (f: ReviewFinding) => boolean;
  pill?: (f: ReviewFinding) => ReactNode;
  words?: FindingWords;
}

/** The findings on a file, as notes under the lines they're about. */
export function findingNotes(
  review: ReviewApi,
  path: string,
  options: FindingNoteOptions = {},
): DiffNote[] {
  return (review.findings?.findings ?? [])
    .filter(f => f.path === path && (options.only?.(f) ?? true))
    .map(f => ({
      key: findingAnchor(f.id),
      side: 'new' as const,
      line: f.endLine,
      node: (
        <FindingNote
          finding={f}
          onDecide={d => review.decideFinding(f.id, d)}
          pill={options.pill?.(f)}
          words={options.words}
        />
      ),
    }));
}
