import {type ReactNode, useState} from 'react';

import {Button} from '@/components/ui/button';
import {
  Dialog,
  DialogHeader,
  DialogContent,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {rememberOrchestrator} from '@/lib/places';

/** Confirms archiving a project's Orchestrator conversation and starting an empty one, which it then opens. */
export function NewConversation({
  projectId,
  groupId,
  onClose,
}: {
  projectId: string;
  groupId: string;
  onClose: () => void;
}): ReactNode {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function start() {
    if (busy) return;
    setBusy(true);
    setError('');

    try {
      rememberOrchestrator(
        projectId,
        await host.newProjectOrchestrator(projectId, groupId),
      );

      onClose();
    } catch (err) {
      setError(ipcErrorMessage(err));
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={next => {
        if (!next && !busy) onClose();
      }}
    >
      <DialogContent className="sm:max-w-md" showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle>Start a new Orchestrator conversation?</DialogTitle>
          <DialogDescription>
            The current conversation is archived and stays readable. Project
            memory, tasks, worktrees and threads are not changed. Running
            threads report to the new conversation.
          </DialogDescription>
        </DialogHeader>
        {error && (
          <p className="type-small wrap-anywhere text-danger" role="alert">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={busy} onClick={() => void start()}>
            {busy ? 'Starting…' : 'New conversation'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
