import type {SVGProps} from 'react';

import {cn} from '@/lib/utils';

type IconProps = SVGProps<SVGSVGElement> & {size?: number};

/**
 * The stroke is in viewBox units, so it thins as the icon shrinks: 2 units is 1px at 12px and turns grey and smeared.
 * Below 18px it grows instead, so the line never draws thinner than 1.5px.
 */
const strokeFor = (size: number) => Math.max(2, (1.5 * 24) / size);

function Svg({size = 16, children, ...rest}: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeFor(size)}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...rest}
    >
      {children}
    </svg>
  );
}

export const FolderIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
  </Svg>
);

/** Three rounded squares stacked back to front: a project with no icon picked yet. */
export const StackIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect x="3" y="9" width="12" height="12" rx="2.5" />
    <path d="M6 9v-.5A2.5 2.5 0 0 1 8.5 6h7A2.5 2.5 0 0 1 18 8.5v7a2.5 2.5 0 0 1-2.5 2.5H15" />
    <path d="M9 6v-.5A2.5 2.5 0 0 1 11.5 3h7A2.5 2.5 0 0 1 21 5.5v7a2.5 2.5 0 0 1-2.5 2.5H18" />
  </Svg>
);

export const FileIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z" />
    <path d="M14 3v5h5" />
  </Svg>
);

export const PaperclipIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="m21 11-8.6 8.6a5.5 5.5 0 0 1-7.8-7.8l8.6-8.6a3.7 3.7 0 0 1 5.2 5.2l-8.6 8.6a1.8 1.8 0 0 1-2.6-2.6L15 7.6" />
  </Svg>
);

export const PlusIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M12 5v14M5 12h14" />
  </Svg>
);

export const SettingsIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4 7h10M18 7h2M4 17h4M12 17h8" />
    <circle cx="16" cy="7" r="2" />
    <circle cx="10" cy="17" r="2" />
  </Svg>
);

export const ArrowUpIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M12 19V5M5 12l7-7 7 7" />
  </Svg>
);

export const StopIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect
      x="5"
      y="5"
      width="14"
      height="14"
      rx="3.5"
      fill="currentColor"
      stroke="none"
    />
  </Svg>
);

export const CheckIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="m5 12 5 5 9-10" />
  </Svg>
);

export const XIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M6 6l12 12M18 6 6 18" />
  </Svg>
);

export const ComposeIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M12 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6" />
    <path d="M17.5 3.5a2.1 2.1 0 0 1 3 3L12 15l-4 1 1-4Z" />
  </Svg>
);

export const ChevronDownIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="m6 9 6 6 6-6" />
  </Svg>
);

export const SparkIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M18 6l-2.5 2.5M8.5 15.5 6 18" />
  </Svg>
);

export const BrainIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M9.5 4A3.5 3.5 0 0 0 6 7.5a3 3 0 0 0-1.5 5.3A3.5 3.5 0 0 0 9.5 20H12V4ZM14.5 4A3.5 3.5 0 0 1 18 7.5a3 3 0 0 1 1.5 5.3A3.5 3.5 0 0 1 14.5 20H12" />
  </Svg>
);

/** A cup, with steam over it when `steam` is set, e.g. while the computer is kept awake. */
export const CoffeeIcon = ({
  steam = false,
  ...p
}: IconProps & {steam?: boolean}) => (
  <Svg {...p}>
    {steam && <path d="M6 2v2M10 2v2M14 2v2" />}
    <path d="M16 8a1 1 0 0 1 1 1v8a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4V9a1 1 0 0 1 1-1h14a4 4 0 1 1 0 8h-1" />
  </Svg>
);

export const ChevronLeftIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="m15 6-6 6 6 6" />
  </Svg>
);

export const ChevronRightIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="m9 6 6 6-6 6" />
  </Svg>
);

export const DollarIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M12 2v20" />
    <path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6" />
  </Svg>
);

export const AlertIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 8v4.5M12 16h.01" />
  </Svg>
);

export const InfoIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 11v5M12 8h.01" />
  </Svg>
);

export const ShieldIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M12 3 5 6v5c0 4.5 3 8.3 7 10 4-1.7 7-5.5 7-10V6Z" />
  </Svg>
);

export const BranchIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="6" cy="5" r="2" />
    <circle cx="6" cy="19" r="2" />
    <circle cx="18" cy="8" r="2" />
    <path d="M6 7v10M18 10c0 4-6 3-12 7" />
  </Svg>
);

