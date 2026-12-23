import type {Placement} from '@n8n-werk/protocol/host-api/types';

import {useHasDraft} from '@/features/composer/kept-drafts';
import {newThreadKey} from '@/lib/places';

import type {PlaceShared} from './place-tree';

/**
 * Whether a thread is being drafted in the group's main checkout: its new thread page is open, or was left with unsent
 * text. Its row stays listed while so, even in a project with no thread yet.
 */
export function useMainDraft(shared: PlaceShared, pl: Placement): boolean {
  const kept = useHasDraft(
    newThreadKey(shared.project.id, null, pl, null, shared.groupId),
  );

  return kept || shared.draftPlace === pl;
}
