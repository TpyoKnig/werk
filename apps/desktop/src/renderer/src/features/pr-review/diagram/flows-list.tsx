import type {PrDiagram} from '@n8n-werk/protocol/host-api/pr-diagram';
import {CheckIcon, PanelRightCloseIcon, RouteIcon} from 'lucide-react';
import {useState} from 'react';

import {Button} from '@/components/ui/button';
import {cn} from '@/lib/utils';

/**
 * The diagram's flows beside the canvas: pick one to light it up and walk it with the controls below the diagram;
 * pick it again to clear it. None is picked at first; the picked one shows as selected, with a check. The picked flow lists its steps; a step can be picked too. It
 * collapses to a narrow strip. Names and notes are model output, shown as text only.
 */
export function FlowsList({
  flows,
  active,
  onPick,
  step = -1,
  onStep,
  defaultOpen = true,
}: {
  flows: PrDiagram['flows'];
  /** The picked flow's index, or null. */
  active: number | null;
  onPick: (flow: number) => void;
  /** The picked flow's shown step, -1 before the first. */
  step?: number;
  onStep?: (step: number) => void;
  /** Open at first; the diagram starts it collapsed when the canvas is narrow. */
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);

  if (!open)
    return (
      <div className="flex shrink-0 flex-col items-center border-l border-hairline bg-surface py-2">
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Show flows"
          aria-expanded={false}
          title="Show flows"
          onClick={() => setOpen(true)}
        >
          <RouteIcon />
        </Button>
      </div>
    );

  return (
    <aside
      aria-label="Flows"
      className="flex w-60 shrink-0 flex-col overflow-hidden border-l border-hairline bg-surface"
    >
      <header className="flex items-center justify-between gap-2 border-b border-hairline-soft py-1.5 pr-1.5 pl-3">
        <h3 className="text-[12px] font-medium text-ink">Flows</h3>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="Hide flows"
          aria-expanded
          title="Hide flows"
          onClick={() => setOpen(false)}
        >
          <PanelRightCloseIcon />
        </Button>
      </header>
      <ul className="min-h-0 flex-1 overflow-y-auto p-1.5">
        {flows.map((f, i) => {
          const picked = active === i;

          return (
            <li key={i}>
              <button
                type="button"
                aria-pressed={picked}
                title={picked ? 'Clear this flow' : 'Show this flow'}
                className={cn(
                  'flex w-full items-start gap-1.5 rounded-[var(--radius-control)] px-2 py-1.5 text-left outline-none hover:bg-floor-hover focus-visible:ring-2 focus-visible:ring-focus-ring',
                  // The sidebar's selected row: its fill, and its text colours through `selected`.
                  picked && 'selected bg-selected hover:bg-selected',
                )}
                onClick={() => onPick(i)}
              >
                <span className="flex min-w-0 flex-1 flex-col items-start gap-0.5">
                  <span className="text-[12px] leading-4 font-medium break-words text-ink">
                    {f.name}
                  </span>
                  <span className="text-[11px] text-muted-ink">
                    {f.steps.length} {f.steps.length === 1 ? 'step' : 'steps'}
                  </span>
                </span>
                {picked && (
                  <CheckIcon
                    size={14}
                    aria-hidden="true"
                    className="mt-0.5 shrink-0 text-ink"
                  />
                )}
              </button>
              {picked && (
                <ol className="mt-1 mb-2 ml-2 flex flex-col gap-0.5 border-l border-hairline-soft pl-2">
                  {f.steps.map((s, j) => (
                    <li key={j}>
                      <button
                        type="button"
                        aria-current={j === step ? 'step' : undefined}
                        className={cn(
                          'flex w-full gap-1.5 rounded-[var(--radius-control)] px-1.5 py-1 text-left text-[11px] leading-4 text-body outline-none hover:bg-floor-hover focus-visible:ring-2 focus-visible:ring-focus-ring',
                          j === step &&
                            'selected bg-selected font-medium hover:bg-selected',
                        )}
                        onClick={() => onStep?.(j)}
                      >
                        <span className="shrink-0 text-muted-ink tabular-nums">
                          {j + 1}.
                        </span>
                        <span className="min-w-0 break-words">{s.note}</span>
                      </button>
                    </li>
                  ))}
                </ol>
              )}
            </li>
          );
        })}
      </ul>
    </aside>
  );
}
