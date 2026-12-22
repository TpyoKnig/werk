import type {ImportScan} from '@n8n-werk/protocol/host-api/imports';
import {Loader2Icon} from 'lucide-react';
import {type ReactNode, useEffect, useState} from 'react';

import {Button} from '@/components/ui/button';
import {local} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';

import {detectedApps} from './import-choices';
import {type FinishedImport, ImportPicker} from './import-step';

function Message({
  title,
  detail,
  children,
}: {
  title: string;
  detail: string;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center py-6 text-center">
      <div className="text-[14px] font-medium text-ink">{title}</div>
      <p className="mt-1 max-w-[300px] text-[13px] text-muted-soft">{detail}</p>
      {children && <div className="mt-4">{children}</div>}
    </div>
  );
}

/** The import picker outside setup: looks for other tools when shown, and again after each import. */
export function ImportPanel({
  onImported,
  emptyAction,
}: {
  onImported?: (done: FinishedImport) => Promise<void> | void;
  /** What to offer when there is nothing to import. */
  emptyAction?: ReactNode;
}) {
  const [scan, setScan] = useState<ImportScan | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;

    void local()
      ?.scanImports()
      .then(found => {
        if (live) setScan(found);
      })
      .catch((err: unknown) => {
        if (live) setError(ipcErrorMessage(err));
      });

    return () => {
      live = false;
    };
  }, [attempt]);

  const lookAgain = () => {
    setScan(null);
    setError(null);
    setAttempt(n => n + 1);
  };

  if (error)
    return (
      <Message title="Couldn’t look for other tools" detail={error}>
        <Button variant="outline" onClick={lookAgain}>
          Try again
        </Button>
      </Message>
    );

  if (!scan)
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 py-6 text-[13px] text-muted-soft">
        <Loader2Icon className="size-4 animate-spin" />
        Looking for other tools…
      </div>
    );

  if (detectedApps(scan).length === 0)
    return (
      <Message
        title="Nothing found to import"
        detail="We looked for other coding tools on this computer, such as Claude Code, Cursor and Codex."
      >
        {emptyAction}
      </Message>
    );

  return (
    <ImportPicker
      scan={scan}
      onImported={async done => {
        await onImported?.(done);
        lookAgain();
      }}
    />
  );
}
