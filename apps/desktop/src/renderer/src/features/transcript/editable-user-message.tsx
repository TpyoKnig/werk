import {RotateCcwIcon} from 'lucide-react';
import {useEffect, useLayoutEffect, useRef, useState} from 'react';

import {
  ComposerTab,
  TAB_ICON_ACTION_LAST,
  TabIconAction,
} from '@/components/composer-tab';
import {ArrowUpIcon, PencilIcon, XIcon} from '@/components/icons';
import {Button} from '@/components/ui/button';
import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {COMPOSER_INPUT} from '@/lib/focus';
import {cn} from '@/lib/utils';

import {type RenderImageChip, UserMessageText} from './user-message-text';

/**
 * A sent user message that can be edited in place to rewind the thread from this turn and resend.
 * While editing, its own reply and all later turns fade so the scope of rewinding is visible up front.
 */
export function EditableUserMessage({
  text,
  renderImage,
  tint,
  onRewind,
  disabled,
}: {
  text: string;
  renderImage?: RenderImageChip;
  tint?: string;
  onRewind?: (text: string) => void;
  disabled?: boolean;
}): React.JSX.Element {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(text);
  const ref = useRef<HTMLDivElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const isEditing = editing && !disabled;

  useEffect(() => {
    if (!isEditing) return;
    const row = ref.current?.closest<HTMLElement>('[data-turn]');
    const later: HTMLElement[] = [];

    let item: Element | null | undefined = ref.current;
    while (item && item.parentElement !== row) item = item.parentElement;
    for (
      let el = item?.nextElementSibling;
      el instanceof HTMLElement;
      el = el.nextElementSibling
    )
      later.push(el);
    for (
      let el = row?.nextElementSibling;
      el instanceof HTMLElement && el.dataset.turn !== undefined;
      el = el.nextElementSibling
    )
      later.push(el);

    for (const el of later)
      Object.assign(el.style, {
        opacity: '0.35',
        pointerEvents: 'none',
        transition: 'opacity 150ms ease-out',
      });

    return () => {
      for (const el of later)
        Object.assign(el.style, {opacity: '', pointerEvents: ''});
    };
  }, [isEditing]);

  useLayoutEffect(() => {
    if (isEditing) {
      const el = area.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    } else if (restoreFocus.current) {
      restoreFocus.current = false;
      (
        editButton.current ??
        document.querySelector<HTMLElement>(COMPOSER_INPUT)
      )?.focus();
    }
  }, [isEditing]);

  const cancel = () => {
    restoreFocus.current = true;
    setEditing(false);
    setDraft(text);
  };

  const save = () => {
    const trimmed = draft.trim();
    if (!trimmed || trimmed === text || !onRewind) return;
    setEditing(false);
    onRewind(trimmed);
  };

  if (isEditing) {
    const changed = draft.trim() !== '' && draft.trim() !== text;

    return (
      <div ref={ref} className="flex w-[38rem] max-w-full flex-col gap-2">
        <ComposerTab>
          <div className="flex min-h-8 items-center justify-between gap-1.5 py-1 pr-2 pl-4">
            <div className="flex min-w-0 items-center gap-1.5">
              <RotateCcwIcon size={12} className="shrink-0 text-muted-ink" />
              <span className="truncate font-medium text-ink">
                Later messages are removed
              </span>
              <span className="shrink-0 text-muted-soft">
                · files stay as they are
              </span>
            </div>
            <TabIconAction
              label="Cancel (Esc)"
              className={TAB_ICON_ACTION_LAST}
              onClick={cancel}
            >
              <XIcon size={13} />
            </TabIconAction>
          </div>
        </ComposerTab>
        <div className="relative flex flex-col gap-1 rounded-[16px] border border-hairline bg-surface pt-3 pr-3 pb-2 pl-4 shadow-(--shadow-md) transition-[border-color,box-shadow] duration-(--duration-fast) ease-(--ease-out) focus-within:border-hairline-strong/30">
          <textarea
            ref={area}
            value={draft}
            rows={2}
            onChange={e => setDraft(e.target.value)}
            onKeyDown={e => {
              if (e.nativeEvent.isComposing) return;

              if (e.key === 'Escape') {
                e.preventDefault();
                cancel();
              } else if (e.key === 'Enter' && !e.shiftKey && changed) {
                e.preventDefault();
                save();
              }
            }}
            aria-label="Edit message"
            className="field-sizing-content block min-h-[2.5rem] w-full resize-none bg-transparent text-[14px] leading-[1.55] text-ink outline-none placeholder:text-muted-soft"
          />
          <div className="flex items-center justify-between gap-2 pt-1">
            <span className="type-caption text-muted-soft">Esc to cancel</span>
            <Button
              size="icon-sm"
              className={cn(
                'rounded-full transition-colors duration-(--duration-fast) disabled:opacity-100',
                changed
                  ? 'bg-accent-3 text-on-accent-3 hover:bg-accent-3 active:bg-accent-3'
                  : 'border border-hairline bg-surface-soft text-muted-soft',
              )}
              onClick={save}
              disabled={!changed}
              title="Save and resend (Enter)"
              aria-label="Save and resend"
            >
              <ArrowUpIcon />
            </Button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div ref={ref} className="relative flex max-w-full flex-col items-end">
      <UserMessageText text={text} renderImage={renderImage} tint={tint} />
      {onRewind && !disabled && (
        <div className="absolute right-full bottom-2 mr-2 flex">
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  ref={editButton}
                  type="button"
                  aria-label="Edit message"
                />
              }
              onClick={() => {
                setDraft(text);
                setEditing(true);
              }}
              className="inline-flex size-6 cursor-pointer items-center justify-center rounded-[var(--radius-control)] text-muted-soft opacity-0 transition-[color,opacity,background-color] duration-(--duration-fast) ease-(--ease-out) group-hover/turn:opacity-60 hover:bg-floor-hover hover:text-ink hover:opacity-100 focus-visible:opacity-100"
            >
              <PencilIcon size={13} />
            </TooltipTrigger>
            <TooltipContent>Edit message</TooltipContent>
          </Tooltip>
        </div>
      )}
    </div>
  );
}
