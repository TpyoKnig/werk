import type {
  ModCommand,
  VimCommand,
} from '@n8n-werk/protocol/host-api/vim-keymap';
import {useEffect, useSyncExternalStore} from 'react';

import {CHAT} from '@/features/panes/layout';
import {focusComposerIn, markEscapeUsed, paneContentOf} from '@/lib/focus';
import {useLatest} from '@/lib/hooks';
import {local} from '@/lib/host';
import {IS_MAC} from '@/lib/platform';
import {isShortcutsCaptureActive} from '@/lib/shortcuts-capture';

import {CARD_ARM_MS, focusAfterAnswer, pressCardAnswer} from './cards';
import {
  contextsFor,
  focusKind,
  modeOf,
  type NavRegion,
  regionOf,
  type VimMode,
} from './contexts';
import {hintsFor} from './hints';
import {modCommandOf} from './keymap';
import {
  gateKey,
  isAltAfterChord,
  type KeyRun,
  keyToken,
  matchKeys,
  NO_RUN,
  readKey,
  takeKey,
  tookAltChord,
} from './keys';
import {refreshModeSlot} from './mode-slot';
import {NAV} from './nav-targets';
import {type Direction, type NavLayout, neighbour} from './panes';
import {useUserKeymap} from './user-keymap';

/** What the commands that aren't about focus or scrolling do; the app's own actions, as its shortcuts run them. */
export interface VimActions {
  openPalette(): void;
  switchThread(): void;
  newThread(): void;
  findFile(): void;
  toggleTerminal(): void;
  toggleSidebar(): void;
  nextTab(): void;
  previousTab(): void;
  newWorktree(): void;
}

/** The commands mods add, which the user's `keymap.json` can give keys. */
export interface VimModCommands {
  /** What the mod calls it; undefined while that mod isn't running. */
  title(modId: string, commandId: string): string | undefined;
  /** Runs it, or says why it can't. */
  run(modId: string, commandId: string): void;
}

interface VimState {
  mode: VimMode;
  /** The keys of a longer binding typed so far, e.g. `Space a`; empty when none is under way. */
  pending: string;
  /** What can follow `pending`. */
  hints: readonly {keys: string; label: string}[];
}

const IDLE: VimState = {mode: 'normal', pending: '', hints: []};
let state = IDLE;
const listeners = new Set<() => void>();

function setState(next: Partial<VimState>) {
  state = {...state, ...next};
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
}

/** The mode and the keys half typed, for the indicator. */
export const useVimState = (): VimState =>
  useSyncExternalStore(subscribe, () => state);

/**
 * Where the keyboard lands in the panel: its first visible control, which is the tab that's open. Not its resize
 * handle, nor a control in a view that's hidden behind another tab.
 */
const PANEL_START =
  '[role="tab"][aria-selected="true"], [role="treeitem"], button:not([disabled])';

/** How far `j` and `k` scroll, in px: about three lines. */
const LINE_PX = 60;
/** How many panes in a row a move between panes passes over when they have nothing to stop on. */
const MAX_PANE_HOPS = 3;
/**
 * How long after a thread is opened from normal mode the composer, which takes the keyboard whenever a thread opens,
 * gives it back to the transcript. Without it every `H` or `L` would end in insert mode and the next would be typed.
 */
const STAY_NORMAL_MS = 1500;
/** How long a closing dialog takes to leave the page, and its field with it. */
const FOCUS_SETTLE_MS = 300;

function shown(el: HTMLElement | null | undefined): el is HTMLElement {
  if (!el || el.closest('[inert]')) return false;
  const box = el.getBoundingClientRect();

  return box.width > 0 && box.height > 0 && box.right > 0;
}

/** The app's sidebar, not the one an artefact draws inside its own pane. */
const sidebarEl = () =>
  [...document.querySelectorAll<HTMLElement>(NAV.sidebar)].find(
    el => !el.closest(NAV.paneContent) && shown(el),
  ) ?? null;

function chatEl() {
  const box = document.querySelector<HTMLElement>(NAV.pane(CHAT));

  return shown(box) ? box : null;
}

