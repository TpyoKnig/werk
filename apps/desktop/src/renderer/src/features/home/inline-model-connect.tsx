import type {AppSettings} from '@n8n-werk/protocol/host-api/types';
import {SettingsIcon} from 'lucide-react';
import {type ReactNode, useEffect, useState} from 'react';

import {Mascot} from '@/components/mascot';
import {ConnectStep} from '@/features/onboarding/connect-step';
import {ModelStep} from '@/features/onboarding/model-step';
import {useModelConnect} from '@/features/onboarding/use-model-connect';

import {PixelDither} from './home';

/**
 * Shown when no models are enabled yet, so you can connect one without leaving the workspace. Uses onboarding's own
 * connect and model steps, so both look and behave the same.
 */
export function InlineModelConnect({
  settings,
  onSettings,
  onOpenSettings,
  onStart,
  onConnected,
}: {
  settings: AppSettings;
  onSettings: (settings: AppSettings) => void;
  onOpenSettings: () => void;
  /** A connection attempt began; saving a key can add models before the key is checked. */
  onStart?: () => void;
  /** A model is connected and set as the default. */
  onConnected?: () => void;
}): ReactNode {
  const mc = useModelConnect({settings, onSettings});
  const [pickingModel, setPickingModel] = useState(false);
  const {busy} = mc;

  useEffect(() => {
    if (busy) onStart?.();
  }, [busy, onStart]);

  const finished = () => {
    // Let "Using <model>" show for a beat, as onboarding does.
    setTimeout(() => onConnected?.(), 650);
  };

  const settingsLink = (
    <button
      type="button"
      disabled={mc.busy}
      onClick={onOpenSettings}
      className="inline-flex items-center gap-1.5 text-[13px] text-muted-soft transition-colors hover:text-ink disabled:opacity-50"
    >
      <SettingsIcon className="size-3.5" />
      Open model settings
    </button>
  );

  return (
    <div className="relative isolate flex min-h-full w-full animate-[rise-in_260ms_var(--ease-out)] flex-col items-center px-6 pt-[clamp(32px,10vh,96px)] pb-10">
      <PixelDither />

      <div className="flex w-full flex-col items-center">
        <Mascot size={64} expression="default" />
        <div className="mt-4 flex w-full flex-col items-center">
          {pickingModel ? (
            <>
              <ModelStep
                provider={mc.provider}
                catalog={mc.catalog}
                modelId={mc.modelId}
                setModelId={mc.setModelId}
                busy={mc.busy}
                error={mc.error}
                onNext={() =>
                  void mc.chooseModel().then(ok => {
                    if (ok) finished();
                  })
                }
              />
              <button
                type="button"
                disabled={mc.busy}
                onClick={() => setPickingModel(false)}
                className="mt-4 text-[13px] text-muted-soft transition-colors hover:text-ink disabled:opacity-50"
              >
                Back
              </button>
            </>
          ) : (
            <ConnectStep
              provider={mc.provider}
              providerName={mc.providerInfo.name}
              keyUrl={mc.providerInfo.keyUrl}
              shownTabs={mc.shownTabs}
              allProviders={mc.allProviders}
              authMode={mc.authMode}
              onAuthModeChange={mc.handleAuthModeChange}
              apiKey={mc.apiKey}
              baseURL={mc.baseURL}
              bedrockRegion={mc.bedrockRegion}
              onBedrockRegionChange={mc.setBedrockRegion}
              bedrockModelId={mc.bedrockModelId}
              onBedrockModelIdChange={mc.setBedrockModelId}
              claudeConfigDir={mc.claudeConfigDir}
              connectedConfigDir={mc.connectedConfigDir}
              onClaudeConfigDirChange={mc.handleClaudeConfigDirChange}
              showOthers={mc.showOthers}
              onShowOthersChange={mc.setShowOthers}
              onPickProvider={id => mc.pickProvider(id)}
              onKeyChange={mc.handleKeyChange}
              onBaseURLChange={mc.handleBaseURLChange}
              connected={mc.connected}
              connectedModel={mc.connectedModel}
              connectedProviders={mc.connectedProviders}
              connectedAccount={mc.connectedAccount}
              detectedClaudeSession={mc.detectedClaudeSession}
              busy={mc.busy}
              locked={mc.locked}
              error={mc.error}
              errorInfo={mc.errorInfo}
              manualChatGpt={mc.manualChatGpt}
              manualCallbackUrl={mc.manualCallbackUrl}
              onManualCallbackUrlChange={mc.setManualCallbackUrl}
              onConnect={() =>
                void mc.connect().then(outcome => {
                  if (outcome === 'pick-model') setPickingModel(true);
                  else if (outcome === 'done') finished();
                })
              }
              onCancelSignIn={mc.cancelSignIn}
              onContinue={() => {
                if (mc.needsModel) setPickingModel(true);
                else
                  void mc.run(async () => {
                    await mc.makeConnectionDefault();
                    onConnected?.();
                  });
              }}
              footer={settingsLink}
            />
          )}
          {!pickingModel && mc.showOthers && (
            <button
              type="button"
              onClick={() => mc.setShowOthers(false)}
              className="mt-4 text-[13px] text-muted-soft transition-colors hover:text-ink"
            >
              Back
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
