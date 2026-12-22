import type {
  ModComposerBannerContribution,
  ModUiTone,
} from '@n8n-werk/protocol/host-api/mods';
import {LoaderIcon, XIcon} from 'lucide-react';
import {createElement, useState} from 'react';

import {
  ComposerTab,
  TAB_ACTION,
  TAB_ACTION_OUTLINE,
  TabIconAction,
} from '@/components/composer-tab';
import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {notify} from '@/lib/notify';
import {cn} from '@/lib/utils';

import {bannerKey, bannerPayload, pickBanner} from './mod-banner';
import {ModBoundary} from './mod-boundary';
import {modErrorText} from './mod-display';
import {modIcon, useModUiContext} from './use-mod-ui';

const ICON_TONE: Record<ModUiTone, string> = {
  neutral: 'text-muted-ink',
  good: 'text-success-ink',
  warn: 'text-warning-ink',
  bad: 'text-error-ink',
};

function Banner({
  banner,
  threadId,
  projectId,
  onDismiss,
}: {
  banner: ModComposerBannerContribution;
  threadId?: string;
  projectId?: string;
  onDismiss: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const {action} = banner;

  async function run() {
    if (!action || busy) return;
    setBusy(true);

    try {
      await host.modsRpc({
        id: banner.modId,
        method: action.rpcMethod,
        payload: bannerPayload(action.rpcPayload, {threadId, projectId}),
      });
    } catch (err) {
      notify(
        modErrorText(banner.modName, action.label, ipcErrorMessage(err)),
        'error',
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <ComposerTab data-mod-banner={`${banner.modId}:${banner.id}`}>
      {/* The buttons drop to their own row when there isn't room for them beside a readable message. */}
      <div className="flex min-h-8 flex-wrap items-center gap-x-1.5 gap-y-1 py-1 pr-2 pl-4">
        <div className="flex min-w-0 flex-1 basis-[200px] items-center gap-1.5">
          {createElement(modIcon(banner.icon), {
            size: 12,
            'aria-hidden': true,
            className: cn('shrink-0', ICON_TONE[banner.tone]),
          })}
          <span
            role="status"
            title={[banner.text, banner.detail].filter(Boolean).join(' · ')}
            className="min-w-0 truncate text-muted-ink"
          >
            <span className="font-medium text-ink">{banner.text}</span>
            {banner.detail && <> · {banner.detail}</>}
          </span>
        </div>
        <div className="ml-auto flex max-w-full min-w-0 items-center gap-1.5">
          {/* Says who is speaking, so a mod's message can't pass for the app's own. */}
          <span className="max-w-[120px] min-w-0 truncate px-1 text-muted-soft">
            {banner.modName}
          </span>
          <TabIconAction label="Dismiss" onClick={onDismiss}>
            <XIcon size={13} />
          </TabIconAction>
          {action && (
            <button
              type="button"
              aria-disabled={busy || undefined}
              aria-busy={busy || undefined}
              onClick={() => void run()}
              className={cn(
                TAB_ACTION,
                TAB_ACTION_OUTLINE,
                'shrink-0',
                busy && 'cursor-default opacity-60',
              )}
            >
              {busy && (
                <LoaderIcon
                  size={12}
                  aria-hidden="true"
                  className="motion-safe:animate-spin"
                />
              )}
              {action.label}
            </button>
          )}
        </div>
      </div>
    </ComposerTab>
  );
}

/** The most pressing message a mod has for this thread, above the message box. One at a time. */
export function ModComposerBanner({
  threadId,
  projectId,
}: {
  threadId?: string | null;
  projectId?: string | null;
}) {
  const {snapshot, dismissedBanners, dismissBanner} = useModUiContext();
  const banner = pickBanner(
    snapshot.composerBanners,
    threadId,
    dismissedBanners,
  );

  if (!banner) return null;
  const key = bannerKey(banner);

  return (
    <ModBoundary
      key={`${threadId ?? 'new'}:${key}`}
      name={banner.modId}
      resetKey={banner}
    >
      <Banner
        banner={banner}
        threadId={threadId ?? undefined}
        projectId={projectId ?? undefined}
        onDismiss={() => dismissBanner(key)}
      />
    </ModBoundary>
  );
}