const transcriptEl = () =>
  chatEl()?.querySelector<HTMLElement>(NAV.transcript) ?? null;

function composerEl() {
  const el = chatEl()?.querySelector<HTMLElement>(NAV.composer);

  return el?.isContentEditable ? el : null;
}

const panelEl = () =>
  [...document.querySelectorAll<HTMLElement>(NAV.panel)].find(shown) ?? null;

function layout(): NavLayout {
  const dock = panelEl()?.dataset.dock;

  return {
    sidebar: Boolean(sidebarEl()),
    composer: Boolean(composerEl()),
    panel:
      dock === 'bottom' || dock === 'left' || dock === 'right' ? dock : null,
  };
}

/** What takes the keyboard when it's put in a region other than the composer. */
function landingIn(region: NavRegion): HTMLElement | null | undefined {
  if (region === 'transcript') return transcriptEl();
  if (region === 'panel')
    return [
      ...(panelEl()?.querySelectorAll<HTMLElement>(PANEL_START) ?? []),
    ].find(shown);

  const side = sidebarEl();

  // The open thread's row, so `j` and `k` start from where the user is.
  return (
    side?.querySelector<HTMLElement>(NAV.activeRow) ??
    side?.querySelector<HTMLElement>(NAV.row)
  );
}

/** Puts the keyboard in a region; false when it isn't on screen or nothing there took the keyboard. */
function focusRegion(region: NavRegion): boolean {
  if (region === 'composer')
    return Boolean(composerEl()) && focusComposerIn(chatEl());

  const el = landingIn(region);
  if (!el) return false;
  el.focus({preventScroll: region === 'transcript'});

  return el.contains(document.activeElement);
}

/** Leaves whatever is being typed in for normal mode: the keyboard goes to the transcript, what's typed stays. */
function toNormal() {
  if (focusRegion('transcript')) return;
  const at = document.activeElement;
  if (at instanceof HTMLElement) at.blur();
}

/** The tab in the strip that shows what `el` is part of; null in the chat, which has the transcript to land on. */
function tabShowing(el: Element): HTMLElement | null {
  const id = paneContentOf(el)?.dataset.paneContent;
  if (!id || id === CHAT) return null;
  const tab = document.querySelector<HTMLElement>(NAV.frontTab(id));

  return shown(tab) ? tab : null;
}

function scroll(by: 'line' | 'half' | 'page' | 'end', sign: 1 | -1): boolean {
  const el = transcriptEl();
  if (!el) return false;

  if (by === 'end') {
    el.scrollTo({top: sign > 0 ? el.scrollHeight : 0});

    return true;
  }

  // A page keeps a few lines of the last one in view, to read on from.
  const px = {
    line: LINE_PX,
    half: el.clientHeight / 2,
    page: Math.max(LINE_PX, el.clientHeight - LINE_PX),
  };

  el.scrollBy({top: sign * px[by]});

  return true;
}

/**
 * Moves the keyboard to another row of the sidebar. Only the rows it steps over are measured, from the one it's on,
 * so a key held down in a long list doesn't lay out every row on each move.
 */
function moveRow(to: 1 | -1 | 'first' | 'last'): boolean {
  const rows = [...(sidebarEl()?.querySelectorAll<HTMLElement>(NAV.row) ?? [])];

  const current = document.activeElement?.closest<HTMLElement>(NAV.row);
  const at = current ? rows.indexOf(current) : -1;
  let index = at + (to === 1 || to === -1 ? to : 0);
  let step = to === -1 ? -1 : 1;
  if (to === 'last') [index, step] = [rows.length - 1, -1];
  else if (to === 'first' || at === -1) [index, step] = [0, 1];

  while (rows[index] && !shown(rows[index])) index += step;
  // Past either end, the keyboard stays on the row it's on.
  const next = rows[index] ?? (shown(current) ? current : undefined);
  next?.focus();

  return Boolean(next);
}