export const TerminalIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="m5 8 4 4-4 4M12 16h7" />
  </Svg>
);

export const SidebarIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect x="3" y="4" width="18" height="16" rx="2.5" />
    <path d="M9.5 4v16" />
  </Svg>
);

/** A left-hand panel beside the sidebar: two columns on the left, so it doesn't look like the sidebar's toggle. */
export const LeftPanelIcon = (p: IconProps) => (
  <Svg {...p}>
    <rect x="3" y="4" width="18" height="16" rx="2.5" />
    <path d="M7.5 4v16M12 4v16" />
  </Svg>
);

export const MoreIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="5" cy="12" r="1" fill="currentColor" />
    <circle cx="12" cy="12" r="1" fill="currentColor" />
    <circle cx="19" cy="12" r="1" fill="currentColor" />
  </Svg>
);

export const ForkIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="6" cy="5" r="2" />
    <circle cx="18" cy="5" r="2" />
    <circle cx="12" cy="19" r="2" />
    <path d="M6 7v1a4 4 0 0 0 4 4h4a4 4 0 0 0 4-4V7M12 12v5" />
  </Svg>
);

export const PencilIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M16.5 4.5a2.1 2.1 0 0 1 3 3L8 19l-4 1 1-4Z" />
  </Svg>
);

export const TrashIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3" />
  </Svg>
);

// The span turns, not the svg: Chromium can't run an svg's rotation on the GPU, so it restyled the page every frame.
// block w-fit lays the span out like the bare svg did (Tailwind makes svgs block).
export const SpinnerIcon = ({className, ...p}: IconProps) => (
  <span className={cn('block w-fit animate-spinner', className)}>
    <Svg {...p}>
      <path d="M12 3a9 9 0 1 0 9 9" />
    </Svg>
  </span>
);

export const KeyIcon = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="8" cy="15" r="4" />
    <path d="m11 12 8-8M16 7l3 3M14 9l2 2" />
  </Svg>
);

/**
 * How much the agent may do on its own, like Linear's status circles: a dashed ring (only looks), then a ring filling
 * up (asks first, mostly on its own), to a solid disc with a bolt (does everything).
 */
export const AutonomyIcon = ({
  level,
  size = 16,
  ...rest
}: Omit<IconProps, 'children'> & {level: 0 | 1 | 2 | 3}) => {
  // A pie wedge from 12 o'clock, clockwise, of the given fraction of the inner disc.
  const wedge = (f: number) => {
    const a = f * 2 * Math.PI;
    const x = 12 + 5 * Math.sin(a);
    const y = 12 - 5 * Math.cos(a);

    return `M12 12V7A5 5 0 ${f > 0.5 ? 1 : 0} 1 ${x.toFixed(2)} ${y.toFixed(2)}Z`;
  };

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      aria-hidden="true"
      {...rest}
    >
      {level === 3 ? (
        <>
          <circle cx="12" cy="12" r="9" fill="currentColor" />
          <path
            d="M13 6.5 8.5 13H12l-1 4.5 4.5-6.5H12z"
            fill="var(--color-surface, #fff)"
            stroke="none"
          />
        </>
      ) : (
        <>
          <circle
            cx="12"
            cy="12"
            r="9"
            strokeDasharray={level === 0 ? '3.2 2.45' : undefined}
          />
          {level > 0 && (
            <path
              d={wedge(level === 1 ? 0.25 : 0.75)}
              fill="currentColor"
              stroke="none"
            />
          )}
        </>
      )}
    </svg>
  );
};

/** Signal bars for a reasoning level, like Linear's priority marks: 0 (all dim) to 3 bars lit. */
export const EffortIcon = ({
  bars,
  size = 16,
  ...rest
}: Omit<IconProps, 'children'> & {bars: 0 | 1 | 2 | 3}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="currentColor"
    aria-hidden="true"
    {...rest}
  >
    <rect
      x="3.5"
      y="13"
      width="4.5"
      height="7"
      rx="1.2"
      opacity={bars >= 1 ? 1 : 0.3}
    />
    <rect
      x="9.75"
      y="8.5"
      width="4.5"
      height="11.5"
      rx="1.2"
      opacity={bars >= 2 ? 1 : 0.3}
    />
    <rect
      x="16"
      y="4"
      width="4.5"
      height="16"
      rx="1.2"
      opacity={bars >= 3 ? 1 : 0.3}
    />
  </svg>
);
