import {LUCIDE_ICON_NAMES} from '@n8n-werk/protocol/host-api/icons';
import {type LucideIcon, SearchIcon} from 'lucide-react';
import {
  createElement,
  type ReactElement,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import {Button} from '@/components/ui/button';
import {Input} from '@/components/ui/input';
import {Popover, PopoverContent, PopoverTrigger} from '@/components/ui/popover';
import {LUCIDE_ICON_TAGS} from '@/lib/lucide-icon-tags';
import {lucideIcon} from '@/lib/lucide-icons';
import {cn} from '@/lib/utils';

import {modIcon} from './use-mod-ui';

interface IconOption {
  name: string;
  Icon: LucideIcon;
  /** The name as words, then Lucide's search words, lowercased for search. */
  words: string;
}

/** Every Lucide icon once, by drawing, so renamed icons and their old names aren't offered twice. */
const ICON_OPTIONS: IconOption[] = (() => {
  const seen = new Set<LucideIcon>();
  const options: IconOption[] = [];

  for (const name of LUCIDE_ICON_NAMES) {
    const Icon = lucideIcon(name);
    if (!Icon || seen.has(Icon)) continue;
    seen.add(Icon);
    options.push({
      name,
      Icon,
      words:
        `${name.replaceAll('-', ' ')} ${LUCIDE_ICON_TAGS[name] ?? ''}`.toLowerCase(),
    });
  }

  return options;
})();

/** 0 for an exact name, 1 for a name starting with `q`, 2 for one containing it, 3 for a keyword starting with it, else -1. */
function matchRank(option: IconOption, q: string): number {
  const name = option.name.replaceAll('-', ' ');
  if (name === q) return 0;
  if (name.startsWith(q)) return 1;
  if (name.includes(q)) return 2;

  return ` ${option.words}`.includes(` ${q}`) ? 3 : -1;
}

/** Icons matching `needle`, best first: exact name, name prefix, name substring, then a keyword starting with it. */
function searchIcons(needle: string): IconOption[] {
  const q = needle
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, ' ');

  if (!q) return ICON_OPTIONS;
  const ranked: [number, IconOption][] = [];

  for (const option of ICON_OPTIONS) {
    const rank = matchRank(option, q);

    if (rank >= 0) ranked.push([rank, option]);
  }

  return ranked.sort((a, b) => a[0] - b[0]).map(([, option]) => option);
}

/** How many icons the grid draws at first, and adds each time it's scrolled near its end (12 rows of 8). */
const PAGE = 96;

/** The mod's icon as a tile that opens a searchable Lucide icon grid, like the workspace icon picker. */
export function ModIconPicker({
  modName,
  icon,
  custom,
  onChange,
  compact = false,
}: {
  modName: string;
  /** A small, borderless trigger for a row in a list, instead of the header tile. */
  compact?: boolean;
  /** The icon drawn now: the user's pick, else the manifest's. */
  icon?: string;
  /** True when the user picked the icon, so Reset has something to undo. */
  custom: boolean;
  /** Null goes back to the manifest's icon. */
  onChange: (icon: string | null) => void;
}): ReactElement {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const needle = useDeferredValue(query);
  const icons = useMemo(() => searchIcons(needle), [needle]);
  // ~1,900 icons is too many to draw at once, so the grid grows as it's scrolled; a new search starts over.
  const [page, setPage] = useState({needle, shown: PAGE});
  const shown = page.needle === needle ? page.shown : PAGE;
  const grid = useRef<HTMLDivElement>(null);
  const current = modIcon(custom ? {icon, customIcon: icon} : icon);

  useEffect(() => {
    grid.current?.scrollTo({top: 0});
  }, [needle]);

  return (
    <Popover
      open={open}
      onOpenChange={next => {
        setOpen(next);

        if (next) {
          setQuery('');
          setPage({needle: '', shown: PAGE});
        }
      }}
    >
      <PopoverTrigger
        render={
          <button
            type="button"
            title="Change icon"
            aria-label={`Change icon for ${modName}`}
            className={
              compact
                ? 'flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-(--radius-xs) text-muted-ink hover:bg-floor-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-focus-ring data-popup-open:bg-selected data-popup-open:text-ink'
                : 'flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-[10px] border border-hairline-soft bg-surface text-ink shadow-(--shadow-sm) transition-transform duration-(--duration-fast) ease-(--ease-out) hover:scale-[1.04] focus-visible:outline-2 focus-visible:outline-focus-ring data-popup-open:border-hairline'
            }
          />
        }
      >
        {createElement(current, {size: compact ? 14 : 16})}
      </PopoverTrigger>
      <PopoverContent
        aria-label="Mod icon"
        align="start"
        sideOffset={8}
        className="w-[300px] gap-0 p-0"
      >
        <div className="flex flex-col gap-3 p-3">
          <div className="relative">
            <SearchIcon
              size={13}
              className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-soft"
            />
            <Input
              autoFocus
              value={query}
              placeholder="Search icons…"
              aria-label="Search icons"
              className="h-8 pl-7.5"
              onChange={e => {
                setQuery(e.target.value);
                setPage({needle: e.target.value, shown: PAGE});
              }}
            />
          </div>
          <div
            ref={grid}
            className="grid max-h-[220px] grid-cols-8 gap-1 overflow-y-auto pr-0.5"
            onScroll={e => {
              const el = e.currentTarget;
              if (
                shown < icons.length &&
                el.scrollTop + el.clientHeight > el.scrollHeight - 120
              )
                setPage({needle, shown: shown + PAGE});
            }}
          >
            {icons.length === 0 && (
              <p className="col-span-8 py-6 text-center type-caption text-muted-soft">
                No icons match.
              </p>
            )}
            {icons.slice(0, shown).map(({name, Icon}) => {
              // By drawing, so an old name like `home` still marks `house`.
              const selected = Icon === current;

              return (
                <button
                  key={name}
                  type="button"
                  title={name}
                  aria-label={`${name} icon`}
                  aria-pressed={selected}
                  className={cn(
                    'flex size-8 cursor-pointer items-center justify-center rounded-md text-ink transition-colors duration-(--duration-fast) hover:bg-floor-hover',
                    selected && 'bg-selected ring-1 ring-ink/30',
                  )}
                  onClick={() => onChange(name)}
                >
                  <Icon size={15} />
                </button>
              );
            })}
          </div>
        </div>
        <div className="flex items-center justify-end border-t border-hairline px-2 py-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={!custom}
            onClick={() => onChange(null)}
          >
            Reset
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
