import {cn} from 'cn';
import {CircleAlertIcon, CircleCheckIcon, InfoIcon} from 'lucide-react';
import type {ReactNode} from 'react';

import {
  TAB_ACTION,
  TAB_ACTION_DANGER,
  TAB_ACTION_OUTLINE,
  TAB_ACTION_PRIMARY,
} from '@/components/composer-tab';

export type TranscriptNoticeStatus = 'error' | 'info' | 'done';

export interface TranscriptNoticeAction {
  label: string;
  onClick: () => void;
  danger?: boolean;
  variant?: 'primary' | 'outline' | 'danger';
}

/** Neutral, except an error, which is faint red. */
const PILL: Record<TranscriptNoticeStatus, string> = {
  error: 'bg-danger/15 text-danger',
  info: 'border border-hairline text-muted-ink',
  done: 'border border-hairline text-muted-ink',
};

const PILL_LABEL: Record<TranscriptNoticeStatus, string> = {
  error: 'Error',
  info: 'Info',
  done: 'Done',
};

/**
 * A card in the transcript for something that happened to the turn: an icon, a title and a status pill on top, and an
 * inset panel saying what happened, with the one action beside it. Interrupted and failed turns, a full context
 * window, a rejected API key and other errors all use it, so they read the same.
 */
export function TranscriptNotice({
  status,
  title,
  icon,
  pill,
  action,
  actions,
  children,
  panelClassName,
  wide,
}: {
  status: TranscriptNoticeStatus;
  title: string;
  /** Overrides the status's icon, e.g. a gauge for a full context window. */
  icon?: ReactNode;
  /** Overrides the pill's text, e.g. "Continued" for a resolved turn. */
  pill?: string;
  /** The one thing to do about it, shown beside the panel's text; `danger` when it discards or breaks something. */
  action?: TranscriptNoticeAction;
  /** Multiple actions shown side by side on the right of the panel's text. */
  actions?: TranscriptNoticeAction[];
  /** The panel's content: usually a sentence. */
  children: ReactNode;
  panelClassName?: string;
  /** Fills the width it's given instead of keeping to a card's width. */
  wide?: boolean;
}) {
  const Icon =
    status === 'error'
      ? CircleAlertIcon
      : status === 'info'
        ? InfoIcon
        : CircleCheckIcon;

  const buttonList = actions ?? (action ? [action] : []);

  return (
    <div
      role={status === 'error' ? 'alert' : 'status'}
      className={cn(
        'overflow-hidden rounded-[16px] border border-hairline bg-surface-card',
        !wide && 'max-w-[480px]',
      )}
    >
      <div className="flex items-center gap-2 px-4 pt-2.5 pb-2">
        <span className="flex shrink-0 text-muted-ink [&_svg]:size-3.5">
          {icon ?? <Icon />}
        </span>
        <span className="min-w-0 type-small font-medium text-ink">{title}</span>
        <span
          className={cn(
            'ml-auto inline-flex h-5 shrink-0 items-center rounded-full px-2 type-caption',
            PILL[status],
          )}
        >
          {pill ?? PILL_LABEL[status]}
        </span>
      </div>
      <div
        className={cn(
          'mx-2 mb-2 flex items-center gap-3 rounded-[12px] border border-hairline-soft bg-surface px-3 py-2.5',
          panelClassName,
        )}
      >
        <div className="min-w-0 flex-1 type-small text-pretty wrap-break-word text-muted-ink">
          {children}
        </div>
        {buttonList.length > 0 && (
          <div className="flex shrink-0 items-center gap-1.5">
            {buttonList.map(a => (
              <button
                key={a.label}
                type="button"
                onClick={a.onClick}
                className={cn(
                  TAB_ACTION,
                  'shrink-0',
                  a.danger || a.variant === 'danger'
                    ? TAB_ACTION_DANGER
                    : a.variant === 'outline'
                      ? TAB_ACTION_OUTLINE
                      : TAB_ACTION_PRIMARY,
                )}
              >
                {a.label}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
