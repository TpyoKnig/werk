import type {Workspace} from '@n8n-werk/protocol/host-api/types';

import {newThreadKey} from '../lib/places';

type Place = Pick<
  Workspace,
  | 'activeProjectId'
  | 'activeWorktreeId'
  | 'activePlacement'
  | 'activeDraftParentId'
  | 'activeDraftGroupId'
>;

/** The page a message is written on: its thread, or for one that hasn't started, the place it would start in. */
export const messagePage = (
  threadId: string | null,
  place: Place | null,
): string =>
  threadId ??
  newThreadKey(
    place?.activeProjectId ?? '',
    place?.activeWorktreeId ?? null,
    place?.activePlacement ?? 'local',
    place?.activeDraftParentId ?? null,
    place?.activeDraftGroupId,
  );
