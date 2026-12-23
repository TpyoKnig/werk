import {useCallback, useEffect, useMemo, useState} from 'react';

import {useFeatureFlag} from '@/features/feature-flags';
import {useLatest} from '@/lib/hooks';
import {local} from '@/lib/host';
import {IS_MAC} from '@/lib/platform';
import {useSendKey} from '@/lib/send-key';
import {registerShortcutsCapture} from '@/lib/shortcuts-capture';

import {codeForChar} from './keyboard-layout';
import {
  type KeyboardKey,
  buildKeyboardRows,
  eventToKeyId,
} from './keyboard-map-keys';
import {
  SHORTCUT_CATEGORIES,
  type ShortcutCategory,
  type ShortcutEntry,
  type ShortcutFilter,
  activeKeyIdsForShortcut,
  boundKeyIdsForShortcut,
  buildShortcutEntries,
  filterShortcuts,
  formatAlternateKeys,
  formatShortcutKeys,
  matchesAnyShortcut,
  shortcutsForKey,
} from './shortcut-catalog';
import {useKeyboardLayout} from './use-keyboard-layout';

const MODIFIER_KEY_IDS: ReadonlySet<string> = new Set([
  'shift-left',
  'shift-right',
  'ctrl-left',
  'alt-left',
  'alt-right',
  'meta-left',
  'meta-right',
]);

const MODIFIER_MIRRORS: readonly (readonly [string, string])[] = [
  ['shift-left', 'shift-right'],
  ['meta-left', 'meta-right'],
  ['alt-left', 'alt-right'],
];

const INTERACTIVE_SELECTOR =
  'button, a, input, select, textarea, [role="button"], [role="tab"]';

const TEXT_INPUT_SELECTOR = 'input, textarea, [contenteditable="true"]';

function isInteractiveTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element && Boolean(target.closest(INTERACTIVE_SELECTOR))
  );
}

function isTextInputTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element && Boolean(target.closest(TEXT_INPUT_SELECTOR))
  );
}

function collectKeyIds(
  entries: readonly ShortcutEntry[],
  isMac: boolean,
  includeModifierMirrors = false,
  keyIdsOf = activeKeyIdsForShortcut,
): ReadonlySet<string> {
  const ids = new Set<string>();

  for (const entry of entries) {
    for (const keyId of keyIdsOf(entry, isMac)) {
      ids.add(keyId);
    }
  }

  if (includeModifierMirrors) {
    for (const [left, right] of MODIFIER_MIRRORS) {
      if (ids.has(left)) ids.add(right);
    }
  }

  return ids;
}

function categoryLabel(category: ShortcutCategory): string {
  return (
    SHORTCUT_CATEGORIES.find(item => item.id === category)?.label ?? category
  );
}

function matchesSearch(
  entry: ShortcutEntry,
  normalizedQuery: string,
  isMac: boolean,
): boolean {
  if (!normalizedQuery) return true;

  const haystack = [
    entry.label,
    entry.description,
    categoryLabel(entry.category),
    formatShortcutKeys(entry, isMac).join(' '),
    ...formatAlternateKeys(entry, isMac).map(tokens => tokens.join(' ')),
  ]
    .join(' ')
    .toLowerCase();

  return haystack.includes(normalizedQuery);
}

export interface ShortcutFilterTab {
  readonly id: ShortcutFilter;
  readonly label: string;
  readonly count: number;
}

export interface ShortcutGroup {
  readonly id: ShortcutCategory;
  readonly label: string;
  readonly items: readonly ShortcutEntry[];
}

