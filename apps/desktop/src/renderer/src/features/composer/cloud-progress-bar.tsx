import type {CloudProgressStage} from '@n8n-werk/protocol/host-api/types';
import {CheckIcon, CloudIcon, LoaderIcon} from 'lucide-react';
import {useEffect, useState} from 'react';

import type {CloudProgressState} from '@/app/use-cloud-progress';
import {ComposerTab} from '@/components/composer-tab';
import {cn} from '@/lib/utils';

interface Phase {
  id: string;
  label: string;
  stages: readonly CloudProgressStage[];
}

const WAKE_PHASES: readonly Phase[] = [
  {id: 'boot', label: 'Wake', stages: ['waking', 'creating']},
  {id: 'connect', label: 'Connect', stages: ['connecting', 'configuring']},
  {id: 'sync', label: 'Workspace', stages: ['cloning', 'worktrees', 'secrets']},
];

const CREATE_PHASES: readonly Phase[] = [
  {id: 'boot', label: 'Provision', stages: ['creating', 'waking']},
  {id: 'connect', label: 'Connect', stages: ['connecting', 'configuring']},
  {id: 'sync', label: 'Workspace', stages: ['cloning', 'worktrees', 'secrets']},
];

function phaseIndex(
  phases: readonly Phase[],
  stage?: CloudProgressStage,
): number {
  if (!stage) return 0;
  const idx = phases.findIndex(p => p.stages.includes(stage));

  return idx === -1 ? 0 : idx;
}

function formatElapsed(ms: number): string {
  const secs = Math.max(0, Math.floor(ms / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;

  return `${mins}m ${rem}s`;
}

/**
 * A composer tab shown while a cloud sandbox is booting, waking, connecting or cloning repositories.
 * Renders a linear step indicator, the current activity, optional secondary detail, and elapsed time.
 */
export function CloudProgressBar({
  progress,
}: {
  progress: CloudProgressState | null;
}) {
  const [now, setNow] = useState(() => Date.now());
  const startedAt = progress?.startedAt ?? null;

  useEffect(() => {
    if (startedAt === null) return undefined;

    const timer = window.setInterval(() => {
      if (!document.hidden) setNow(Date.now());
    }, 1000);

    return () => window.clearInterval(timer);
  }, [startedAt]);

  const elapsedMs = startedAt === null ? 0 : Math.max(0, now - startedAt);

  if (!progress) return null;

  const isCreating =
    progress.stage === 'creating' ||
    (progress.seenStages.includes('creating') &&
      !progress.seenStages.includes('waking'));

  const phases = isCreating ? CREATE_PHASES : WAKE_PHASES;
  const activeIdx = phaseIndex(phases, progress.stage);
  const pct = Math.min(
    95,
    Math.round(((activeIdx + 0.5) / phases.length) * 100),
  );

  return (
    <ComposerTab
      role="status"
      aria-live="polite"
      aria-label={progress.message}
      className="overflow-hidden"
    >
      <div className="flex flex-col gap-2 px-4 py-2.5">
        <div className="flex items-center gap-2">
          <span className="relative flex size-4 shrink-0 items-center justify-center text-cta">
            <CloudIcon size={13} />
          </span>
          <span className="min-w-0 flex-1 truncate font-medium text-ink">
            {progress.message}
          </span>
          {progress.detail && (
            <span className="shrink-0 text-muted-ink">{progress.detail}</span>
          )}
          {elapsedMs >= 1000 && (
            <span className="shrink-0 tabular-nums text-muted-soft">
              {formatElapsed(elapsedMs)}
            </span>
          )}
        </div>

        {/* Linear progress bar */}
        <div className="h-1 w-full overflow-hidden rounded-full bg-hairline">
          <div
            className="h-full rounded-full bg-cta transition-[width] duration-500 ease-out"
            style={{width: `${pct}%`}}
          />
        </div>

        {/* Stepper pills */}
        <div className="flex items-center gap-3 type-caption">
          {phases.map((phase, idx) => {
            const done = idx < activeIdx;
            const current = idx === activeIdx;

            return (
              <div
                key={phase.id}
                className={cn(
                  'flex items-center gap-1.5',
                  current
                    ? 'font-medium text-ink'
                    : done
                      ? 'text-muted-ink'
                      : 'text-muted-soft',
                )}
              >
                {done ? (
                  <CheckIcon size={11} className="shrink-0 text-cta" />
                ) : current ? (
                  <LoaderIcon
                    size={11}
                    className="shrink-0 animate-spin text-cta"
                  />
                ) : (
                  <span className="inline-block size-1.5 shrink-0 rounded-full bg-hairline-strong" />
                )}
                <span>{phase.label}</span>
              </div>
            );
          })}
        </div>
      </div>
    </ComposerTab>
  );
}