/** Whether `text` is just before the caret, with nothing selected, in a native field or an editable element. */
function typedBeforeCaret(text: string): boolean {
  const field = document.activeElement;

  if (
    field instanceof HTMLInputElement ||
    field instanceof HTMLTextAreaElement
  ) {
    const end = field.selectionStart;

    return (
      end !== null &&
      end === field.selectionEnd &&
      end >= text.length &&
      field.value.slice(end - text.length, end) === text
    );
  }

  const selection = window.getSelection();
  const node = selection?.anchorNode;
  if (!selection?.isCollapsed || !(node instanceof Text)) return false;
  const end = selection.anchorOffset;

  return end >= text.length && node.data.slice(end - text.length, end) === text;
}

/** On the root while the navigation is on; the `vim:` variant (styles/theme.css) and styles/base.css look for it. */
const VIM_ON = 'data-vim-navigation';

/** The commands that answer the card the keyboard is on, and the answer each presses. */
const CARD_ANSWERS = {
  'card.allow': 'allow',
  'card.always': 'always',
  'card.reject': 'reject',
} as const satisfies Partial<Record<VimCommand, string>>;

const isCardCommand = (
  command: VimCommand | ModCommand,
): command is keyof typeof CARD_ANSWERS => Object.hasOwn(CARD_ANSWERS, command);

const DIRECTIONS: Partial<Record<VimCommand, Direction>> = {
  'pane.left': 'left',
  'pane.down': 'down',
  'pane.up': 'up',
  'pane.right': 'right',
};

/**
 * Vim-style navigation: one listener that reads every key before the rest of the window, works out from where the
 * keyboard is whether it's a command (normal mode) or text (insert mode), and runs the command the keymap gives it.
 * It's added after the app's own shortcuts and leaves alone any key one of them took.
 */