/** State and live keyboard feedback for the Settings → Shortcuts visual keyboard view. */
export function useShortcutsView() {
  const sendKey = useSendKey();
  const voiceControl = useFeatureFlag('voiceControl');
  const isLocal = Boolean(local());
  const layout = useKeyboardLayout();

  const isMac = IS_MAC;
  const [filter, setFilter] = useState<ShortcutFilter>('all');
  const [query, setQuery] = useState('');
  const [selectedShortcutId, setSelectedShortcutId] = useState<string | null>(
    null,
  );

  const [hoveredShortcutId, setHoveredShortcutId] = useState<string | null>(
    null,
  );

  const [hoveredKeyId, setHoveredKeyId] = useState<string | null>(null);
  const [selectedKeyId, setSelectedKeyId] = useState<string | null>(null);
  const [pressedKeys, setPressedKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const entries = useMemo(
    () => buildShortcutEntries({sendKey, voiceControl, local: isLocal, layout}),
    [isLocal, layout, sendKey, voiceControl],
  );

  const rows = useMemo(() => buildKeyboardRows(isMac, layout), [isMac, layout]);

  const keyById = useMemo(() => {
    const map = new Map<string, KeyboardKey>();

    for (const row of rows) {
      for (const key of row) {
        map.set(key.id, key);
      }
    }

    return map;
  }, [rows]);

  const filterTabs = useMemo<readonly ShortcutFilterTab[]>(() => {
    const allPlatform = filterShortcuts(entries, 'all', isMac);
    const tabs: ShortcutFilterTab[] = [
      {id: 'all', label: 'All', count: allPlatform.length},
    ];

    for (const category of SHORTCUT_CATEGORIES) {
      const count = allPlatform.filter(
        entry => entry.category === category.id,
      ).length;

      if (count > 0) {
        tabs.push({id: category.id, label: category.label, count});
      }
    }

    return tabs;
  }, [entries, isMac]);

  const categoryShortcuts = useMemo(
    () => filterShortcuts(entries, filter, isMac),
    [entries, filter, isMac],
  );

  const boundKeyIds = useMemo(
    () => collectKeyIds(categoryShortcuts, isMac, true, boundKeyIdsForShortcut),
    [categoryShortcuts, isMac],
  );

  const normalizedQuery = query.trim().toLowerCase();

  const filteredShortcuts = useMemo(() => {
    const base = selectedKeyId
      ? shortcutsForKey(entries, selectedKeyId, isMac, filter)
      : categoryShortcuts;

    if (!normalizedQuery) return base;

    return base.filter(entry => matchesSearch(entry, normalizedQuery, isMac));
  }, [
    categoryShortcuts,
    entries,
    filter,
    isMac,
    normalizedQuery,
    selectedKeyId,
  ]);

  const groupedShortcuts = useMemo<readonly ShortcutGroup[]>(
    () =>
      SHORTCUT_CATEGORIES.map(category => ({
        ...category,
        items: filteredShortcuts.filter(
          entry => entry.category === category.id,
        ),
      })).filter(group => group.items.length > 0),
    [filteredShortcuts],
  );

  const activeShortcut = useMemo(() => {
    const id = hoveredShortcutId ?? selectedShortcutId;
    if (!id) return null;

    return filteredShortcuts.find(entry => entry.id === id) ?? null;
  }, [filteredShortcuts, hoveredShortcutId, selectedShortcutId]);

  const inspectedKeyId = activeShortcut
    ? null
    : (hoveredKeyId ?? selectedKeyId);

  const inspectedKey = inspectedKeyId
    ? (keyById.get(inspectedKeyId) ?? null)
    : null;

  const inspectedKeyShortcuts = useMemo<readonly ShortcutEntry[]>(() => {
    if (!inspectedKeyId) return [];

    return shortcutsForKey(entries, inspectedKeyId, isMac, filter);
  }, [entries, filter, inspectedKeyId, isMac]);

  // Primary highlight: the exact combo of a hovered/selected shortcut, or the single hovered/selected key.
  const primaryHighlightKeyIds = useMemo<ReadonlySet<string>>(() => {
    if (activeShortcut) {
      return new Set(activeKeyIdsForShortcut(activeShortcut, isMac));
    }

    if (inspectedKeyId) {
      return new Set([inspectedKeyId]);
    }

    return new Set();
  }, [activeShortcut, inspectedKeyId, isMac]);

  // Secondary highlight: partner keys that combine with the currently hovered/selected key.
  const relatedKeyIds = useMemo<ReadonlySet<string>>(() => {
    if (activeShortcut || !inspectedKeyId) return new Set();

    const ids = new Set<string>();

    for (const entry of inspectedKeyShortcuts) {
      for (const keyId of activeKeyIdsForShortcut(entry, isMac)) {
        if (!primaryHighlightKeyIds.has(keyId)) {
          ids.add(keyId);
        }
      }
    }

    return ids;
  }, [
    activeShortcut,
    inspectedKeyId,
    inspectedKeyShortcuts,
    isMac,
    primaryHighlightKeyIds,
  ]);

  const hostShortcuts = useMemo(
    () => filterShortcuts(entries, 'all', isMac),
    [entries, isMac],
  );

  const viewStateRef = useLatest({
    boundKeyIds,
    hostShortcuts,
    hostIsMac: isMac,
    hasActiveFilter: Boolean(
      selectedKeyId || selectedShortcutId || normalizedQuery,
    ),
    layout,
  });

  useEffect(() => {
    // Main takes Cmd+W/N/T/, by the character typed, so light the key that types it on the user's layout.
    const unregisterCapture = registerShortcutsCapture(char => {
      const code = codeForChar(char, viewStateRef.current.layout);
      const keyId = code && eventToKeyId({key: '', code});

      if (keyId && viewStateRef.current.boundKeyIds.has(keyId)) {
        setSelectedShortcutId(null);
        setSelectedKeyId(keyId);
      }
    });

    const onKeydown = (event: KeyboardEvent) => {
      const hasModifier = event.metaKey || event.ctrlKey || event.altKey;

      if (event.key === 'Escape' && viewStateRef.current.hasActiveFilter) {
        event.preventDefault();
        event.stopPropagation();
        setSelectedKeyId(null);
        setSelectedShortcutId(null);
        setQuery('');

        return;
      }

      if (!hasModifier && isTextInputTarget(event.target)) {
        return;
      }

      if (
        !hasModifier &&
        isInteractiveTarget(event.target) &&
        (event.key === 'Enter' || event.key === ' ' || event.key === 'Tab')
      ) {
        return;
      }

      if (!hasModifier && event.key === 'Tab') return;

      const id = eventToKeyId(event);
      if (!id) return;

      const {
        boundKeyIds: currentBoundKeyIds,
        hostShortcuts: currentHostShortcuts,
        hostIsMac: currentHostIsMac,
      } = viewStateRef.current;

      const isBound = currentBoundKeyIds.has(id);

      setPressedKeys(prev => {
        if (prev.has(id)) return prev;
        const next = new Set(prev);
        next.add(id);

        return next;
      });

      if (isBound) {
        setSelectedShortcutId(null);
        setSelectedKeyId(id);
      }

      if (event.key === 'Escape') return;
      // Selected text keeps its keys (Cmd+C copies it), as in the image viewer.
      if (window.getSelection()?.toString()) return;

      if (matchesAnyShortcut(event, currentHostShortcuts, currentHostIsMac)) {
        event.preventDefault();
        event.stopPropagation();
      }
    };

    const onKeyup = (event: KeyboardEvent) => {
      const id = eventToKeyId(event);
      if (!id) return;
      const releasingMeta = id === 'meta-left' || id === 'meta-right';

      setPressedKeys(prev => {
        if (!prev.has(id) && !releasingMeta) return prev;
        const next = new Set(prev);
        next.delete(id);

        if (releasingMeta) {
          for (const key of next) {
            if (!MODIFIER_KEY_IDS.has(key)) next.delete(key);
          }
        }

        return next.size === prev.size ? prev : next;
      });
    };

    const clear = () => {
      setPressedKeys(prev => (prev.size > 0 ? new Set() : prev));
    };

    window.addEventListener('keydown', onKeydown, true);
    window.addEventListener('keyup', onKeyup);
    window.addEventListener('blur', clear);

    return () => {
      unregisterCapture();
      window.removeEventListener('keydown', onKeydown, true);
      window.removeEventListener('keyup', onKeyup);
      window.removeEventListener('blur', clear);
    };
  }, [viewStateRef]);

  const selectFilter = useCallback((next: ShortcutFilter) => {
    setFilter(next);
    setSelectedShortcutId(null);
    setSelectedKeyId(null);
  }, []);

  const toggleKey = useCallback(
    (key: KeyboardKey) => {
      if (!boundKeyIds.has(key.id)) return;
      setSelectedShortcutId(null);
      setSelectedKeyId(prev => (prev === key.id ? null : key.id));
    },
    [boundKeyIds],
  );

  const toggleShortcut = useCallback((entry: ShortcutEntry) => {
    setSelectedShortcutId(prev => (prev === entry.id ? null : entry.id));
  }, []);

  const clearSelection = useCallback(() => {
    setSelectedKeyId(null);
    setSelectedShortcutId(null);
  }, []);

  const clearAllFilters = useCallback(() => {
    setSelectedKeyId(null);
    setSelectedShortcutId(null);
    setQuery('');
    setFilter('all');
  }, []);

  const selectedKey = selectedKeyId
    ? (keyById.get(selectedKeyId) ?? null)
    : null;

  return {
    entries,
    isMac,
    filter,
    query,
    setQuery,
    rows,
    filterTabs,
    filteredCount: filteredShortcuts.length,
    totalCount: categoryShortcuts.length,
    groupedShortcuts,
    boundKeyIds,
    primaryHighlightKeyIds,
    relatedKeyIds,
    pressedKeys,
    selectedKeyId,
    selectedKey,
    selectedShortcutId,
    activeShortcut,
    inspectedKey,
    inspectedKeyShortcuts,
    setHoveredKeyId,
    setHoveredShortcutId,
    selectFilter,
    toggleKey,
    toggleShortcut,
    clearSelection,
    clearAllFilters,
  };
}
