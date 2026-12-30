import {PuzzleIcon} from 'lucide-react';
import {type ReactElement, type ReactNode, useState} from 'react';

import {Button} from '@/components/ui/button';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {Input} from '@/components/ui/input';

import {ModIconPicker} from './mod-icon-picker';
import {type ModSlotLabel, saveSlotLabel} from './slot-label';
import {useModUiContext} from './use-mod-ui';

/**
 * Right-clicking a mod's panel tab or rail page says which mod it comes from and opens that mod's settings,
 * where its name and icon can be changed. `render` is the element that takes the right-click; `children` go inside it.
 */
export function ModSlotContextMenu({
  slot,
  render,
  children,
}: {
  slot: ModSlotLabel;
  render: ReactElement;
  children?: ReactNode;
}): ReactElement {
  return (
    <ContextMenu>
      <ContextMenuTrigger render={render}>{children}</ContextMenuTrigger>
      <ContextMenuContent className="min-w-48">
        <ModSlotMenuItems slot={slot} />
      </ContextMenuContent>
    </ContextMenu>
  );
}

/** Which mod added this, with a way to its settings: for a menu that already has items of its own, like the tab strip's. */
export function ModSlotMenuItems({
  slot,
}: {
  slot: Pick<ModSlotLabel, 'modId' | 'modName'>;
}): ReactElement {
  const {openModOverview} = useModUiContext();

  return (
    <ContextMenuGroup>
      <ContextMenuLabel>From the {slot.modName} mod</ContextMenuLabel>
      {openModOverview && (
        <ContextMenuItem onClick={() => openModOverview(slot.modId)}>
          <PuzzleIcon size={13} />
          Open mod settings
        </ContextMenuItem>
      )}
    </ContextMenuGroup>
  );
}

/** Name and icon for one panel or page, with the mod's own shown as what Reset goes back to. */
export function ModSlotLabelDialog({
  slot,
  onClose,
}: {
  slot: ModSlotLabel;
  onClose: () => void;
}): ReactElement {
  const officialTitle = slot.officialTitle ?? slot.title;

  return (
    <NameAndIconDialog
      name={slot.title}
      officialName={officialTitle}
      customIcon={slot.customIcon}
      officialIcon={slot.customIcon ? slot.officialIcon : slot.icon}
      description={`Only on this computer. ${slot.modName} calls it “${officialTitle}”.`}
      resetLabel={`Use ${slot.modName}’s`}
      maxLength={40}
      onSave={change =>
        void saveSlotLabel(slot, {title: change.name, icon: change.icon})
      }
      onClose={onClose}
    />
  );
}

/**
 * Renaming anything a mod adds, or the mod itself: an icon and a name, each going back to the mod's own when it's
 * cleared or set to match. `onSave` gets null for "the mod's own".
 */
export function NameAndIconDialog({
  name,
  officialName,
  customIcon,
  officialIcon,
  description,
  resetLabel,
  maxLength,
  onSave,
  onClose,
}: {
  name: string;
  officialName: string;
  customIcon?: string;
  officialIcon?: string;
  description: string;
  resetLabel: string;
  maxLength: number;
  onSave: (change: {name: string | null; icon: string | null}) => void;
  onClose: () => void;
}): ReactElement {
  const [title, setTitle] = useState(name);
  /** Null is the mod's own icon. */
  const [icon, setIcon] = useState<string | null>(customIcon ?? null);

  function submit() {
    const next = title.trim();
    onSave({
      name: next === '' || next === officialName ? null : next,
      icon: icon === officialIcon ? null : icon,
    });

    onClose();
  }

  return (
    <Dialog open onOpenChange={open => !open && onClose()}>
      <DialogContent className="gap-4 sm:max-w-[400px]">
        <DialogHeader>
          <DialogTitle>Name and icon</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <form
          className="flex items-center gap-2.5"
          onSubmit={e => {
            e.preventDefault();
            submit();
          }}
        >
          <ModIconPicker
            modName={title || officialName}
            icon={icon ?? officialIcon}
            custom={icon !== null}
            onChange={setIcon}
          />
          <Input
            autoFocus
            aria-label="Name"
            value={title}
            maxLength={maxLength}
            placeholder={officialName}
            onChange={e => setTitle(e.target.value)}
            onFocus={e => e.currentTarget.select()}
            className="h-8 flex-1"
          />
        </form>
        <DialogFooter className="sm:justify-between">
          <Button
            variant="ghost"
            size="sm"
            disabled={title === officialName && icon === null}
            onClick={() => {
              setTitle(officialName);
              setIcon(null);
            }}
          >
            {resetLabel}
          </Button>
          <div className="flex gap-2">
            <Button variant="ghost" size="sm" onClick={onClose}>
              Cancel
            </Button>
            <Button size="sm" onClick={submit}>
              Save
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