export function useVimNavigation(
  enabled: boolean,
  actions: VimActions,
  mods: VimModCommands,
): void {
  const latest = useLatest(actions);
  const latestMods = useLatest(mods);
  // The user's keymap.json over the default keys; saving the file starts the listener again with the new ones.
  const {keymap} = useUserKeymap(enabled);

  useEffect(() => {
    if (!enabled) return;

    let run: KeyRun = NO_RUN;
    let stayNormalUntil = 0;
    /** As `stayNormalUntil`, after stepping to another tab, whose page may take the keyboard: a field, a terminal. */
    let stayFromFieldsUntil = 0;
    /** What the keyboard was kept from, on its tab instead: Enter there goes in. */
    let keptFrom: {tab: HTMLElement; el: HTMLElement} | null = null;
    /** When the keyboard last came onto a waiting card from outside it. */
    let onCardSince = document.activeElement?.closest(NAV.card)
      ? performance.now()
      : 0;

    /** Looks taken again later; cleared with the listener, so none lands after it's gone. */
    const timers = new Set<number>();

    const later = (fn: () => void, ms: number) => {
      const id = window.setTimeout(() => {
        timers.delete(id);
        fn();
      }, ms);

      timers.add(id);
    };

    /** Follows a run of keys; one typed in a field isn't shown, or every `j` typed would flash the hint. */
    const setRun = (next: KeyRun, contexts: Parameters<typeof hintsFor>[1]) => {
      run = next;
      const pending = next.typed > 0 ? '' : next.keys;
      if (pending === state.pending) return;

      const titleOf = (id: VimCommand | ModCommand) => {
        const mod = modCommandOf(id);

        return mod
          ? latestMods.current.title(mod.modId, mod.commandId)
          : undefined;
      };

      setState({pending, hints: hintsFor(keymap, contexts, pending, titleOf)});
    };

    const endRun = () => setRun(NO_RUN, []);

    /**
     * A key for something else: what it does puts the keyboard where it wants, as Cmd+N in the new thread's composer,
     * which a thread just opened with `H` or `L` mustn't take back for normal mode.
     */
    const endTheirs = () => {
      stayNormalUntil = 0;
      stayFromFieldsUntil = 0;
      endRun();
    };

    const syncMode = () => {
      const mode = modeOf(document.activeElement);
      if (mode !== state.mode) setState({mode});
      refreshModeSlot();
    };

    /** Opens a thread's row and stays in normal mode, on its transcript. */
    const openThreadRow = (row: HTMLElement) => {
      stayNormalUntil = performance.now() + STAY_NORMAL_MS;
      row.click();
      toNormal();
    };

    const stepThread = (step: 1 | -1): boolean => {
      const rows = [
        ...(sidebarEl()?.querySelectorAll<HTMLElement>(NAV.threadRow) ?? []),
      ];

      const at = rows.findIndex(row => row.closest(NAV.active));
      // With no thread open (a new one, a page), the list is entered from the end the key points away from.
      const next = at === -1 ? rows.at(step > 0 ? 0 : -1) : rows[at + step];
      if (next) openThreadRow(next);

      // At either end of the list the key is still the command's, and does nothing.
      return rows.length > 0;
    };

    const openRow = (): boolean => {
      const row = document.activeElement?.closest<HTMLElement>(NAV.row);
      if (!row) return false;
      if (row.closest(NAV.inThreadRow)) openThreadRow(row);
      else row.click();

      return true;
    };

    /**
     * The app's own action for a command, which always has something to do and puts the keyboard where it wants (the
     * palette, a new thread's composer, the terminal), ending any stay in normal mode from a thread just opened.
     */
    const act = (action: keyof VimActions) => () => {
      stayNormalUntil = 0;
      stayFromFieldsUntil = 0;
      latest.current[action]();

      return true;
    };

    /** Steps to another tab and stays in normal mode, so `g t` again goes on to the one after. */
    const stepTab = (action: 'nextTab' | 'previousTab') => () => {
      // Off the tab it was kept on, which is about to be behind another.
      if (keptFrom && document.activeElement === keptFrom.tab)
        keptFrom.tab.blur();
      keptFrom = null;
      act(action)();
      stayFromFieldsUntil = performance.now() + STAY_NORMAL_MS;

      return true;
    };

    /** Keeps the keyboard out of what just took it: on its tab, or on the transcript for the chat's composer. */
    const keepFrom = (el: Element) => {
      const tab = tabShowing(el);

      if (tab && el instanceof HTMLElement) {
        keptFrom = {tab, el};
        tab.focus({preventScroll: true});
      } else toNormal();
    };

    /** Enter on the tab the keyboard was kept on goes into what it shows; false anywhere else. */
    const enterKept = (): boolean => {
      if (!keptFrom || document.activeElement !== keptFrom.tab) return false;
      const {tab, el} = keptFrom;
      keptFrom = null;
      if (!el.isConnected || tabShowing(el) !== tab) return false;
      stayFromFieldsUntil = 0;
      el.focus();

      return true;
    };

    /** What each command does, but for the four that move between panes; false when there was nothing to do. */
    const commands: Partial<Record<VimCommand, () => boolean>> = {
      'mode.insert': () => {
        stayNormalUntil = 0;
        stayFromFieldsUntil = 0;

        return focusRegion('composer');
      },
      'thread.previous': () => stepThread(-1),
      'thread.next': () => stepThread(1),
      'thread.new': act('newThread'),
      'thread.switch': act('switchThread'),
      'sidebar.toggle': () => {
        // Hidden with the keyboard in it, the sidebar would take the keyboard along.
        if (sidebarEl()?.contains(document.activeElement)) toNormal();
        latest.current.toggleSidebar();

        return true;
      },
      'palette.open': act('openPalette'),
      'tab.next': stepTab('nextTab'),
      'tab.previous': stepTab('previousTab'),
      'worktree.new': act('newWorktree'),
      'file.find': act('findFile'),
      'terminal.toggle': act('toggleTerminal'),
      'sidebar.down': () => moveRow(1),
      'sidebar.up': () => moveRow(-1),
      'sidebar.first': () => moveRow('first'),
      'sidebar.last': () => moveRow('last'),
      'sidebar.open': openRow,
      'sidebar.newThread': act('newThread'),
      'scroll.down': () => scroll('line', 1),
      'scroll.up': () => scroll('line', -1),
      'scroll.halfDown': () => scroll('half', 1),
      'scroll.halfUp': () => scroll('half', -1),
      'scroll.pageDown': () => scroll('page', 1),
      'scroll.pageUp': () => scroll('page', -1),
      'scroll.top': () => scroll('end', -1),
      'scroll.bottom': () => scroll('end', 1),
    };

    /** Presses a card's answer; not for a card that only just took the keyboard, whose key goes on as if it weren't. */
    const answerCard = (command: keyof typeof CARD_ANSWERS): boolean => {
      if (performance.now() - onCardSince < CARD_ARM_MS) return false;
      const card = document.activeElement?.closest(NAV.card);
      const answer = CARD_ANSWERS[command];
      if (!card || !pressCardAnswer(answer)) return false;

      // A card that kept the keyboard while it answers (a proposal saving) hands it on, as the approval card does;
      // Always allow may only have opened its list of rules.
      if (answer !== 'always' && card.contains(document.activeElement))
        focusAfterAnswer(card);

      return true;
    };

    /** Runs a command; false when there was nothing for it to do, and the key goes on to the page. */
    const runCommand = (
      id: VimCommand | ModCommand,
      from: NavRegion | null,
    ): boolean => {
      const mod = modCommandOf(id);

      if (mod) {
        latestMods.current.run(mod.modId, mod.commandId);

        return true;
      }

      const command = id as VimCommand;
      if (isCardCommand(command)) return answerCard(command);
      const direction = DIRECTIONS[command];
      if (!direction) return commands[command]?.() ?? false;
      const panes = layout();
      let to = neighbour(from ?? 'transcript', direction, panes);

      // A pane with nothing to stop on (a workspace's list with no thread yet) is passed over for the one beyond.
      for (let hops = 0; to !== null && hops < MAX_PANE_HOPS; hops++) {
        // Asked for by name, the composer keeps the keyboard even just after a thread was opened.
        if (to === 'composer') stayNormalUntil = stayFromFieldsUntil = 0;
        if (focusRegion(to)) return true;
        to = neighbour(to, direction, panes);
      }

      return false;
    };

    const onKey = (e: KeyboardEvent) => {
      const gate = gateKey(e, {
        mac: IS_MAC,
        local: Boolean(local()),
        recording: isShortcutsCaptureActive(),
        menuOpen: Boolean(document.querySelector(NAV.openMenu)),
        pushToTalk: document.documentElement.matches(NAV.pushToTalk),
      });

      if (gate !== 'read') {
        if (gate === 'theirs') endTheirs();

        return;
      }

      const token = keyToken(e);
      if (!token) return;
      const target = e.target instanceof Element ? e.target : null;
      const region = regionOf(target);
      const contexts = contextsFor(target, region);
      const typing = focusKind(target) === 'typing';
      const step = readKey(
        keymap,
        contexts,
        run,
        token,
        performance.now(),
        typing,
        IS_MAC,
      );

      if (step.kind === 'pending') {
        if (step.take) takeKey(e);
        setRun(step.run, contexts);

        return;
      }

      endRun();

      if (step.kind === 'none') {
        // A run of keys that leads nowhere is dropped whole, its last key with it.
        if (step.take || (token === 'Enter' && enterKept())) takeKey(e);

        return;
      }

      if (step.untype) {
        // The run's characters were typed as they came (`j` of `j k`): take them back, unless the caret has moved
        // since, when they're the user's text and the last key is typed after them.
        if (!typedBeforeCaret(step.untype)) return;
        takeKey(e);
        // The composer follows edits through its input events, which this sends as a key press would.
        for (let i = 0; i < step.untype.length; i += 1)
          document.execCommand('delete');

        if (step.command === 'mode.normal') {
          toNormal();

          return;
        }
      } else if (step.completes) {
        // The last key of a run that was taken as it came (`C-q a b`) is never typed, whatever the command does.
        takeKey(e);

        if (step.command === 'mode.normal') {
          toNormal();

          return;
        }
      } else if (step.command === 'mode.normal') {
        // Escape first closes what the composer has open (the `/` list, the focus editor), which marks the key as
        // taken; only an Escape nothing wanted leaves for normal mode.
        later(() => {
          if (e.defaultPrevented || document.activeElement !== target) return;
          // So it isn't also the first of the two that stop the agent.
          markEscapeUsed(e);
          toNormal();
        }, 0);

        return;
      }

      // Holding a card key (e.g. Shift+A) must not confirm on key repeat after opening a rule list, and a mod's
      // command, which can do anything, runs once however long its key is held.
      if (
        e.repeat &&
        (isCardCommand(step.command) || modCommandOf(step.command))
      ) {
        takeKey(e);

        return;
      }

      if (runCommand(step.command, region)) {
        takeKey(e);

        return;
      }

      // An Alt chord bound here is Vim mode's even with nothing to do (no pane that way): left to the window, its menu
      // bar on Windows and Linux would read Alt+h as the Help menu's key.
      if (token.startsWith('A-')) {
        takeKey(e);

        return;
      }

      // A card's key with nothing to press there (no Always allow, a card that just arrived) means what it means
      // beside the card: `a` and `A` still start a message.
      if (isCardCommand(step.command) && !step.completes) {
        const beside = matchKeys(
          keymap,
          contexts.filter(context => context !== 'card'),
          '',
          token,
        );

        if (beside.kind === 'run' && runCommand(beside.command, region))
          takeKey(e);
      }
    };

    // Whether a chord with Alt was taken since Alt went down, so its release is kept from the menu bar.
    let altChordTaken = false;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Alt') altChordTaken = false;
      onKey(e);
      if (tookAltChord(e)) altChordTaken = true;
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (isAltAfterChord(e, altChordTaken, IS_MAC)) {
        altChordTaken = false;
        e.preventDefault();
      }

      syncSoon();
    };

    const onFocusIn = (e: FocusEvent) => {
      // A run belongs where it was started.
      endRun();
      const card =
        e.target instanceof Element ? e.target.closest(NAV.card) : null;

      if (
        card &&
        !(e.relatedTarget instanceof Node && card.contains(e.relatedTarget))
      )
        onCardSince = performance.now();

      if (e.target instanceof Element) {
        const kind = focusKind(e.target);

        if (
          performance.now() < stayFromFieldsUntil &&
          (kind === 'typing' || kind === 'own')
        )
          keepFrom(e.target);
        else if (
          performance.now() < stayNormalUntil &&
          e.target.matches(NAV.composer)
        )
          toNormal();
      }

      syncMode();
    };

    // As the focus leaves it's already on the page itself, and normal mode shows at once; where it lands next is
    // looked at when it has. A dialog that closes can take its field off the page a moment later with no event to
    // say so, so each key and click that could have closed one is followed by a second look. Only the last key's
    // looks are kept: typing or holding a key never piles them up.
    let looks: number[] = [];

    const syncSoon = () => {
      syncMode();
      for (const id of looks) window.clearTimeout(id);
      looks = [0, FOCUS_SETTLE_MS].map(ms => window.setTimeout(syncMode, ms));
    };

    // Cmd+W, Cmd+N, Cmd+T, Cmd+, and the tab and workspace keys never reach the page as keys on desktop: main takes
    // them for the app and says so.
    const api = local();
    const offWindowKeys = api
      ? [
          api.onCloseKey(endTheirs),
          api.onNewKey(endTheirs),
          api.onNewTabKey(endTheirs),
          api.onSettingsKey(endTheirs),
          api.onTabKey(endTheirs),
        ]
      : [];

    syncMode();
    // For styles that only apply while it's on (the `vim:` variant), such as the sidebar's focus drawn on a whole row.
    document.documentElement.toggleAttribute(VIM_ON, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('pointerup', syncSoon, true);
    window.addEventListener('focusin', onFocusIn, true);
    window.addEventListener('focusout', syncSoon, true);
    window.addEventListener('pointerdown', endTheirs, true);

    return () => {
      document.documentElement.removeAttribute(VIM_ON);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('pointerup', syncSoon, true);
      window.removeEventListener('focusin', onFocusIn, true);
      window.removeEventListener('focusout', syncSoon, true);
      window.removeEventListener('pointerdown', endTheirs, true);
      for (const off of offWindowKeys) off();
      for (const id of [...timers, ...looks]) window.clearTimeout(id);
      // Told to the indicator too, or a run under way when the keys change would stay on screen.
      setState(IDLE);
    };
  }, [enabled, keymap, latest, latestMods]);
}
