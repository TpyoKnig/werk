import type {
  ModStatusPillContribution,
  ModStatusPillSlot,
  ModUiTone,
} from '@n8n-werk/protocol/host-api/mods';
import {createElement, useState} from 'react';

import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {notify} from '@/lib/notify';
import {cn} from '@/lib/utils';

import {ModBoundary} from './mod-boundary';
import {modErrorText} from './mod-display';
import {isModEnabledForWorkspace, modIcon, useModUiContext} from './use-mod-ui';

const DOT_TONE: Record<ModUiTone, string> = {
  neutral: 'bg-muted-ink/60',
  good: 'bg-success-ink',
  warn: 'bg-warning-ink',
  bad: 'bg-error-ink',
};

const TEXT_TONE: Record<ModUiTone, string> = {
  neutral: 'text-muted-ink',
  good: 'text-success-ink',
  warn: 'text-warning-ink',
  bad: 'text-error-ink',
};

function PillItem({
  pill,
  compact,
  fullWidth,
}: {
  pill: ModStatusPillContribution;
  compact: boolean;
  fullWidth: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const tone = pill.tone ?? 'neutral';
  const clickable = Boolean(pill.rpcMethod);
  const iconEl = pill.icon
    ? createElement(modIcon(pill), {
        size: 12,
        strokeWidth: 1.75,
        'aria-hidden': true,
        className: cn('shrink-0', TEXT_TONE[tone]),
      })
    : null;

  async function handleClick() {
    if (!pill.rpcMethod || busy) return;
    setBusy(true);

    try {
      await host.modsRpc({
        id: pill.modId,
        method: pill.rpcMethod,
        payload: pill.rpcPayload,
      });
    } catch (err) {
      notify(
        modErrorText(pill.modName, pill.label, ipcErrorMessage(err)),
        'error',
      );
    } finally {
      setBusy(false);
    }
  }

  const content = (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      {iconEl ?? (
        <span
          aria-hidden="true"
          className={cn('size-1.5 shrink-0 rounded-full', DOT_TONE[tone])}
        />
      )}
      <span aria-live="polite" className="truncate font-medium text-ink">
        {pill.label}
      </span>
      {!compact && pill.detail && (
        <span className="truncate text-muted-ink">{pill.detail}</span>
      )}
    </span>
  );

  const cls = cn(
    'inline-flex h-6 items-center rounded-(--radius-control) border border-hairline-soft bg-surface-soft px-2 type-caption transition-colors',
    'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring',
    fullWidth ? 'max-w-full' : 'max-w-[200px]',
    clickable && 'cursor-pointer hover:bg-floor-hover',
    busy && 'opacity-60',
  );

  const hasTooltip = Boolean(pill.detail || pill.modName);

  const node = clickable ? (
    <button
      type="button"
      aria-disabled={busy || undefined}
      aria-busy={busy || undefined}
      onClick={() => void handleClick()}
      className={cls}
      data-mod-pill={`${pill.modId}:${pill.id}`}
    >
      {content}
    </button>
  ) : (
    <div data-mod-pill={`${pill.modId}:${pill.id}`} className={cls}>
      {content}
    </div>
  );

  if (!hasTooltip) return node;

  return (
    <Tooltip>
      <TooltipTrigger render={node} />
      <TooltipContent side="bottom">
        <p className="font-medium">{pill.label}</p>
        {pill.detail && <p className="text-muted-ink">{pill.detail}</p>}
        <p className="text-muted-ink">{pill.modName}</p>
      </TooltipContent>
    </Tooltip>
  );
}

/** Renders mod-contributed status pills for a specific app chrome slot. */
export function ModStatusPills({
  slot,
  workspaceId,
  className,
}: {
  slot: ModStatusPillSlot;
  workspaceId?: string | null;
  className?: string;
}) {
  const {snapshot, activeWorkspaceId} = useModUiContext();
  const resolvedWorkspaceId = workspaceId ?? activeWorkspaceId ?? null;
  const pills = snapshot.statusPills.filter(
    p =>
      p.slot === slot &&
      !p.hidden &&
      isModEnabledForWorkspace(snapshot, p.modId, resolvedWorkspaceId) &&
      (p.workspaceId === undefined || p.workspaceId === resolvedWorkspaceId),
  );

  if (pills.length === 0) return null;

  const compact = slot === 'windowbar' || slot === 'composer';
  const fullWidth = slot === 'sidebar-footer' || slot === 'bots';

  return (
    <div
      data-mod-pill-slot={slot}
      className={cn(
        fullWidth
          ? 'flex min-w-0 flex-wrap items-center gap-1.5 px-3 py-2 [-webkit-app-region:no-drag]'
          : 'inline-flex min-w-0 items-center gap-1.5 [-webkit-app-region:no-drag]',
        className,
      )}
    >
      {pills.map(pill => (
        <ModBoundary
          key={`${pill.modId}:${pill.id}`}
          name={pill.modId}
          resetKey={pill}
        >
          <PillItem pill={pill} compact={compact} fullWidth={fullWidth} />
        </ModBoundary>
      ))}
    </div>
  );
}
