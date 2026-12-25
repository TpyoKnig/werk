import {
  BIFROST_DOC_URL,
  BIFROST_PROVIDER_ID,
  chatGptOAuthSchema,
  chatgptSignIn,
  claudeCliAuthSchema,
  ClaudeCliError,
  claudeCliRefresh,
  claudeSignIn,
  discoverBifrostModels,
  discoverChatGptSubscriptionModels,
  discoverClaudeSubscriptionModels,
  inspectClaudeCliSession,
  listProviders,
  minimalReasoning,
  resolveModel,
  testModelConnection,
} from '@n8n-werk/core';
import type {SettingsRequest, SubscriptionProvider} from '@n8n-werk/protocol';
import type {
  AppSettings,
  SubscriptionSignInStep,
} from '@n8n-werk/protocol/host-api/types';

import type {AppContext} from '../app-context';
import type {Handlers} from '../dispatcher';
import {logger} from '../log';
import {
  applySettings,
  type SettingsDeps,
  startCredentialCheck,
  removeUnusedClaudeSignIn,
} from '../settings-apply';
import {
  isChatGptSubscriptionModel,
  PRESET_PROVIDERS,
} from '../stores/settings-store';

type SettingsHandlers = Pick<
  Handlers,
  | 'getSettings'
  | 'updateSettings'
  | 'getCatalog'
  | 'refreshCatalog'
  | 'getProviders'
  | 'addCredential'
  | 'updateCredential'
  | 'removeCredential'
  | 'testCredential'
  | 'subscriptionCliStatus'
  | 'signInSubscription'
  | 'startSubscriptionSignIn'
  | 'completeSubscriptionSignIn'
  | 'checkSubscriptionSignIn'
  | 'cancelSubscriptionSignIn'
  | 'discoverCredentialModels'
  | 'testModelKey'
  | 'addModels'
  | 'updateModel'
  | 'removeModel'
  | 'selectModel'
  | 'settings'
>;

const log = logger('settings');

const SIGN_IN_EXPIRED = 'This sign-in has expired. Cancel, then sign in again.';

/** A sign-in on a host the user isn't sitting at, waiting for what they bring back from the sign-in page. */
interface RemoteSignIn {
  /** The page the user is to open, once there is one. */
  url?: string;
  /** Takes what they bring back; absent once they have. */
  submit?: (response: string) => void;
  /** How it ended, for a client that wasn't waiting on a call when it did. */
  ended?: {error?: unknown};
  /** The calls waiting for the next step: a resent answer waits beside the one it repeats, and all get the same step. */
  waiters: Set<SignInWaiter>;
}

interface SignInWaiter {
  resolve: (step: SubscriptionSignInStep) => void;
  reject: (err: unknown) => void;
}

