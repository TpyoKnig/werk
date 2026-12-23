import {
  CheckIcon,
  CopyIcon,
  LoaderCircleIcon,
  XIcon,
} from 'lucide-react';
import {type ReactNode, useRef, useState} from 'react';

import {SplitMenu, type SplitMenuItem} from '@/components/ui/split-menu';
import {cn} from '@/lib/utils';

/** What a notice is about: its indicator. `busy` spins, for work still running. */
export type NoticeTone = 'done' | 'info' | 'warning' | 'error' | 'busy';

export interface NoticeAction {
  label: ReactNode;
  onClick: () => void;
  /** The one thing the notice asks for, in ink fill. Others are outlined. */
  primary?: boolean;
  /** A side step such as Cancel or Release notes: plain text, so it doesn't compete with the buttons. */
  quiet?: boolean;
  /** Other ways to do the same thing, behind a chevron joined to the button. */
  menu?: SplitMenuItem[];
  /** Discards or breaks something: faint red. */
  danger?: boolean;
  /** For a toggle such as Details: whether what it shows is open. */
  expanded?: boolean;
}

export interface NoticeProps {
  tone: NoticeTone;
  /** The headline, in one sentence. */
  title: ReactNode;
  /** Lines under the headline: detail, warnings, what to do. */
  lines?: ReactNode[];
  /** File paths with conflicts or issues, shown in a recessed list. */
  conflicts?: string[];
  /** Code under the headline, e.g. an error's message: one line, or all of it when `codeOpen`. */
  code?: string;
  codeOpen?: boolean;
  actions?: NoticeAction[];
  /** The same message again while it shows: how many times. */
  count?: number;
  /** How long it shows, drawn as a sliver along the bottom that runs out; none for a notice that stays. */
  duration?: number;
  /** Pauses the countdown bar while the pointer is on the notice stack. */
  paused?: boolean;
  /** Bumped on in-place updates so the countdown bar restarts cleanly. */
  revision?: number;
  onDismiss: () => void;
}

const DOT_HALO: Record<Exclude<NoticeTone, 'busy'>, string> = {
  done: 'bg-emerald-500 ring-emerald-500/20 dark:bg-emerald-400 dark:ring-emerald-400/25',
  info: 'bg-sky-500 ring-sky-500/20 dark:bg-sky-400 dark:ring-sky-400/25',
  warning: 'bg-warning-ink ring-warning-ink/20 dark:ring-warning-ink/25',
  error: 'bg-rose-500 ring-rose-500/20 dark:bg-rose-400 dark:ring-rose-400/25',
};

const DOT_SOLID: Record<NoticeTone, string> = {
  done: 'bg-emerald-500 dark:bg-emerald-400',
  info: 'bg-sky-500 dark:bg-sky-400',
  warning: 'bg-warning-ink',
  error: 'bg-rose-500 dark:bg-rose-400',
  busy: 'bg-sky-500 dark:bg-sky-400',
};

/** Existing app button colors: ink-filled primary, hairline outline secondary, faint red danger. */
function actionClass(a: NoticeAction, tall?: boolean): string {
  return cn(
    'inline-flex cursor-pointer items-center rounded-full font-medium transition-colors [&_svg]:size-3',
    tall ? 'h-7 gap-1.5 px-3 text-[12px]' : 'h-6 gap-1 px-2.5 text-[11.5px]',
    a.danger
      ? 'bg-danger/15 text-danger hover:bg-danger/25'
      : a.primary
        ? 'bg-ink text-surface hover:bg-ink/85'
        : a.quiet
          ? 'text-muted-ink hover:bg-floor-hover hover:text-ink'
          : 'border border-hairline bg-surface/60 text-ink hover:bg-floor-hover',
  );
}

function ActionButton({action: a, tall}: {action: NoticeAction; tall?: boolean}) {
  const split = useRef<HTMLDivElement>(null);
  const button = (
    <button
      type="button"
      className={cn(actionClass(a, tall), a.menu && 'rounded-r-none pr-2')}
      aria-expanded={a.expanded}
      onClick={a.onClick}
    >
      {a.label}
    </button>
  );

  if (!a.menu) return button;

  return (
    <div ref={split} className="inline-flex items-center">
      {button}
      <SplitMenu
        items={a.menu}
        anchor={split}
        // Above the notices, which float over everything else.
        positionerClassName="z-[10000]"
        trigger={
          <button
            type="button"
            className={cn(
              actionClass(a, tall),
              'rounded-l-none border-l pr-2 pl-1.5',
              a.primary && 'border-surface/20',
            )}
          />
        }
      />
    </div>
  );
}

