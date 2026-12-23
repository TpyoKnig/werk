import type {AppSettings, SessionInfo} from '@n8n-werk/protocol/host-api/types';

import {ApprovalsPicker, NetworkPicker} from '@/components/access-pickers';
import {
  ModelEffortPicker,
  PickerOption,
  PickerSection,
} from '@/components/model-effort-picker';
import {Button} from '@/components/ui/button';
import {ModStatusPills} from '@/features/mods';
import {host} from '@/lib/host';
import {contextLimitOptions, formatTokens} from '@/lib/model-format';

type ModelInfo = AppSettings['models'][number];

/** The model, reasoning effort, approval policy and network pickers in the composer's footer. */
export function ComposerControls({
  settings,
  session,
  onSettings,
  onAddModel,
  openModelSignal,
  hideNetwork,
}: {
  settings: AppSettings;
  session: SessionInfo;
  onSettings: (settings: AppSettings) => void;
  onAddModel: () => void;
  openModelSignal?: number;
  hideNetwork?: boolean;
}) {
  // In a thread the choice is that thread's alone; before the first message there's no thread yet, so it sets the
  // defaults the next thread starts with.
  const threadId = session.threadId;
  const models = settings.models.filter(m => m.keySource !== 'missing');
  const selected = models.find(m => m.id === session.modelId);
  const favorites = settings.favoriteModels;
  const favoriteOf = (id: string) => favorites.find(f => f.modelId === id);

  const isFast = (m: ModelInfo) =>
    Boolean(
      m.supportsFast &&
      (threadId && m.id === selected?.id && session.threadFast != null
        ? session.threadFast
        : m.fast),
    );

  const updateFavoriteDefaults = async (
    modelId: string,
    patch: {
      effort?: string | null;
      contextLimit?: number | null;
      fast?: boolean | null;
    },
  ) => {
    if (!favoriteOf(modelId)) return;
    const nextFavorites = favorites.map(f =>
      f.modelId === modelId ? {...f, ...patch} : f,
    );

    onSettings(await host.updateSettings({favoriteModels: nextFavorites}));
  };

  const toggleFavorite = async (modelId: string) => {
    const m = models.find(x => x.id === modelId);
    if (!m) return;
    const exists = Boolean(favoriteOf(modelId));
    const nextFavorites = exists
      ? favorites.filter(f => f.modelId !== modelId)
      : (() => {
          const isCurrent = m.id === selected?.id;
          const currentEffort = isCurrent
            ? ((threadId ? session.threadEffort : null) ?? m.effort)
            : m.effort;

          const currentContext = isCurrent
            ? ((threadId ? session.threadContextLimit : null) ?? m.contextLimit)
            : m.contextLimit;

          return [
            ...favorites,
            {
              modelId: m.id,
              effort: currentEffort ?? null,
              contextLimit:
                currentContext != null
                  ? Math.min(currentContext, m.contextWindow)
                  : null,
              ...(m.supportsFast ? {fast: isFast(m)} : {}),
            },
          ];
        })();

    onSettings(await host.updateSettings({favoriteModels: nextFavorites}));
  };

  const selectModel = async (model: ModelInfo, effort: string | null) => {
    const switching = model.id !== selected?.id;
    const fav = favoriteOf(model.id);

    if (threadId) {
      // The picker gives null for the model's own level; the thread keeps that level, not "whatever the model says".
      const level = switching
        ? (fav?.effort ?? effort ?? model.effort)
        : (effort ?? model.effort);

      const fast =
        switching && model.supportsFast && fav?.fast != null
          ? fav.fast
          : undefined;

      let next = await host.settings({
        type: 'settings.selectModel',
        modelId: model.id,
        threadId,
        ...(level && {effort: level}),
        ...(fast !== undefined && {fast}),
      });

      if (switching && fav?.contextLimit != null) {
        next = await host.settings({
          type: 'settings.setThreadContext',
          threadId,
          contextLimit: fav.contextLimit,
        });
      }

      onSettings(next);

      if (!switching && fav) {
        await updateFavoriteDefaults(model.id, {effort: level ?? null});
      }

      return;
    }

    const level = switching
      ? (fav?.effort ?? effort ?? model.effort)
      : (effort ?? model.effort);

    let next = await host.selectModel(model.id);
    if (level && level !== model.effort)
      next = await host.updateModel(model.id, {effort: level});
    if (switching && fav && fav.contextLimit !== undefined)
      next = await host.updateModel(model.id, {
        contextLimit: fav.contextLimit,
      });
    if (switching && model.supportsFast && fav?.fast != null)
      next = await host.updateModel(model.id, {fast: fav.fast});
    onSettings(next);

    if (!switching && fav) {
      await updateFavoriteDefaults(model.id, {effort: level ?? null});
    }
  };

  // Older threads follow the app's until changed here, which gives them their own.
  const policy = (threadId && session.threadPolicy) || settings.policy;
  const network = (threadId && session.threadNetwork) || settings.network;

  const setContext = async (m: ModelInfo, value: string) => {
    const n = Number(value);
    const savedLimit = n >= m.contextWindow ? null : n;
    // Kept as a number even at the model's setting, so a later change to the model in Settings doesn't reach it.
    const next = threadId
      ? await host.settings({
          type: 'settings.setThreadContext',
          threadId,
          contextLimit: n,
        })
      : await host.updateModel(m.id, {
          contextLimit: savedLimit,
        });

    onSettings(next);

    if (favoriteOf(m.id)) {
      // A favorite keeps the full window as a number, or it would fall back to the model's lower default cap.
      await updateFavoriteDefaults(m.id, {
        contextLimit: Math.min(n, m.contextWindow),
      });
    }
  };

  const setFast = async (m: ModelInfo, fast: boolean) => {
    const next = threadId
      ? await host.settings({
          type: 'settings.setThreadAccess',
          threadId,
          fast,
        })
      : await host.updateModel(m.id, {fast});

    onSettings(next);

    if (favoriteOf(m.id)) {
      await updateFavoriteDefaults(m.id, {fast});
    }
  };

  const extraPane = (m: ModelInfo) => {
    const current =
      (threadId ? session.threadContextLimit : null) ??
      m.contextLimit ??
      m.contextWindow;

    const sizes = contextLimitOptions(m.contextWindow, current);
    const showSpeed = Boolean(m.supportsFast);
    const showContext = sizes.length >= 2;
    if (!showSpeed && !showContext) return null;
    const fast = isFast(m);

    return (
      <>
        {showSpeed && (
          <>
            <PickerSection>Speed</PickerSection>
            <PickerOption
              label="Standard"
              meta={!m.fast ? 'Default' : undefined}
              checked={!fast}
              onClick={() => void setFast(m, false)}
            />
            <PickerOption
              label="Fast"
              meta={m.fast ? 'Default' : undefined}
              checked={fast}
              onClick={() => void setFast(m, true)}
            />
          </>
        )}
        {showContext && (
          <>
            <PickerSection>Context window</PickerSection>
            {sizes.map(n => (
              <PickerOption
                key={n}
                label={formatTokens(n)}
                checked={n === current}
                onClick={() => void setContext(m, String(n))}
              />
            ))}
          </>
        )}
      </>
    );
  };

  return (
    <>
      {settings.models.length > 0 && (
        <ModelEffortPicker
          openSignal={openModelSignal}
          models={models}
          credentials={settings.credentials}
          defaultModelId={null}
          modelId={selected?.id ?? null}
          effort={threadId ? session.threadEffort : null}
          fast={selected ? isFast(selected) : false}
          favorites={favorites}
          onToggleFavorite={id => void toggleFavorite(id)}
          onChange={({modelId, effort}) => {
            const m = models.find(x => x.id === modelId);
            if (m) void selectModel(m, effort);
          }}
          extra={extraPane}
          mobileExtra={m => {
            const current =
              (threadId ? session.threadContextLimit : null) ??
              m.contextLimit ??
              m.contextWindow;

            const sizes = contextLimitOptions(m.contextWindow, current);
            const showSpeed = Boolean(m.supportsFast);
            const showContext = sizes.length >= 2;
            if (!showSpeed && !showContext) return null;
            const fast = isFast(m);

            return (
              <>
                {showSpeed && (
                  <div className="flex flex-col gap-1.5">
                    <span className="type-caption font-medium text-muted-ink">
                      Speed
                    </span>
                    <div className="flex flex-wrap gap-1.5">
                      {[
                        {label: 'Standard', value: false},
                        {label: 'Fast', value: true},
                      ].map(opt => (
                        <button
                          key={opt.label}
                          type="button"
                          onClick={() => void setFast(m, opt.value)}
                          className={
                            fast === opt.value
                              ? 'rounded-md border border-ink bg-ink px-2.5 py-1 type-caption font-medium text-surface'
                              : 'rounded-md border border-hairline bg-surface px-2.5 py-1 type-caption font-medium text-ink hover:bg-floor-hover'
                          }
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                {showContext && (
                  <div className="flex flex-col gap-1.5">
                    <span className="type-caption font-medium text-muted-ink">
                      Context window
                    </span>
                    <div className="flex flex-wrap gap-1.5">
                      {sizes.map(n => (
                        <button
                          key={n}
                          type="button"
                          onClick={() => void setContext(m, String(n))}
                          className={
                            n === current
                              ? 'rounded-md border border-ink bg-ink px-2.5 py-1 type-caption font-medium text-surface'
                              : 'rounded-md border border-hairline bg-surface px-2.5 py-1 type-caption font-medium text-ink hover:bg-floor-hover'
                          }
                        >
                          {formatTokens(n)}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </>
            );
          }}
          footer={close => (
            <Button
              variant="ghost"
              size="sm"
              className="h-6 px-2 type-caption font-normal text-muted-ink"
              onClick={() => {
                close();
                onAddModel();
              }}
            >
              Manage favorites…
            </Button>
          )}
          mobileFooter={close => (
            <button
              type="button"
              onClick={() => {
                close();
                onAddModel();
              }}
              className="flex w-full items-center rounded-lg px-3 py-2.5 text-left type-small text-muted-ink hover:bg-floor-hover hover:text-ink"
            >
              Manage favorites…
            </button>
          )}
        />
      )}
      <ApprovalsPicker
        iconOnly
        value={policy}
        onChange={async value => {
          if (!value) return;
          onSettings(
            threadId
              ? await host.settings({
                  type: 'settings.setThreadAccess',
                  threadId,
                  policy: value,
                })
              : await host.updateSettings({policy: value}),
          );
        }}
      />
      {!hideNetwork && (
        <NetworkPicker
          iconOnly
          value={network}
          onChange={async value => {
            if (!value) return;
            onSettings(
              threadId
                ? await host.settings({
                    type: 'settings.setThreadAccess',
                    threadId,
                    network: value,
                  })
                : await host.updateSettings({network: value}),
            );
          }}
        />
      )}
      <ModStatusPills slot="composer" className="ml-1" />
    </>
  );
}
