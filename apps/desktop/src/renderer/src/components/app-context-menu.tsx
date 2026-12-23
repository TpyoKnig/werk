import type {
  ContextMenuAction,
  ContextMenuRequest,
} from '@n8n-werk/protocol/host-api/ipc';
import {
  ClipboardPasteIcon,
  CodeIcon,
  CopyIcon,
  LinkIcon,
  MessageSquarePlusIcon,
  Redo2Icon,
  ScissorsIcon,
  TextQuoteIcon,
  TextSelectIcon,
  Undo2Icon,
} from 'lucide-react';
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import {createPortal} from 'react-dom';

import {
  menuItemClass,
  menuMetaClass,
  menuPopupClass,
  menuSeparatorClass,
} from '@/components/ui/menu-styles';
import {selectionQuoteActions} from '@/features/comments';
import {local} from '@/lib/host';
import {keyHint} from '@/lib/shortcut-labels';
import {cn} from '@/lib/utils';

type MenuEntry =
  | {type: 'separator'; key: string}
  | {
      type: 'item';
      key: string;
      label: string;
      shortcut?: string;
      icon?: ReactNode;
      disabled?: boolean;
      onSelect: () => void;
    };

interface OpenMenu {
  x: number;
  y: number;
  entries: MenuEntry[];
}

const VIEWPORT_MARGIN = 8;

function buildEntries(
  req: ContextMenuRequest,
  run: (action: ContextMenuAction) => void,
): MenuEntry[] {
  const entries: MenuEntry[] = [];

  if (req.isEditable) {
    if (req.misspelledWord && req.dictionarySuggestions.length > 0) {
      for (const word of req.dictionarySuggestions) {
        entries.push({
          type: 'item',
          key: `spell-${word}`,
          label: word,
          onSelect: () => run({kind: 'replaceMisspelling', word}),
        });
      }

      entries.push({type: 'separator', key: 'sep-spell'});
    }

    entries.push(
      {
        type: 'item',
        key: 'undo',
        label: 'Undo',
        shortcut: keyHint('Z'),
        icon: <Undo2Icon />,
        disabled: !req.editFlags.canUndo,
        onSelect: () => run({kind: 'undo'}),
      },
      {
        type: 'item',
        key: 'redo',
        label: 'Redo',
        shortcut: keyHint('Z', ['shift', 'mod']),
        icon: <Redo2Icon />,
        disabled: !req.editFlags.canRedo,
        onSelect: () => run({kind: 'redo'}),
      },
      {type: 'separator', key: 'sep-undo'},
      {
        type: 'item',
        key: 'cut',
        label: 'Cut',
        shortcut: keyHint('X'),
        icon: <ScissorsIcon />,
        disabled: !req.editFlags.canCut,
        onSelect: () => run({kind: 'cut'}),
      },
      {
        type: 'item',
        key: 'copy',
        label: 'Copy',
        shortcut: keyHint('C'),
        icon: <CopyIcon />,
        disabled: !req.editFlags.canCopy,
        onSelect: () => run({kind: 'copy'}),
      },
      {
        type: 'item',
        key: 'paste',
        label: 'Paste',
        shortcut: keyHint('V'),
        icon: <ClipboardPasteIcon />,
        disabled: !req.editFlags.canPaste,
        onSelect: () => run({kind: 'paste'}),
      },
      {
        type: 'item',
        key: 'paste-match-style',
        label: 'Paste and Match Style',
        shortcut: keyHint('V', ['shift', 'alt', 'mod']),
        icon: <ClipboardPasteIcon />,
        disabled: !req.editFlags.canPaste,
        onSelect: () => run({kind: 'pasteAndMatchStyle'}),
      },
      {type: 'separator', key: 'sep-select'},
      {
        type: 'item',
        key: 'select-all',
        label: 'Select All',
        shortcut: keyHint('A'),
        icon: <TextSelectIcon />,
        disabled: !req.editFlags.canSelectAll,
        onSelect: () => run({kind: 'selectAll'}),
      },
    );
  } else {
    if (req.selectionText.length > 0) {
      const quoteActions = selectionQuoteActions();

      if (quoteActions) {
        entries.push(
          {
            type: 'item',
            key: 'quote',
            label: 'Quote',
            shortcut: 'Q',
            icon: <TextQuoteIcon />,
            onSelect: quoteActions.quote,
          },
          {
            type: 'item',
            key: 'comment',
            label: 'Comment',
            shortcut: 'C',
            icon: <MessageSquarePlusIcon />,
            onSelect: quoteActions.comment,
          },
          {type: 'separator', key: 'sep-quote'},
        );
      }

      entries.push({
        type: 'item',
        key: 'copy',
        label: 'Copy',
        shortcut: keyHint('C'),
        icon: <CopyIcon />,
        disabled: !req.editFlags.canCopy,
        onSelect: () => run({kind: 'copy'}),
      });
    }

    if (req.linkURL) {
      entries.push({
        type: 'item',
        key: 'copy-link',
        label: 'Copy Link',
        icon: <LinkIcon />,
        onSelect: () => run({kind: 'copyLink', url: req.linkURL}),
      });
    }

    if (req.selectionText.length > 0) {
      entries.push({
        type: 'item',
        key: 'select-all',
        label: 'Select All',
        shortcut: keyHint('A'),
        icon: <TextSelectIcon />,
        disabled: !req.editFlags.canSelectAll,
        onSelect: () => run({kind: 'selectAll'}),
      });
    }
  }

  if (req.isDev) {
    if (entries.length > 0) entries.push({type: 'separator', key: 'sep-dev'});
    entries.push({
      type: 'item',
      key: 'inspect',
      label: 'Inspect Element',
      icon: <CodeIcon />,
      onSelect: () => run({kind: 'inspectElement', x: req.x, y: req.y}),
    });
  }

  return entries;
}

