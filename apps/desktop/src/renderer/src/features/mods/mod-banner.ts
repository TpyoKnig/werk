import type {ModComposerBannerContribution} from '@n8n-werk/protocol/host-api/mods';

import {URGENCY} from './mod-display.ts';

/** What a dismissal covers: this message. The detail isn't part of it, so it can count up without coming back. */
export function bannerKey(banner: ModComposerBannerContribution): string {
  return JSON.stringify([
    banner.modId,
    banner.id,
    banner.threadId ?? null,
    banner.tone,
    banner.text,
  ]);
}

/** The one banner to show in a thread: the most urgent, then one about this thread, then the oldest. */
export function pickBanner(
  banners: readonly ModComposerBannerContribution[],
  threadId: string | null | undefined,
  dismissed: ReadonlySet<string>,
): ModComposerBannerContribution | null {
  const shown = banners.filter(
    b =>
      (b.threadId === undefined || b.threadId === threadId) &&
      !dismissed.has(bannerKey(b)),
  );

  const rank = (b: ModComposerBannerContribution) =>
    URGENCY[b.tone] * 2 + (b.threadId === undefined ? 1 : 0);

  return shown.sort((a, b) => rank(a) - rank(b))[0] ?? null;
}

/** Forgets dismissals of banners that are gone, so the same problem shows again when it comes back. */
export function keepDismissed(
  dismissed: ReadonlySet<string>,
  banners: readonly ModComposerBannerContribution[],
): ReadonlySet<string> {
  if (dismissed.size === 0) return dismissed;
  const current = new Set(banners.map(bannerKey));
  const kept = [...dismissed].filter(key => current.has(key));

  return kept.length === dismissed.size ? dismissed : new Set(kept);
}

/** What a banner's button sends: the mod's own payload, with the thread it was pressed in. */
export function bannerPayload(
  payload: unknown,
  context: {threadId?: string; projectId?: string},
): unknown {
  if (payload === undefined || payload === null) return context;
  if (typeof payload !== 'object' || Array.isArray(payload)) return payload;

  return {...context, ...payload};
}
