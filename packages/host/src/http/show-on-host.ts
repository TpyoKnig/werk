import {HostError} from '@n8n-werk/protocol/host-api/errors';
import type {Viewing} from '@n8n-werk/protocol/host-api/open-thread';

import type {Dispatcher} from '../dispatcher';
import type {WorkspaceStore} from '../stores/workspace-store';

/**
 * Makes what a client shows the host's open thread again, when another client has since opened something else. A thread
 * is simply reopened. A new one can't be: where it would start is no longer known, so the call is refused rather than
 * sent to whichever thread is open now, or started where another device's new thread would.
 */
export function showOnHost(
  store: Pick<
    WorkspaceStore,
    'activeThreadId' | 'activeProjectId' | 'draftRevision'
  >,
  dispatcher: Dispatcher,
): (viewing: Viewing) => void {
  return ({threadId, projectId, draftRevision}) => {
    if (threadId) {
      if (store.activeThreadId !== threadId)
        dispatcher.callSync('openThread', [threadId], {remote: true});

      return;
    }

    if (
      store.activeThreadId ||
      store.activeProjectId !== projectId ||
      store.draftRevision !== draftRevision
    )
      throw new HostError(
        'Another device opened a different thread meanwhile. Start the new thread again.',
        {code: 'open_thread_changed'},
      );
  };
}