function StatusIndicator({tone, size = 12}: {tone: NoticeTone; size?: number}) {
  if (tone === 'busy') {
    return (
      <LoaderCircleIcon
        size={size}
        className="shrink-0 animate-spin text-muted-soft"
      />
    );
  }

  return (
    <span
      className={cn('size-2 shrink-0 rounded-full ring-[3px]', DOT_HALO[tone])}
    />
  );
}

function splitPath(full: string): {dir: string; file: string} {
  const idx = full.lastIndexOf('/');
  if (idx === -1) return {dir: '', file: full};

  return {dir: full.slice(0, idx + 1), file: full.slice(idx + 1)};
}

/**
 * The app's floating notice, shown top right through `notify()` / `showNotice()` in `@/lib/notify`.
 * Automatically scales between a compact capsule (small), an elevated card (medium), and a two-tone
 * card with header strip and recessed wells (big) based on its content.
 */
export function Notice({
  tone,
  title,
  lines = [],
  conflicts = [],
  code,
  codeOpen,
  actions = [],
  count,
  duration,
  paused,
  revision = 0,
  onDismiss,
}: NoticeProps) {
  const [copied, setCopied] = useState(false);

  const isSmall =
    lines.length === 0 &&
    conflicts.length === 0 &&
    !code &&
    actions.length === 0;
  const isBig =
    Boolean(code) || conflicts.length > 0 || lines.length > 1;
  const role = tone === 'error' || tone === 'warning' ? 'alert' : 'status';
  const showCountdown = duration !== undefined && Number.isFinite(duration);

  const copyCode = () => {
    if (!code) return;
    void navigator.clipboard?.writeText(code);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  };

  // ── SMALL: content-hugging halo-dot capsule (expands up to 4 lines before truncating) ──
  if (isSmall) {
    return (
      <div
        role={role}
        className="relative inline-flex w-fit max-w-[24rem] items-start gap-2 overflow-hidden rounded-[1.125rem] border border-hairline bg-surface-card py-2 pr-2.5 pl-3.5 type-small text-ink shadow-md [-webkit-app-region:no-drag]"
      >
        <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center">
          <StatusIndicator tone={tone} size={12} />
        </span>
        <span className="line-clamp-4 min-w-0 font-medium leading-snug wrap-break-word whitespace-normal text-ink">
          {title}
        </span>
        {count !== undefined && count > 1 && (
          <span className="mt-0.5 shrink-0 rounded-full bg-surface-strong px-1.5 py-px text-[11px] font-medium text-muted-soft tabular-nums">
            {count}
          </span>
        )}
        <button
          type="button"
          data-close-button
          onClick={onDismiss}
          aria-label="Dismiss"
          className="-mr-0.5 ml-0.5 flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-soft transition-colors hover:bg-floor-hover hover:text-ink"
        >
          <XIcon size={11} />
        </button>
        {showCountdown && (
          <div
            key={revision}
            className="absolute inset-x-4 bottom-0 h-[1.5px] origin-left bg-ink/20"
            style={{
              animation: `toast-countdown ${duration}ms linear forwards`,
              animationPlayState: paused ? 'paused' : 'running',
            }}
          />
        )}
      </div>
    );
  }

  // ── MEDIUM: elevated card with halo indicator & pill actions ───────────────
  if (!isBig) {
    return (
      <div
        role={role}
        className="relative w-[22.5rem] max-w-[calc(100vw-2rem)] overflow-hidden rounded-xl border border-hairline bg-surface-card type-small text-ink shadow-lg [-webkit-app-region:no-drag]"
      >
        <div className="flex items-start gap-2.5 px-3.5 py-3">
          <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center">
            <StatusIndicator tone={tone} size={13} />
          </span>
          <div className="min-w-0 flex-1">
            <p className="flex min-w-0 items-center gap-2 font-medium leading-snug text-ink">
              <span className="min-w-0 whitespace-normal">{title}</span>
              {count !== undefined && count > 1 && (
                <span className="shrink-0 rounded-full bg-surface-strong px-1.5 py-px text-[11px] font-medium text-muted-soft tabular-nums">
                  {count}
                </span>
              )}
            </p>
            {lines.map((line, i) => (
              <p
                key={i}
                className="mt-0.5 whitespace-normal text-[12px]/[1.45] text-muted-soft"
              >
                {line}
              </p>
            ))}
            {actions.length > 0 && (
              <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                {actions.map((a, i) => (
                  <ActionButton key={i} action={a} />
                ))}
              </div>
            )}
          </div>
          <button
            type="button"
            data-close-button
            onClick={onDismiss}
            aria-label="Dismiss"
            className="-mt-0.5 -mr-1 flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-soft transition-colors hover:bg-floor-hover hover:text-ink"
          >
            <XIcon size={13} />
          </button>
        </div>
        {showCountdown && (
          <div
            key={revision}
            className="absolute inset-x-0 bottom-0 h-[2px] origin-left bg-ink/20"
            style={{
              animation: `toast-countdown ${duration}ms linear forwards`,
              animationPlayState: paused ? 'paused' : 'running',
            }}
          />
        )}
      </div>
    );
  }

  // ── BIG: two-tone elevated card with header strip & recessed wells ─────────
  return (
    <div
      role={role}
      className="relative w-[25rem] max-w-[calc(100vw-2rem)] overflow-hidden rounded-xl border border-hairline bg-surface-card type-small text-ink shadow-lg [-webkit-app-region:no-drag]"
    >
      <div className="flex items-center gap-2.5 border-b border-hairline-soft bg-surface-strong/70 px-3.5 py-2.5 text-ink">
        <StatusIndicator tone={tone} size={13} />
        <p className="min-w-0 flex-1 truncate font-medium text-ink">{title}</p>
        {count !== undefined && count > 1 && (
          <span className="shrink-0 rounded-full bg-surface-card px-1.5 py-px text-[11px] font-medium text-muted-soft tabular-nums">
            {count}
          </span>
        )}
        <button
          type="button"
          data-close-button
          onClick={onDismiss}
          aria-label="Dismiss"
          className="-mr-1 flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-soft transition-colors hover:bg-floor-hover hover:text-ink"
        >
          <XIcon size={12} />
        </button>
      </div>

      <div className="space-y-2.5 px-3.5 py-3">
        {lines.map((line, i) => (
          <p
            key={i}
            className="whitespace-normal text-[12.5px]/[1.45] text-muted-ink"
          >
            {line}
          </p>
        ))}

        {conflicts.length > 0 && (
          <div className="space-y-1 rounded-lg border border-hairline-soft bg-surface px-2.5 py-2">
            {conflicts.map(c => {
              const {dir, file} = splitPath(c);

              return (
                <div
                  key={c}
                  title={c}
                  className="flex items-center gap-1.5 font-mono text-[11px]"
                >
                  <span
                    className={cn(
                      'size-1.5 shrink-0 rounded-full',
                      DOT_SOLID[tone],
                    )}
                  />
                  {dir && <span className="truncate text-muted-soft">{dir}</span>}
                  <span className="shrink-0 font-medium text-ink">{file}</span>
                </div>
              );
            })}
          </div>
        )}

        {code && (
          <div className="overflow-hidden rounded-lg border border-hairline-soft bg-code-bg">
            <div className="flex items-start justify-between gap-2 px-2.5 py-2">
              <pre
                className={cn(
                  'min-w-0 flex-1 type-code text-[11px]/[1.45] text-muted-ink',
                  codeOpen
                    ? 'max-h-48 overflow-auto wrap-break-word whitespace-pre-wrap'
                    : 'truncate',
                )}
              >
                {code}
              </pre>
              <button
                type="button"
                title="Copy error"
                aria-label="Copy error"
                onClick={copyCode}
                className="shrink-0 cursor-pointer rounded p-1 text-muted-soft transition-colors hover:bg-floor-hover hover:text-ink"
              >
                {copied ? <CheckIcon size={11} /> : <CopyIcon size={11} />}
              </button>
            </div>
          </div>
        )}

        {actions.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            {actions.map((a, i) => (
              <ActionButton key={i} action={a} tall />
            ))}
          </div>
        )}
      </div>

      {showCountdown && (
        <div
          key={revision}
          className="absolute inset-x-0 bottom-0 h-[2px] origin-left bg-ink/20"
          style={{
            animation: `toast-countdown ${duration}ms linear forwards`,
            animationPlayState: paused ? 'paused' : 'running',
          }}
        />
      )}
    </div>
  );
}
