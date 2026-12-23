import {ChevronDownIcon} from 'lucide-react';
import type {ComponentProps, ReactElement} from 'react';

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

export interface SplitMenuItem {
  label: string;
  /** What choosing it does, under the label. */
  detail?: string;
  onClick: () => void;
}

/** The chevron half of a split button: other ways to do what the button beside it does. */
export function SplitMenu({
  items,
  trigger,
  ...content
}: {
  items: SplitMenuItem[];
  /** The chevron's button, styled to join the one beside it. */
  trigger: ReactElement;
} & Pick<
  ComponentProps<typeof DropdownMenuContent>,
  'align' | 'anchor' | 'positionerClassName'
>) {
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger aria-label="More options" render={trigger}>
        <ChevronDownIcon />
      </DropdownMenuTrigger>
      <DropdownMenuContent {...content}>
        {items.map(item => (
          <DropdownMenuItem
            key={item.label}
            className="h-auto flex-col items-start gap-0.5 py-1.5"
            onClick={item.onClick}
          >
            <span className="font-medium text-ink">{item.label}</span>
            {item.detail && (
              <span className="type-caption text-muted-soft">
                {item.detail}
              </span>
            )}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
