import {AlertCircleIcon} from 'lucide-react';
import type {ReactNode} from 'react';

import {SpinnerIcon} from '@/components/icons';

/** Something of the review on its way, with a spinner. */
export function Working({children}: {children: ReactNode}) {
  return (
    <p className="flex items-center gap-2 text-[13px] text-muted-ink">
      <SpinnerIcon size={14} />
      {children}
    </p>
  );
}

export function Muted({children}: {children: ReactNode}) {
  return <p className="text-[13px] text-muted-ink">{children}</p>;
}

/** Why something wasn't made, with what can be done about it. */
export function Failed({reason, action}: {reason: string; action?: ReactNode}) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      <p className="flex min-w-0 items-center gap-2 text-[13px] text-error-ink">
        <AlertCircleIcon size={14} className="shrink-0" />
        {reason}
      </p>
      {action}
    </div>
  );
}

/** Marks a result made for an older head of the PR; Regenerate is in the header. */
export function StaleLabel() {
  return (
    <span
      className="rounded-full border border-hairline px-1.5 text-[11px] text-warning-ink"
      title="Made for an older head of this PR. Regenerate in the header to make it again."
    >
      Stale
    </span>
  );
}