/**
 * Renders Electron's fallback right-click context menu (selected text, editable inputs, links without a custom menu)
 * in the app's own menu style instead of the native OS popup.
 */
export function AppContextMenu() {
  const [menu, setMenu] = useState<OpenMenu | null>(null);
  const [pos, setPos] = useState<{left: number; top: number} | null>(null);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const close = useCallback(() => {
    setMenu(null);
    setPos(null);
    setActiveKey(null);
  }, []);

  const runAction = useCallback((action: ContextMenuAction) => {
    void local()?.contextMenuAction(action);
  }, []);

  useEffect(() => {
    return local()?.onContextMenu(req => {
      const entries = buildEntries(req, runAction);

      if (entries.length === 0) {
        close();

        return;
      }

      // Close any open Base UI context menu (e.g. SaveMenu) before showing the fallback menu so they never stack.
      // Only dispatch Escape when another context menu popup is actually open so we don't close dialogs/popovers.
      if (
        document.querySelector('[data-slot="context-menu-content"][data-open]')
      ) {
        window.dispatchEvent(
          new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}),
        );
      }

      setActiveKey(null);
      setPos({left: req.x, top: req.y});
      setMenu({x: req.x, y: req.y, entries});
    });
  }, [close, runAction]);

  // Clamp the popup inside the viewport after it renders at the click coordinates.
  useLayoutEffect(() => {
    if (!menu || !menuRef.current) return;
    const rect = menuRef.current.getBoundingClientRect();
    const left = Math.max(
      VIEWPORT_MARGIN,
      Math.min(menu.x, window.innerWidth - rect.width - VIEWPORT_MARGIN),
    );

    const top = Math.max(
      VIEWPORT_MARGIN,
      Math.min(menu.y, window.innerHeight - rect.height - VIEWPORT_MARGIN),
    );

    setPos(cur =>
      cur && cur.left === left && cur.top === top ? cur : {left, top},
    );
  }, [menu]);

  useEffect(() => {
    if (!menu) return;

    const enabled = menu.entries.filter(
      (e): e is Extract<MenuEntry, {type: 'item'}> =>
        e.type === 'item' && !e.disabled,
    );

    const onMouseDown = (e: MouseEvent) => {
      if (menuRef.current?.contains(e.target as Node)) return;
      close();
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close();

        return;
      }

      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (enabled.length === 0) return;
        e.preventDefault();
        e.stopPropagation();
        const dir = e.key === 'ArrowDown' ? 1 : -1;
        setActiveKey(cur => {
          const idx = enabled.findIndex(item => item.key === cur);
          const next =
            idx === -1
              ? dir === 1
                ? 0
                : enabled.length - 1
              : (idx + dir + enabled.length) % enabled.length;

          return enabled[next]!.key;
        });

        return;
      }

      if (e.key === 'Enter' && activeKey) {
        const chosen = enabled.find(item => item.key === activeKey);
        if (!chosen) return;
        e.preventDefault();
        e.stopPropagation();
        close();
        chosen.onSelect();
      }
    };

    const onContextMenu = (e: MouseEvent) => {
      if (menuRef.current?.contains(e.target as Node)) {
        e.preventDefault();

        return;
      }

      close();
    };

    window.addEventListener('mousedown', onMouseDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('contextmenu', onContextMenu, true);
    window.addEventListener('blur', close);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);

    return () => {
      window.removeEventListener('mousedown', onMouseDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('contextmenu', onContextMenu, true);
      window.removeEventListener('blur', close);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', close, true);
    };
  }, [menu, activeKey, close]);

  if (!menu || !pos) return null;

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      tabIndex={-1}
      data-slot="context-menu-content"
      data-open=""
      style={{left: pos.left, top: pos.top}}
      // Keeps focus in the active input and preserves the text selection while clicking an item.
      onMouseDown={e => e.preventDefault()}
      onMouseLeave={() => setActiveKey(null)}
      className={cn('fixed z-50 min-w-52 overflow-x-hidden', menuPopupClass)}
    >
      {menu.entries.map(entry => {
        if (entry.type === 'separator') {
          return (
            <div
              key={entry.key}
              role="separator"
              data-slot="context-menu-separator"
              className={menuSeparatorClass}
            />
          );
        }

        return (
          <button
            key={entry.key}
            type="button"
            role="menuitem"
            data-slot="context-menu-item"
            disabled={entry.disabled}
            data-disabled={entry.disabled ? '' : undefined}
            data-highlighted={
              !entry.disabled && activeKey === entry.key ? '' : undefined
            }
            onMouseEnter={() => {
              if (!entry.disabled) setActiveKey(entry.key);
            }}
            onClick={() => {
              if (entry.disabled) return;
              close();
              entry.onSelect();
            }}
            className={menuItemClass}
          >
            {entry.icon}
            <span>{entry.label}</span>
            {entry.shortcut && (
              <span className={cn(menuMetaClass, 'pl-4')}>
                {entry.shortcut}
              </span>
            )}
          </button>
        );
      })}
    </div>,
    document.body,
  );
}
