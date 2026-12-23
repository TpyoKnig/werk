import {
  ChevronLeftIcon,
  ChevronRightIcon,
  PauseIcon,
  PlayIcon,
} from 'lucide-react';

import {Button} from '@/components/ui/button';

/** Play, Previous and Next through a flow's steps, with the current step's note as a caption. */
export function FlowControls({
  count,
  index,
  note,
  playing,
  onPlay,
  onPause,
  onPrev,
  onNext,
}: {
  count: number;
  /** The step shown, or -1 before the first. */
  index: number;
  /** The shown step's note. */
  note: string | undefined;
  playing: boolean;
  onPlay: () => void;
  onPause: () => void;
  onPrev: () => void;
  onNext: () => void;
}) {
  return (
    <div className="flex max-w-[min(640px,100%)] items-center gap-2 rounded-[var(--radius-control)] border border-hairline bg-surface/95 p-1 pr-3 shadow-sm backdrop-blur">
      <div className="flex shrink-0 items-center">
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Previous step"
          title="Previous step"
          disabled={index <= 0}
          onClick={onPrev}
        >
          <ChevronLeftIcon />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={playing ? 'Pause' : 'Play'}
          title={playing ? 'Pause' : 'Play'}
          onClick={playing ? onPause : onPlay}
        >
          {playing ? <PauseIcon /> : <PlayIcon />}
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Next step"
          title="Next step"
          disabled={index >= count - 1}
          onClick={onNext}
        >
          <ChevronRightIcon />
        </Button>
      </div>
      <p className="min-w-0 text-[12px] leading-4 text-body" aria-live="polite">
        {index < 0 ? (
          <span className="text-muted-ink">
            {count} {count === 1 ? 'step' : 'steps'}. Press Play to walk through
            them.
          </span>
        ) : (
          <>
            <span className="mr-1.5 font-medium text-muted-ink tabular-nums">
              {index + 1}/{count}
            </span>
            {note}
          </>
        )}
      </p>
    </div>
  );
}