export function settingsHandlers(
  ctx: SettingsDeps &
    Pick<
      AppContext,
      | 'env'
      | 'syncFromDisk'
      | 'refreshCatalog'
      | 'cloudChanged'
      | 'broadcastWorkspace'
    > &
    Partial<Pick<AppContext, 'mods'>>,
): SettingsHandlers {
  const {settings, store} = ctx;
  const {activeSignIns} = settings;
  const remoteSignIns = new Map<SubscriptionProvider, RemoteSignIn>();
  const publicSettings = () => settings.toPublic(ctx.catalog);

  /** Signs in and saves the subscription. `prompt` shows the user the page; absent, this computer's browser opens it. */
  async function connectSubscription(
    provider: SubscriptionProvider,
    credentialId?: string,
    prompt?: (url: string, submit: (response: string) => void) => void,
  ): Promise<AppSettings> {
    if (credentialId) {
      settings.refresh();
      settings.assertSubscriptionReconnectTarget(
        credentialId,
        provider,
        provider === 'anthropic'
          ? 'claude-subscription'
          : 'chatgpt-subscription',
      );
    }

    activeSignIns.get(provider)?.abort();
    const controller = new AbortController();
    activeSignIns.set(provider, controller);

    try {
      if (provider === 'anthropic') {
        const previous = credentialId
          ? claudeCliAuthSchema.safeParse(
              settings.subscriptionSecret(credentialId),
            ).data
          : undefined;

        const auth = await claudeSignIn({
          signal: controller.signal,
          previous,
          configDir: ctx.env.subscriptionSignIn?.claudeConfigDir,
          onPrompt: prompt,
        }).catch((err: unknown) => {
          // The UI shows a short message; what Claude Code printed goes to the log in full.
          if (err instanceof ClaudeCliError)
            log.warn(
              `Claude sign-in: ${err.problem}${err.detail ? `\n${err.detail}` : ''}`,
            );
          throw err;
        });

        if (controller.signal.aborted) {
          throw new Error('Claude sign-in was canceled.');
        }

        const id = settings.saveSubscriptionCredential({
          providerId: 'anthropic',
          authKind: 'claude-subscription',
          accountEmail: auth.email,
          accountPlan: auth.plan,
          secretJson: JSON.stringify(auth),
          credentialId,
        });

        if (!credentialId) {
          ctx.telemetry?.track('provider_connected', {
            provider: 'anthropic',
            billing: 'plan',
            source: 'user',
          });
        }

        ctx.threads.invalidateAll();
        startCredentialCheck(ctx, id);
        ctx.broadcastSession(false);
        ctx.broadcastSettings();

        return publicSettings();
      }

      const openExternal = ctx.env.desktop?.openExternal;

      if (!prompt && !openExternal) {
        throw new Error(
          'ChatGPT sign-in requires the desktop app to open your browser.',
        );
      }

      const previous = credentialId
        ? chatGptOAuthSchema.safeParse(
            settings.subscriptionSecret(credentialId),
          ).data
        : undefined;

      const auth = await chatgptSignIn({
        signal: controller.signal,
        hostId: settings.hostId,
        previous,
        openUrl: async (url, submit) =>
          prompt ? prompt(url, submit) : openExternal?.(url),
      });

      if (controller.signal.aborted) {
        throw new Error('ChatGPT sign-in was canceled.');
      }

      const id = settings.saveSubscriptionCredential({
        providerId: 'openai',
        authKind: 'chatgpt-subscription',
        accountEmail: auth.email,
        secretJson: JSON.stringify(auth),
        credentialId,
      });

      if (!credentialId) {
        ctx.telemetry?.track('provider_connected', {
          provider: 'openai',
          billing: 'plan',
          source: 'user',
        });
      }

      ctx.threads.invalidateAll();
      startCredentialCheck(ctx, id);
      ctx.broadcastSession(false);
      ctx.broadcastSettings();

      return publicSettings();
    } finally {
      if (activeSignIns.get(provider) === controller) {
        activeSignIns.delete(provider);
      }

      // Canceled after Claude Code had signed in: nothing shows that sign-in, so it can't stay. A newer one may need it.
      if (provider === 'anthropic' && !activeSignIns.has(provider))
        removeUnusedClaudeSignIn(ctx);
    }
  }

  const catalogList = () => {
    const ids = new Set<string>(PRESET_PROVIDERS);
    for (const c of settings.credentials) ids.add(c.providerId);

    return [...ids].flatMap(id => {
      const p = ctx.catalog[id];
      if (!p) return [];
      const models = p.models.map(
        ({id, name, contextWindow, reasoning, cost, releaseDate, lab}) => ({
          id,
          name,
          contextWindow,
          reasoning,
          cost,
          releaseDate,
          lab,
        }),
      );

      return [{id: p.id, name: p.name, adapter: p.adapter, models}];
    });
  };

  const DEFAULT_VOICE_MODEL_BY_PROVIDER: Record<
    'openai' | 'google' | 'xai',
    string
  > = {
    openai: 'gpt-realtime-2.1',
    google: 'gemini-live-1',
    xai: 'grok-voice-2.0',
  };

  const resolveVoiceModelInfo = (
    voiceModelId: string | null | undefined,
    availableProviders: readonly ('openai' | 'google' | 'xai')[] | undefined,
  ): {provider: string; model: string; is_default_model: boolean} => {
    if (voiceModelId) {
      const slash = voiceModelId.indexOf('/');

      if (slash > 0) {
        return {
          provider: voiceModelId.slice(0, slash),
          model: voiceModelId.slice(slash + 1),
          is_default_model: false,
        };
      }

      return {
        provider: 'unknown',
        model: voiceModelId,
        is_default_model: false,
      };
    }

    const provider = availableProviders?.[0] ?? 'openai';

    return {
      provider,
      model: DEFAULT_VOICE_MODEL_BY_PROVIDER[provider],
      is_default_model: true,
    };
  };

  const apply = (req: SettingsRequest) => {
    applySettings(ctx, req);

    return publicSettings();
  };

  return {
    getSettings() {
      void ctx
        .syncFromDisk()
        .catch(err => console.error('Sync from disk failed:', err));

      return publicSettings();
    },

    settings: apply,

    updateSettings({policy, defaultModelId, ...rest}) {
      // Policy and the default model have their own paths below; everything else goes straight to the store, so a
      // new field in SettingsUpdate is saved without being listed here.
      if (Object.values(rest).some(v => v !== undefined)) {
        const prevFlags = rest.featureFlags
          ? {...settings.featureFlags}
          : undefined;

        const prevVoice =
          rest.voiceModelId !== undefined
            ? (() => {
                const pub = publicSettings();

                return resolveVoiceModelInfo(
                  pub.voiceModelId,
                  pub.voiceAvailableProviders,
                );
              })()
            : undefined;

        settings.update(rest);

        if (rest.telemetryEnabled !== undefined) {
          ctx.telemetry?.setEnabled(settings.telemetryEnabled);
        }

        if (prevFlags) {
          const nextFlags = settings.featureFlags;
          ctx.telemetry?.setSuperProperties({feature_flags: nextFlags});

          for (const [flag, enabled] of Object.entries(nextFlags)) {
            if (prevFlags[flag as keyof typeof prevFlags] !== enabled) {
              ctx.telemetry?.track('feature_flag_changed', {flag, enabled});

              if (flag === 'voiceControl') {
                const pub = publicSettings();
                const voice = resolveVoiceModelInfo(
                  pub.voiceModelId,
                  pub.voiceAvailableProviders,
                );

                ctx.telemetry?.track('voice_mode_toggled', {
                  enabled,
                  ...voice,
                  input_mode: pub.voiceInputMode,
                  spoken_replies: pub.voiceSpokenReplies,
                });
              }
            }
          }

          if (prevFlags.mods !== nextFlags.mods && ctx.mods) {
            void (nextFlags.mods ? ctx.mods.start() : ctx.mods.stop()).catch(
              () => {},
            );
          }
        }

        if (rest.voiceModelId !== undefined) {
          const pub = publicSettings();
          const nextVoice = resolveVoiceModelInfo(
            pub.voiceModelId,
            pub.voiceAvailableProviders,
          );

          if (
            !prevVoice ||
            prevVoice.provider !== nextVoice.provider ||
            prevVoice.model !== nextVoice.model
          ) {
            ctx.telemetry?.track('voice_model_changed', {
              provider: nextVoice.provider,
              model: nextVoice.model,
              ...(prevVoice
                ? {
                    previous_provider: prevVoice.provider,
                    previous_model: prevVoice.model,
                  }
                : {}),
            });
          }
        }

        // Sessions build their subagent tool and memory, and their models, when they're created.
        ctx.threads.invalidateAll();
        // Where threads can run follows the cloud flag and its connection: the sidebar and composer read it.
        if (ctx.cloudChanged()) ctx.broadcastSession();
        else ctx.broadcastSession(false);
        ctx.broadcastWorkspace();
        ctx.broadcastSettings();
      }

      if (policy !== undefined)
        applySettings(ctx, {type: 'settings.setPolicy', policy});
      if (defaultModelId !== undefined)
        applySettings(ctx, {
          type: 'settings.selectModel',
          modelId: defaultModelId,
        });

      return publicSettings();
    },

    // Preset providers, plus any provider the user has a credential for, can have models added from the catalog.
    async getCatalog() {
      await ctx.refreshCatalog();

      return catalogList();
    },

    async refreshCatalog() {
      await ctx.refreshCatalog({force: true});

      return catalogList();
    },

    async getProviders() {
      await ctx.refreshCatalog();

      return listProviders(ctx.catalog).map(
        ({id, name, adapter, baseURL, env}) => ({
          id,
          name,
          adapter,
          baseURL,
          envKey: env[0],
          modelCount: ctx.catalog[id]?.models.length ?? 0,
          docUrl:
            ctx.catalog[id]?.docUrl ??
            (id === BIFROST_PROVIDER_ID ? BIFROST_DOC_URL : undefined),
        }),
      );
    },

    addCredential: credential =>
      apply({type: 'settings.addCredential', credential}),
    updateCredential: (credentialId, update) =>
      apply({type: 'settings.updateCredential', credentialId, update}),
    removeCredential: credentialId =>
      apply({type: 'settings.removeCredential', credentialId}),
    testCredential(credentialId) {
      settings.refresh();
      if (!settings.credentials.some(c => c.id === credentialId))
        throw new Error('Credential not found.');
      startCredentialCheck(ctx, credentialId);

      return publicSettings();
    },
    async subscriptionCliStatus(provider) {
      if (ctx.env.cloudOnly || provider !== 'anthropic') return null;

      return inspectClaudeCliSession();
    },
    async signInSubscription(provider, credentialId) {
      if (ctx.env.cloudOnly) {
        throw new Error(
          'Subscription sign-in is only available on the local desktop app.',
        );
      }

      return connectSubscription(provider, credentialId);
    },
    startSubscriptionSignIn(provider, credentialId) {
      if (!ctx.env.subscriptionSignIn) {
        throw new Error(
          'Subscription sign-in is not available on this server.',
        );
      }

      return new Promise((resolve, reject) => {
        const signIn: RemoteSignIn = {waiters: new Set([{resolve, reject}])};
        const settle = (fn: (w: SignInWaiter) => void) => {
          // resolve and reject only queue their reactions, so nothing re-enters `waiters` mid-loop.
          for (const w of signIn.waiters) fn(w);
          signIn.waiters.clear();
        };

        remoteSignIns.set(provider, signIn);
        void connectSubscription(provider, credentialId, (url, submit) => {
          signIn.url = url;
          signIn.submit = submit;
          settle(w => w.resolve({url}));
        }).then(
          connected => {
            signIn.ended = {};
            settle(w => w.resolve({settings: connected}));
          },
          (error: unknown) => {
            signIn.ended = {error};
            settle(w => w.reject(error));
          },
        );
      });
    },
    checkSubscriptionSignIn(provider) {
      const signIn = remoteSignIns.get(provider);
      const error = signIn?.ended?.error;
      if (error)
        return {error: error instanceof Error ? error.message : String(error)};
      if (signIn?.ended) return {settings: publicSettings()};
      // Unknown here: the host restarted since it began.
      if (!signIn?.url) return {error: SIGN_IN_EXPIRED};

      return {url: signIn.url};
    },
    completeSubscriptionSignIn(provider, response) {
      const signIn = remoteSignIns.get(provider);
      if (!signIn?.url || signIn.ended?.error) throw new Error(SIGN_IN_EXPIRED);
      if (signIn.ended) return {settings: publicSettings()};

      // Throws on a mistyped address, leaving the sign-in waiting for the right one. Absent when an earlier answer to
      // this was lost and it's sent again: then only the outcome is still to come.
      signIn.submit?.(response);
      signIn.submit = undefined;

      return new Promise((resolve, reject) => {
        signIn.waiters.add({resolve, reject});
      });
    },
    cancelSubscriptionSignIn(provider) {
      activeSignIns.get(provider)?.abort();
      activeSignIns.delete(provider);
    },
    async discoverCredentialModels(credentialId) {
      settings.refresh();
      const target = settings.credentialDiscoveryTarget(credentialId);
      if (!target) throw new Error('Credential not found.');

      if (target.authKind === 'claude-subscription') {
        if (ctx.env.cloudOnly && !ctx.env.subscriptionSignIn) {
          throw new Error(
            'Claude subscription discovery is only available on the local desktop app.',
          );
        }

        if (!target.usable) {
          throw new Error(
            'Claude subscription credentials are not available on this device.',
          );
        }

        const stored = claudeCliAuthSchema.safeParse(
          settings.subscriptionSecret(credentialId),
        ).data;

        if (!stored) {
          throw new Error(
            'Claude subscription credentials are not available on this device.',
          );
        }

        const refreshed = await claudeCliRefresh(stored);
        const fingerprint = settings.refreshSubscriptionMetadata(
          credentialId,
          {
            accountEmail: refreshed.email,
            accountPlan: refreshed.plan,
            secretJson: JSON.stringify(refreshed),
          },
          target.fingerprint,
        );

        if (!fingerprint) {
          throw new Error('Credential changed while refreshing. Try again.');
        }

        await ctx.refreshCatalog();
        const discovered = await discoverClaudeSubscriptionModels(
          refreshed.configDir,
          ctx.catalog,
        );

        if (discovered && discovered.length > 0) {
          settings.setSubscriptionModels(credentialId, discovered, fingerprint);
        }

        ctx.broadcastSession(false);
        ctx.broadcastSettings();

        const catalogModels = ctx.catalog.anthropic?.models ?? [];
        const savedIds = settings.subscriptionModelIds(credentialId);
        const models =
          discovered ??
          (savedIds
            ? catalogModels.filter(m => savedIds.includes(m.id))
            : catalogModels);

        return models.map(
          ({id, name, contextWindow, reasoning, cost, releaseDate, lab}) => ({
            id,
            name,
            contextWindow,
            reasoning,
            cost,
            releaseDate,
            lab,
          }),
        );
      }

      if (target.authKind === 'chatgpt-subscription') {
        const probe = settings.credentialProbe(credentialId, ctx.catalog);

        if (probe?.keys.subscription?.kind !== 'chatgpt-oauth') {
          throw new Error(
            'Reconnect your ChatGPT subscription in Settings → Models.',
          );
        }

        const {getAccessToken} = probe.keys.subscription;
        let fingerprint = target.fingerprint;

        await ctx.refreshCatalog();
        const discovered = await discoverChatGptSubscriptionModels(
          async forceRefresh => {
            const token = await getAccessToken(forceRefresh);
            // Renewing the token can change the fingerprint; the models found belong to the one it has now.
            fingerprint =
              settings.credentialDiscoveryTarget(credentialId)?.fingerprint ??
              fingerprint;

            return token;
          },
          ctx.catalog,
        );

        if (discovered && discovered.length > 0) {
          settings.setSubscriptionModels(credentialId, discovered, fingerprint);
        }

        ctx.broadcastSession(false);
        ctx.broadcastSettings();

        const catalogModels = ctx.catalog.openai?.models ?? [];
        const savedIds = settings.subscriptionModelIds(credentialId);
        const filteredCatalog = catalogModels.filter(m =>
          isChatGptSubscriptionModel(m.id),
        );

        const models =
          discovered ??
          (savedIds
            ? catalogModels.filter(m => savedIds.includes(m.id))
            : filteredCatalog.length > 0
              ? filteredCatalog
              : catalogModels);

        return models.map(
          ({id, name, contextWindow, reasoning, cost, releaseDate, lab}) => ({
            id,
            name,
            contextWindow,
            reasoning,
            cost,
            releaseDate,
            lab,
          }),
        );
      }

      if (target.providerId !== BIFROST_PROVIDER_ID) return [];
      if (!target.baseURL)
        throw new Error('Set a Bifrost gateway URL to discover models.');
      if (!target.apiKey)
        throw new Error('Set a Bifrost virtual key to discover models.');

      await ctx.refreshCatalog();
      const models = await discoverBifrostModels(
        target.baseURL,
        target.apiKey,
        ctx.catalog,
      );

      settings.setCredentialCheck(credentialId, {
        ok: true,
        fingerprint: target.fingerprint,
        models,
      });

      ctx.broadcastSettings();

      return models.map(
        ({id, name, contextWindow, reasoning, cost, releaseDate, lab}) => ({
          id,
          name,
          contextWindow,
          reasoning,
          cost,
          releaseDate,
          lab,
        }),
      );
    },
    async testModelKey(modelId, apiKey) {
      settings.refresh();
      const connection = settings.connection(modelId);
      if (!connection) throw new Error('Model not found.');
      const config = {...connection.config};

      const existingCred = config.credentialId
        ? settings.credentials.find(c => c.id === config.credentialId)
        : undefined;

      if (
        connection.keys.subscription ||
        existingCred?.authKind === 'claude-subscription' ||
        existingCred?.authKind === 'chatgpt-subscription'
      ) {
        throw new Error(
          'Subscription credentials cannot be updated with an API key. Reconnect your subscription or add an API key credential instead.',
        );
      }

      await testModelConnection(
        resolveModel(minimalReasoning(config), {model: apiKey}, {}),
      );

      // Don't overwrite a connection changed in Settings (or another window) while the test was running.
      settings.refresh();
      const current = settings.connection(modelId);

      if (
        !current ||
        current.config.credentialId !== config.credentialId ||
        current.config.baseURL !== config.baseURL ||
        current.config.adapter !== config.adapter ||
        current.config.modelId !== config.modelId ||
        current.keys.model !== connection.keys.model
      ) {
        throw new Error(
          "The model's connection changed during the test. Try again.",
        );
      }

      if (config.credentialId) {
        settings.updateCredential(config.credentialId, {apiKey});
        if (
          settings.credentials.some(
            c =>
              c.id === config.credentialId &&
              c.providerId === BIFROST_PROVIDER_ID,
          )
        )
          startCredentialCheck(ctx, config.credentialId);
      } else {
        const credentialId = settings.addCredential(
          {
            name: `${config.providerName} key`,
            providerId: config.providerId,
            adapter: config.adapter,
            baseURL: config.baseURL,
            apiKey,
          },
          listProviders(ctx.catalog),
        );

        settings.updateModel(modelId, {credentialId});

        ctx.telemetry?.track('provider_connected', {
          provider: config.providerId,
          billing: 'api',
          source: 'user',
        });
      }

      ctx.threads.invalidateAll();
      // No session broadcast: reloading the transcript would remount the card and lose its inline result.
      ctx.broadcastSettings();

      return publicSettings();
    },
    addModels: models => apply({type: 'settings.addModels', models}),
    updateModel: (modelId, update) =>
      apply({type: 'settings.updateModel', modelId, update}),
    removeModel: modelId => apply({type: 'settings.removeModel', modelId}),
    selectModel: modelId =>
      apply({
        type: 'settings.selectModel',
        modelId,
        ...(store.activeThreadId ? {threadId: store.activeThreadId} : {}),
      }),
  };
}
