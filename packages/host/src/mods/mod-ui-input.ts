import {
  ModPanelWhen,
  ModStatusPillSlot,
  ModUiTone,
} from '@n8n-werk/protocol/host-api/mods';

import type {
  ModCommandDef,
  ModComposerBannerInput,
  ModPanelDef,
  ModRailPageDef,
  ModStatusPillInput,
  ModThreadBadgeInput,
  ModMenuDef,
} from './types';

/** How many of each a single mod can show, so one mod can't crowd out the app or the others. */
export const MOD_UI_LIMITS = {
  panels: 10,
  railPages: 5,
  commands: 50,
  menuItems: 10,
  badgesPerThread: 3,
  badgedThreads: 1000,
  pillsPerSlot: 3,
  banners: 20,
} as const;

const MAX_ID = 80;
const MAX_PAYLOAD_CHARS = 16_000;

type Raw = Record<string, unknown>;

/*
 * Mods are plain JavaScript, so their types prove nothing at runtime. Everything a mod hands to the UI is
 * copied through here: a value the interface can't draw would otherwise take the whole window down.
 * Each function returns a clean copy, or throws with what's wrong when the item can't be shown at all.
 */

function record(input: unknown): Raw {
  if (!input || typeof input !== 'object')
    throw new Error('expected an object');

  return input as Raw;
}

function optionalText(value: unknown, max: number): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string') return undefined;

  // Cut before the regex and the spread, so a huge string costs nothing.
  const text = value
    .slice(0, max * 8)
    .replace(/\s+/g, ' ')
    .trim();

  const chars = [...text];
  if (chars.length <= max) return text || undefined;

  return `${chars
    .slice(0, max - 1)
    .join('')
    .trimEnd()}…`;
}

function text(value: unknown, field: string, max: number): string {
  const clean = optionalText(value, max);
  if (!clean) throw new Error(`"${field}" must be text`);

  return clean;
}

/** Ids are matched exactly later, so a bad one is refused rather than shortened. */
export function modUiId(value: unknown, field = 'id'): string {
  if (typeof value !== 'string' || !value || value.length > MAX_ID) {
    throw new Error(`"${field}" must be text of 1 to ${MAX_ID} characters`);
  }

  return value;
}

function method<T>(def: Raw, name: string): T | undefined {
  const fn = def[name];

  // Bound to the mod's own object, which it may read from through `this`.
  return typeof fn === 'function' ? (fn.bind(def) as T) : undefined;
}

function tone(value: unknown): ModUiTone {
  const parsed = ModUiTone.safeParse(value);

  return parsed.success ? parsed.data : 'neutral';
}

function page(def: Raw): ModRailPageDef {
  const badge = def.badge;

  return {
    id: modUiId(def.id),
    title: text(def.title, 'title', 40),
    icon: optionalText(def.icon, 64),
    badge:
      typeof badge === 'number' && Number.isFinite(badge)
        ? badge
        : optionalText(badge, 12),
    order:
      typeof def.order === 'number' && Number.isFinite(def.order)
        ? def.order
        : undefined,
    render: method(def, 'render'),
    renderHtml: method(def, 'renderHtml'),
    htmlFile: typeof def.htmlFile === 'string' ? def.htmlFile : undefined,
  };
}

export function cleanRailPage(input: unknown): ModRailPageDef {
  return page(record(input));
}

export function cleanPanel(input: unknown): ModPanelDef {
  const def = record(input);
  const when = ModPanelWhen.safeParse(def.when);

  return {...page(def), when: when.success ? when.data : 'always'};
}

export function cleanCommand(input: unknown): ModCommandDef {
  const def = record(input);
  const run = method<ModCommandDef['run']>(def, 'run');
  if (!run) throw new Error('"run" must be a function');

  return {
    id: modUiId(def.id),
    title: text(def.title, 'title', 80),
    subtitle: optionalText(def.subtitle, 120),
    icon: optionalText(def.icon, 64),
    group: optionalText(def.group, 40),
    run,
  };
}

export function cleanMenu(input: unknown): ModMenuDef {
  const def = record(input);
  const run = method<ModMenuDef['run']>(def, 'run');
  if (!run) throw new Error('"run" must be a function');

  return {
    id: modUiId(def.id),
    label: text(def.label, 'label', 60),
    icon: optionalText(def.icon, 64),
    run,
  };
}

export function cleanThreadBadge(input: unknown): ModThreadBadgeInput {
  const badge = record(input);

  return {
    label: text(badge.label, 'label', 24),
    icon: optionalText(badge.icon, 64),
    tone: tone(badge.tone),
    tooltip: optionalText(badge.tooltip, 200),
  };
}

export function cleanStatusPill(input: unknown): ModStatusPillInput {
  const pill = record(input);
  const slot = ModStatusPillSlot.safeParse(pill.slot);

  if (!slot.success) {
    throw new Error(
      `"slot" must be one of ${ModStatusPillSlot.options.join(', ')}`,
    );
  }

  return {
    slot: slot.data,
    label: text(pill.label, 'label', 40),
    detail: optionalText(pill.detail, 120),
    icon: optionalText(pill.icon, 64),
    tone: tone(pill.tone),
    ...(pill.rpcMethod === undefined
      ? {}
      : {
          rpcMethod: modUiId(pill.rpcMethod, 'rpcMethod'),
          rpcPayload: payload(pill.rpcPayload),
        }),
  };
}

export function cleanComposerBanner(input: unknown): ModComposerBannerInput {
  const banner = record(input);
  const action =
    banner.action === undefined ? undefined : record(banner.action);

  return {
    text: text(banner.text, 'text', 80),
    detail: optionalText(banner.detail, 120),
    icon: optionalText(banner.icon, 64),
    tone: tone(banner.tone),
    // Refused when wrong, not ignored: a banner for one thread mustn't end up in all of them.
    threadId:
      banner.threadId === undefined
        ? undefined
        : modUiId(banner.threadId, 'threadId'),
    action: action && {
      label: text(action.label, 'action.label', 24),
      rpcMethod: modUiId(action.rpcMethod, 'action.rpcMethod'),
      rpcPayload: payload(action.rpcPayload),
    },
  };
}

/** A copy that is known to reach the window, which can't receive functions or endless data. */
function payload(value: unknown): unknown {
  if (value === undefined) return undefined;

  let copy: unknown;
  let size: number;

  try {
    copy = structuredClone(value);
    size = JSON.stringify(copy)?.length ?? 0;
  } catch {
    throw new Error('"rpcPayload" must be plain data');
  }

  if (size > MAX_PAYLOAD_CHARS) throw new Error('"rpcPayload" is too large');

  return copy;
}
