import type {
  AppSettings,
  CatalogModelSummary,
  CredentialSummary,
  ModelSummary,
} from '@n8n-werk/protocol/host-api/types';
import {
  EllipsisIcon,
  InfoIcon,
  Loader2Icon,
  RefreshCwIcon,
  SearchIcon,
} from 'lucide-react';
import {
  type FormEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from 'react';

import {
  refreshClaudeCliStatus,
  runClaudeCliUpdate,
  useClaudeCliUpdateState,
} from '@/app/claude-cli-update-store';
import {PencilIcon, PlusIcon, XIcon} from '@/components/icons';
import {ModelCapabilityBadges} from '@/components/model-capability-badges';
import {
  SettingsCard,
  SettingsHeader,
  SettingsRow,
  SettingsSection,
} from '@/components/settings-group';
import {Badge} from '@/components/ui/badge';
import {Button} from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {Input} from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {host, local, subscriptionSignIn} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {capitalize, formatTokens, matchesModelSearch} from '@/lib/model-format';
import {dismissNotice} from '@/lib/notify';

import {AddModelDialog} from './add-model-dialog';
import {ChatGptManualReconnectPanel} from './chatgpt-manual-sign-in';
import {
  credentialStatus,
  hasCredentialAuth,
  isClaudeCliConfigCredential,
  isKeylessCredential,
  isLocalProviderId,
  isSubscriptionCredential,
  subscriptionLabel,
  subscriptionProviderFor,
} from './credential-state';
import {CredentialStatusDot} from './credential-status';
import {CustomHeadersRow} from './custom-headers-editor';
import {EditModelDialog} from './edit-model-dialog';
import {ModelControls} from './model-controls';
import type {CredentialActions, ModelActions, Run} from './models-tab';
import {ProviderAvatar} from './provider-avatar';

/** The connection and model settings for one provider. */
export function ProviderPage({
  credential: c,
  settings,
  onBack,
  onModels,
  onCredentials,
  run,
}: {
  credential: CredentialSummary;
  settings: AppSettings;
  onBack: () => void;
  onModels: ModelActions;
  onCredentials: CredentialActions;
  run: Run;
}) {
  const [catalog, setCatalog] = useState<CatalogModelSummary[]>([]);
  const [reconnecting, setReconnecting] = useState(false);
  const [manualReconnecting, setManualReconnecting] = useState(false);
  const activeReconnectRef = useRef<'anthropic' | 'openai' | null>(null);
  const reconnectCanceledRef = useRef(false);
  const onCancelSignInRef = useRef(onCredentials.cancelSignIn);

  useEffect(() => {
    onCancelSignInRef.current = onCredentials.cancelSignIn;
  }, [onCredentials.cancelSignIn]);

  useEffect(() => {
    return () => {
      const active = activeReconnectRef.current;

      if (active) {
        reconnectCanceledRef.current = true;
        activeReconnectRef.current = null;
        void onCancelSignInRef.current(active);
      }
    };
  }, []);

  const isBifrost = c.providerId === 'bifrost';
  const subscriptionProvider = subscriptionProviderFor(c);
  const signIn = subscriptionProvider
    ? subscriptionSignIn(subscriptionProvider)
    : null;

  /** Reconnect signs in on the host's machine; a pasted callback URL reconnects in the panel below instead. */
  const isClaudeCliConfig = isClaudeCliConfigCredential(c);
  const canSignInHere =
    signIn === 'host' ||
    (isClaudeCliConfig && subscriptionSignIn('anthropic') === 'host');

  const canDiscoverSubscription =
    (c.authKind === 'claude-subscription' || isClaudeCliConfig) &&
    canSignInHere &&
    c.hasKey;

  const isKeylessOpenAICompatible = isKeylessCredential(c);

  const canDiscoverOpenAICompatible =
    !isBifrost &&
    c.adapter === 'openai-compatible' &&
    (c.hasKey || isKeylessOpenAICompatible);

  const [discovering, setDiscovering] = useState(
    (isBifrost && c.hasKey && !!c.baseURL) ||
      canDiscoverSubscription ||
      canDiscoverOpenAICompatible,
  );

  const [discoveryError, setDiscoveryError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const {status: cliStatus, updating: updatingCli} = useClaudeCliUpdateState();
  const [cliUpdateError, setCliUpdateError] = useState<string | null>(null);
  const isLocalClaudeSubscription =
    (c.authKind === 'claude-subscription' || isClaudeCliConfig) &&
    canSignInHere;

  const [query, setQuery] = useState('');
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<ModelSummary | null>(null);
  const headersKey = JSON.stringify(c.headers ?? null);

  useEffect(() => {
    let cancelled = false;

    if (isBifrost || canDiscoverSubscription || canDiscoverOpenAICompatible) {
      if (isBifrost && (!c.hasKey || !c.baseURL)) return;

      void (async () => {
        await Promise.resolve();
        if (cancelled) return;
        setCatalog([]);
        setDiscovering(true);
        setDiscoveryError(null);

        try {
          const models = await host.discoverCredentialModels(c.id);
          if (!cancelled) setCatalog(models);
        } catch (err) {
          if (!cancelled) {
            if (canDiscoverOpenAICompatible) {
              const all = await host.getCatalog().catch(() => []);

              if (!cancelled) {
                setCatalog(all.find(p => p.id === c.providerId)?.models ?? []);
              }
            } else {
              setCatalog([]);
            }

            setDiscoveryError(ipcErrorMessage(err));
          }
        } finally {
          if (!cancelled) setDiscovering(false);
        }
      })();

      return () => {
        cancelled = true;
      };
    }

    void host.getCatalog().then(all => {
      if (!cancelled)
        setCatalog(all.find(p => p.id === c.providerId)?.models ?? []);
    });

    return () => {
      cancelled = true;
    };
  }, [
    c.id,
    c.providerId,
    c.baseURL,
    c.configDir,
    c.hasKey,
    headersKey,
    isBifrost,
    canDiscoverSubscription,
    canDiscoverOpenAICompatible,
  ]);

  useEffect(() => {
    if (!isLocalClaudeSubscription) return;
    void refreshClaudeCliStatus();
  }, [c.id, isLocalClaudeSubscription]);

  const updateCli = () => {
    if (updatingCli) return;
    setCliUpdateError(null);

    void (async () => {
      try {
        const next = await runClaudeCliUpdate(c.id);

        if (!next.updateAvailable && next.installedVersion) {
          dismissNotice('claude-cli-update');
        }

        if (canDiscoverSubscription) {
          setDiscoveryError(null);
          const models = await host.discoverCredentialModels(c.id);
          setCatalog(models);
        }
      } catch (err) {
        setCliUpdateError(ipcErrorMessage(err));
      }
    })();
  };

  const refresh = () => {
    if (refreshing || discovering) return;
    setRefreshing(true);

    if (isBifrost || canDiscoverSubscription || canDiscoverOpenAICompatible) {
      setDiscoveryError(null);
      void host
        .discoverCredentialModels(c.id)
        .then(
          models => setCatalog(models),
          err => setDiscoveryError(ipcErrorMessage(err)),
        )
        .finally(() => setRefreshing(false));

      return;
    }

    void host
      .refreshCatalog()
      .then(all =>
        setCatalog(all.find(p => p.id === c.providerId)?.models ?? []),
      )
      .finally(() => setRefreshing(false));
  };

  // Several API keys for one provider share its catalog models; subscription plans have their own models.
  const siblings = settings.credentials.filter(
    o =>
      o.providerId === c.providerId &&
      isSubscriptionCredential(o) === isSubscriptionCredential(c),
  );

  const catalogModelId = (id: string) =>
    isSubscriptionCredential(c) || isClaudeCliConfig
      ? `${c.authKind}/${id}`
      : c.providerId === 'custom'
        ? `custom/${c.id}/${c.providerId}/${id}`
        : isLocalProviderId(c.providerId)
          ? `${c.providerId}/${c.id}/${id}`
          : `${c.providerId}/${id}`;

  // Show the credential picker when more than one saved credential in the same billing family can serve this model.
  const hasCredentialChoice = (m: ModelSummary) => {
    const modelSubKind = m.id.startsWith('claude-subscription/')
      ? 'claude-subscription'
      : m.id.startsWith('claude-cli-config/')
        ? 'claude-cli-config'
        : m.id.startsWith('chatgpt-subscription/')
          ? 'chatgpt-subscription'
          : null;

    return (
      settings.credentials.filter(o => {
        if (modelSubKind) return o.authKind === modelSubKind;
        if (isSubscriptionCredential(o) || isClaudeCliConfigCredential(o))
          return false;

        return (
          o.adapter === m.adapter ||
          o.id === m.credentialId ||
          (o.providerId === 'bifrost' &&
            (m.adapter === 'anthropic' ||
              m.adapter === 'openai' ||
              m.adapter === 'openai-compatible'))
        );
      }).length > 1
    );
  };

  const catalogModel = (id: string) =>
    settings.models.find(
      m => m.source === 'catalog' && m.id === catalogModelId(id),
    );

  const catalogIds = new Set(catalog.map(cm => cm.id));

  const custom = settings.models.filter(
    m => m.source === 'custom' && m.credentialId === c.id,
  );

  // Catalog models routed through this credential that aren't already in this provider's catalog list
  // (e.g. predefined Anthropic/OpenAI models attached to a custom endpoint).
  const attachedCatalog = settings.models.filter(
    m =>
      m.source === 'catalog' &&
      m.credentialId === c.id &&
      !(m.id === catalogModelId(m.modelId) && catalogIds.has(m.modelId)),
  );

  const match = (name: string, id: string) =>
    matchesModelSearch(query, name, id);

  const customRows = custom.filter(m => match(m.name, m.modelId));
  const attachedCatalogRows = attachedCatalog.filter(m =>
    match(m.name, m.modelId),
  );

  const rows = catalog.filter(m => match(m.name, m.id));
  const total = catalog.length + custom.length + attachedCatalog.length;

  const controls = (m: ModelSummary, removable = false) => (
    <ModelControls
      model={m}
      removable={removable}
      credentials={settings.credentials}
      showCredential={
        hasCredentialChoice(m) ||
        (Boolean(m.credentialId) && m.credentialId !== c.id)
      }
      actions={onModels}
      run={run}
    />
  );

  return (
    <>
      <SettingsHeader
        title={
          <span className="flex items-center gap-2.5">
            <ProviderAvatar providerId={c.providerId} name={c.name} size={24} />
            {c.name}
          </span>
        }
        onBack={onBack}
      />

      <SettingsSection
        title="Connection"
        hint={
          isSubscriptionCredential(c)
            ? `The subscription connection n8n Werk uses to reach ${c.name}.`
            : `The key and endpoint n8n Werk uses to reach ${c.name}.`
        }
      >
        <SettingsCard>
          {isSubscriptionCredential(c) && subscriptionProvider ? (
            <>
              <SettingsRow
                title={subscriptionLabel(c) ?? 'Subscription'}
                description={
                  !c.hasKey
                    ? canSignInHere
                      ? 'Not connected on this device. Reconnect to use this subscription here.'
                      : signIn === 'callback-url'
                        ? 'Not connected on this server. Reconnect to use this subscription here.'
                        : `This ${subscriptionLabel(c) ?? 'subscription'} is connected on a desktop device and isn't available on the web.`
                    : [
                        c.accountEmail
                          ? `Signed in as ${c.accountEmail}`
                          : 'Signed in',
                        c.accountPlan
                          ? `${capitalize(c.accountPlan)} plan`
                          : null,
                      ]
                        .filter(Boolean)
                        .join(' · ')
                }
              >
                {canSignInHere ? (
                  reconnecting ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        reconnectCanceledRef.current = true;
                        activeReconnectRef.current = null;
                        void onCredentials.cancelSignIn(subscriptionProvider);
                      }}
                    >
                      <Loader2Icon className="size-3.5 animate-spin" />
                      Cancel
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        reconnectCanceledRef.current = false;
                        activeReconnectRef.current = subscriptionProvider;
                        setReconnecting(true);
                        void run(async () => {
                          try {
                            await onCredentials.signInSubscription(
                              subscriptionProvider,
                              c.id,
                            );
                          } catch (err) {
                            if (!reconnectCanceledRef.current) throw err;
                          }
                        }).finally(() => {
                          if (
                            activeReconnectRef.current === subscriptionProvider
                          ) {
                            activeReconnectRef.current = null;
                          }

                          setReconnecting(false);
                        });
                      }}
                    >
                      Reconnect
                    </Button>
                  )
                ) : signIn === 'callback-url' && !manualReconnecting ? (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setManualReconnecting(true)}
                  >
                    Reconnect
                  </Button>
                ) : null}
              </SettingsRow>
              {isLocalClaudeSubscription && cliStatus?.installedVersion && (
                <SettingsRow
                  title="Claude CLI"
                  description={
                    cliUpdateError ? (
                      <span className="text-destructive">{cliUpdateError}</span>
                    ) : cliStatus.updateAvailable && cliStatus.latestVersion ? (
                      `v${cliStatus.installedVersion} · Update to v${cliStatus.latestVersion} for the latest models`
                    ) : cliStatus.latestVersion ? (
                      `v${cliStatus.installedVersion} · Up to date`
                    ) : (
                      `v${cliStatus.installedVersion}`
                    )
                  }
                >
                  {cliStatus.updateAvailable && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={updatingCli}
                      onClick={updateCli}
                    >
                      {updatingCli && (
                        <Loader2Icon className="size-3.5 animate-spin" />
                      )}
                      {updatingCli ? 'Updating…' : 'Update'}
                    </Button>
                  )}
                </SettingsRow>
              )}
              {signIn === 'callback-url' && manualReconnecting && (
                <ChatGptManualReconnectPanel
                  credentialId={c.id}
                  onConnected={next => {
                    onCredentials.applySettings(next);
                    setManualReconnecting(false);
                  }}
                  onCancel={() => setManualReconnecting(false)}
                />
              )}
            </>
          ) : isClaudeCliConfig ? (
            <>
              <SettingsRow
                title="Claude Code configuration"
                description={
                  !c.hasKey
                    ? 'Connected on a desktop device and not available here.'
                    : 'Reads ANTHROPIC_BASE_URL, credentials, and apiKeyHelper from your local Claude Code settings.'
                }
              />
              <EditableRow
                title="Config directory"
                description={
                  c.configDir ?? 'Default (~/.claude or CLAUDE_CONFIG_DIR)'
                }
                action="Edit"
                initial={c.configDir ?? ''}
                allowEmpty
                onSave={configDir =>
                  run(() => onCredentials.update(c.id, {configDir}))
                }
              />
              {isLocalClaudeSubscription && cliStatus?.installedVersion && (
                <SettingsRow
                  title="Claude CLI"
                  description={
                    cliUpdateError ? (
                      <span className="text-destructive">{cliUpdateError}</span>
                    ) : cliStatus.updateAvailable && cliStatus.latestVersion ? (
                      `v${cliStatus.installedVersion} · Update to v${cliStatus.latestVersion} for the latest models`
                    ) : cliStatus.latestVersion ? (
                      `v${cliStatus.installedVersion} · Up to date`
                    ) : (
                      `v${cliStatus.installedVersion}`
                    )
                  }
                >
                  {cliStatus.updateAvailable && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={updatingCli}
                      onClick={updateCli}
                    >
                      {updatingCli && (
                        <Loader2Icon className="size-3.5 animate-spin" />
                      )}
                      {updatingCli ? 'Updating…' : 'Update'}
                    </Button>
                  )}
                </SettingsRow>
              )}
            </>
          ) : c.adapter === 'amazon-bedrock' ? (
            <BedrockAuthRows
              credential={c}
              onUpdate={async update => {
                let ok = false;

                await run(async () => {
                  await onCredentials.update(c.id, update);
                  ok = true;
                });

                return ok;
              }}
            />
          ) : c.adapter === 'google-vertex' && !c.hasKey ? (
            <>
              <EditableRow
                title="Google Cloud project"
                description={
                  c.project ??
                  'Required for Application Default Credentials (gcloud).'
                }
                action="Edit"
                initial={c.project ?? ''}
                onSave={project =>
                  run(() => onCredentials.update(c.id, {project}))
                }
              />
              <EditableRow
                title="Location"
                description={c.location ?? 'e.g. global or us-central1'}
                action="Edit"
                initial={c.location ?? ''}
                onSave={location =>
                  run(() => onCredentials.update(c.id, {location}))
                }
              />
              <EditableRow
                title="Express Mode API key"
                description="Optional. Using Application Default Credentials; add a key to switch to Express Mode."
                action="Add key"
                secret
                onSave={apiKey =>
                  run(() => onCredentials.update(c.id, {apiKey}))
                }
              />
            </>
          ) : (
            <EditableRow
              title={
                c.adapter === 'google-vertex'
                  ? 'Express Mode API key'
                  : isBifrost
                    ? 'Virtual key'
                    : 'API key'
              }
              description={
                isBifrost && bifrostVirtualKeysURL(c.baseURL) ? (
                  <>
                    {c.hasKey
                      ? local()
                        ? 'Encrypted with your OS keychain. It never leaves this computer.'
                        : 'Saved encrypted in your account.'
                      : 'No key saved yet.'}{' '}
                    <a
                      href={bifrostVirtualKeysURL(c.baseURL)!}
                      target="_blank"
                      rel="noreferrer"
                      className="underline decoration-hairline underline-offset-2 transition-colors hover:text-ink"
                    >
                      Manage virtual keys ↗
                    </a>
                  </>
                ) : c.hasKey ? (
                  local() ? (
                    'Encrypted with your OS keychain. It never leaves this computer.'
                  ) : (
                    'Saved encrypted in your account.'
                  )
                ) : isKeylessOpenAICompatible ? (
                  'Optional for local servers without authentication.'
                ) : (
                  'No key saved yet.'
                )
              }
              action={c.hasKey ? 'Replace' : 'Add key'}
              secret
              onSave={apiKey => run(() => onCredentials.update(c.id, {apiKey}))}
            />
          )}
          {hasCredentialAuth(c) && (
            <SettingsRow
              title={
                <span className="flex items-center gap-2">
                  <CredentialStatusDot credential={c} />
                  Status
                  <Tooltip>
                    <TooltipTrigger
                      render={<span aria-label="About testing" />}
                      className="flex text-muted-ink"
                    >
                      <InfoIcon size={13} />
                    </TooltipTrigger>
                    <TooltipContent className="max-w-64">
                      {c.isLocal
                        ? 'Checks connectivity to your local server. No external request is made.'
                        : isSubscriptionCredential(c)
                          ? 'Sends a one-word request to the provider. It uses a few tokens.'
                          : 'Sends a one-word request to the provider. It uses a few tokens, usually well under a cent.'}
                    </TooltipContent>
                  </Tooltip>
                </span>
              }
              description={
                c.status === 'untested' &&
                c.modelCount === 0 &&
                c.providerId === 'custom' &&
                c.adapter !== 'openai-compatible'
                  ? 'Add a custom model to check this key.'
                  : credentialStatus(c).label
              }
            >
              <Button
                size="sm"
                variant="outline"
                disabled={c.status === 'checking'}
                onClick={() => run(() => onCredentials.test(c.id))}
              >
                Test
              </Button>
            </SettingsRow>
          )}
          {!subscriptionProvider &&
            !isClaudeCliConfig &&
            !(c.adapter === 'google-vertex' && !c.hasKey) && (
              <EditableRow
                title={isBifrost ? 'Gateway URL' : 'Base URL'}
                description={c.baseURL ?? 'The provider’s default endpoint.'}
                action="Edit"
                initial={c.baseURL ?? ''}
                allowEmpty={c.adapter !== 'openai-compatible'}
                onSave={baseURL =>
                  run(() => onCredentials.update(c.id, {baseURL}))
                }
              />
            )}
          {!isSubscriptionCredential(c) && !isClaudeCliConfig && (
            <CustomHeadersRow
              headers={c.headers}
              onSave={headers => onCredentials.update(c.id, {headers})}
            />
          )}
          {/* A name only matters to tell several keys for one provider apart, or to label a custom endpoint. */}
          {(siblings.length > 1 || c.providerId === 'custom' || c.isLocal) && (
            <EditableRow
              title="Name"
              description={`${c.name} · shown in each model’s key picker`}
              action="Rename"
              initial={c.name}
              onSave={name => run(() => onCredentials.update(c.id, {name}))}
            />
          )}
          <SettingsRow
            title="Disconnect"
            description={
              isSubscriptionCredential(c)
                ? 'Remove this subscription connection and its saved model settings.'
                : 'Remove the key and its saved model settings.'
            }
          >
            <Button
              size="sm"
              variant="outline"
              className="text-danger"
              onClick={() => {
                if (
                  confirm(
                    `Disconnect "${c.name}" and remove its custom models and model settings?`,
                  )
                ) {
                  const active = activeReconnectRef.current;

                  if (active) {
                    reconnectCanceledRef.current = true;
                    activeReconnectRef.current = null;
                    void onCredentials.cancelSignIn(active);
                  }

                  onBack();
                  void run(() => onCredentials.remove(c.id));
                }
              }}
            >
              Disconnect
            </Button>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="Models"
        actions={
          <>
            {(catalog.length > 0 ||
              isBifrost ||
              canDiscoverSubscription ||
              canDiscoverOpenAICompatible) && (
              <>
                {catalog.length > 0 && (
                  <div className="relative flex-1">
                    <SearchIcon
                      size={13}
                      className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-ink"
                    />
                    <Input
                      value={query}
                      onChange={e => setQuery(e.target.value)}
                      placeholder="Search"
                      aria-label="Search models"
                      className="h-8 pl-8"
                      spellCheck={false}
                    />
                  </div>
                )}
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        size="icon-sm"
                        variant="outline"
                        aria-label="Refresh model catalog"
                        disabled={refreshing || discovering}
                        onClick={refresh}
                      />
                    }
                  >
                    <RefreshCwIcon
                      size={13}
                      className={
                        refreshing || discovering ? 'animate-spin' : undefined
                      }
                    />
                  </TooltipTrigger>
                  <TooltipContent>
                    {isBifrost
                      ? 'Refresh allowed models'
                      : 'Refresh model list'}
                  </TooltipContent>
                </Tooltip>
              </>
            )}
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    size="icon-sm"
                    variant="outline"
                    aria-label="Custom model"
                    onClick={() => setAdding(true)}
                  />
                }
              >
                <PlusIcon size={13} />
              </TooltipTrigger>
              <TooltipContent>Custom model</TooltipContent>
            </Tooltip>
          </>
        }
      >
        <SettingsCard>
          {customRows.map(m => (
            <SettingsRow
              key={m.id}
              title={
                <span className="flex items-center gap-2">
                  {m.name}
                  <Tooltip>
                    <TooltipTrigger
                      render={<Badge variant="secondary" tabIndex={0} />}
                    >
                      Custom
                    </TooltipTrigger>
                    <TooltipContent className="max-w-64">
                      You added this model by its ID. Edit or remove it from its
                      menu.
                    </TooltipContent>
                  </Tooltip>
                  <ModelCapabilityBadges capabilities={m.capabilities} />
                </span>
              }
              icon={<ProviderAvatar providerId="" name={m.name} />}
              description={[
                m.modelId,
                `${formatTokens(m.contextWindow)} context`,
                m.price &&
                  `$${m.price.input} / $${m.price.output} per 1M tokens`,
              ]
                .filter(Boolean)
                .join(' · ')}
            >
              {controls(m)}
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      title="More"
                      aria-label={`More for ${m.name}`}
                    />
                  }
                >
                  <EllipsisIcon size={15} />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-44">
                  <DropdownMenuItem onClick={() => setEditing(m)}>
                    <PencilIcon size={13} />
                    Edit
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    variant="destructive"
                    onClick={() => {
                      if (confirm(`Remove "${m.name}"?`))
                        void run(() => onModels.remove(m.id));
                    }}
                  >
                    <XIcon size={13} />
                    Remove
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </SettingsRow>
          ))}
          {attachedCatalogRows.map(m => (
            <SettingsRow
              key={m.id}
              title={
                <span className="flex flex-wrap items-center gap-1.5">
                  <span>{m.name}</span>
                  <ModelCapabilityBadges capabilities={m.capabilities} />
                </span>
              }
              icon={<ProviderAvatar providerId={m.providerId} name={m.name} />}
              description={[
                m.modelId,
                `${formatTokens(m.contextWindow)} context`,
                m.reasoning && 'reasoning',
              ]
                .filter(Boolean)
                .join(' · ')}
            >
              {controls(m, m.removable)}
            </SettingsRow>
          ))}
          {rows.map(cm => {
            const m = catalogModel(cm.id);

            return (
              <SettingsRow
                key={cm.id}
                title={
                  <span className="flex flex-wrap items-center gap-1.5">
                    <span>{cm.name}</span>
                    <ModelCapabilityBadges
                      capabilities={m?.capabilities ?? cm.capabilities}
                    />
                  </span>
                }
                icon={
                  <ProviderAvatar providerId={cm.lab ?? ''} name={cm.name} />
                }
                description={[
                  cm.id,
                  `${formatTokens(cm.contextWindow)} context`,
                  cm.reasoning && 'reasoning',
                  isBifrost && bifrostRouteLabel(cm.id),
                ]
                  .filter(Boolean)
                  .join(' · ')}
              >
                {m && controls(m)}
              </SettingsRow>
            );
          })}
          {discovering && total === 0 && (
            <SettingsRow
              title="Discovering models…"
              description={
                canDiscoverSubscription
                  ? 'Querying Claude Code for models available on your plan.'
                  : isBifrost
                    ? 'Querying your Bifrost gateway for models allowed by this virtual key.'
                    : 'Querying this endpoint’s /models list.'
              }
            />
          )}
          {!discovering && discoveryError && total === 0 && (
            <SettingsRow
              title={
                canDiscoverSubscription
                  ? 'Could not load models from Claude Code'
                  : isBifrost
                    ? 'Could not load models from Bifrost'
                    : `Could not load models from ${c.name}`
              }
              description={discoveryError}
            >
              <Button size="sm" variant="outline" onClick={refresh}>
                Retry
              </Button>
            </SettingsRow>
          )}
          {!discovering && !discoveryError && total === 0 && (
            <SettingsRow
              title="No models yet"
              description={
                isBifrost
                  ? 'No chat models were returned by your Bifrost gateway. You can still add one by ID.'
                  : c.providerId === 'ollama'
                    ? 'No models found in Ollama. Pull one with “ollama pull qwen3:8b” and click Refresh, or add one by ID.'
                    : c.providerId === 'lmstudio'
                      ? 'No models loaded in LM Studio. Load a model in LM Studio and click Refresh, or add one by ID.'
                      : canDiscoverOpenAICompatible
                        ? 'No chat models were returned by this endpoint. You can still add one by ID.'
                        : 'Add a custom model with the ID your endpoint expects.'
              }
            />
          )}
          {total > 0 &&
            rows.length === 0 &&
            customRows.length === 0 &&
            attachedCatalogRows.length === 0 && (
              <SettingsRow
                title={`No models match “${query.trim()}”`}
                description="If it’s too new for the catalog, add it by its ID."
              >
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setAdding(true)}
                >
                  <PlusIcon size={13} />
                  Add as custom model
                </Button>
              </SettingsRow>
            )}
        </SettingsCard>
      </SettingsSection>

      {editing && (
        <EditModelDialog
          model={editing}
          credentials={settings.credentials}
          onClose={() => setEditing(null)}
          onSave={update => onModels.update(editing.id, update)}
        />
      )}

      {adding && (
        <AddModelDialog
          settings={settings}
          onClose={() => setAdding(false)}
          onAdd={onModels.add}
          defaultCredentialId={c.id}
        />
      )}
    </>
  );
}

type BedrockAuthMode = 'bedrock-api-key' | 'bedrock-iam' | 'bedrock-profile';

/** Auth mode selector, region, and credential editors for an Amazon Bedrock connection. */
function BedrockAuthRows({
  credential: c,
  onUpdate,
}: {
  credential: CredentialSummary;
  onUpdate: (update: {
    authKind?: BedrockAuthMode;
    region?: string;
    awsProfile?: string;
    apiKey?: string;
    accessKeyId?: string;
    secretAccessKey?: string;
    sessionToken?: string;
  }) => Promise<boolean>;
}) {
  const savedMode: BedrockAuthMode =
    c.authKind === 'bedrock-iam' || c.authKind === 'bedrock-profile'
      ? c.authKind
      : 'bedrock-api-key';

  const [pendingMode, setPendingMode] = useState<BedrockAuthMode | null>(null);
  const effectivePending = pendingMode === savedMode ? null : pendingMode;
  const activeMode = effectivePending ?? savedMode;

  const authOptions = [
    {value: 'bedrock-api-key', label: 'Bedrock API key'},
    {value: 'bedrock-iam', label: 'AWS access keys'},
    ...(local() || savedMode === 'bedrock-profile'
      ? [{value: 'bedrock-profile', label: 'AWS credential chain / profile'}]
      : []),
  ];

  const handleModeChange = (value: string | null) => {
    if (!value) return;
    const next = value as BedrockAuthMode;

    if (next === savedMode) {
      setPendingMode(null);

      return;
    }

    setPendingMode(next);
  };

  return (
    <>
      <SettingsRow
        title="Authentication"
        description={
          activeMode === 'bedrock-profile'
            ? 'Uses your local AWS credential chain (~/.aws, aws sso login, or env).'
            : activeMode === 'bedrock-iam'
              ? 'Signs requests with AWS SigV4 using IAM access keys.'
              : 'Authenticates with an Amazon Bedrock API key (bearer token).'
        }
      >
        <Select
          value={activeMode}
          onValueChange={handleModeChange}
          items={authOptions}
        >
          <SelectTrigger
            aria-label="Bedrock authentication mode"
            className="h-8 min-w-52 type-small"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="end">
            {authOptions.map(opt => (
              <SelectItem key={opt.value} value={opt.value}>
                {opt.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingsRow>
      <EditableRow
        title="AWS Region"
        description={c.region ?? 'us-east-1'}
        action="Edit"
        initial={c.region ?? 'us-east-1'}
        onSave={async region => {
          await onUpdate({region});
        }}
      />
      {activeMode === 'bedrock-profile' ? (
        <BedrockProfileRow
          key={effectivePending ?? savedMode}
          profile={c.awsProfile}
          switching={effectivePending === 'bedrock-profile'}
          onCancel={() => setPendingMode(null)}
          onSave={async awsProfile => {
            const ok = await onUpdate({
              authKind: 'bedrock-profile',
              awsProfile,
            });

            if (ok) setPendingMode(null);

            return ok;
          }}
        />
      ) : activeMode === 'bedrock-iam' ? (
        <BedrockIamRow
          key={effectivePending ?? savedMode}
          hasKey={savedMode === 'bedrock-iam' && c.hasKey}
          defaultOpen={effectivePending === 'bedrock-iam'}
          onCancel={() => setPendingMode(null)}
          onSave={async update => {
            const ok = await onUpdate({authKind: 'bedrock-iam', ...update});

            if (ok) setPendingMode(null);

            return ok;
          }}
        />
      ) : (
        <BedrockApiKeyRow
          key={effectivePending ?? savedMode}
          hasKey={savedMode === 'bedrock-api-key' && c.hasKey}
          defaultOpen={effectivePending === 'bedrock-api-key'}
          onCancel={() => setPendingMode(null)}
          onSave={async apiKey => {
            const ok = await onUpdate({authKind: 'bedrock-api-key', apiKey});

            if (ok) setPendingMode(null);

            return ok;
          }}
        />
      )}
    </>
  );
}

/** Inline editor for Amazon Bedrock local AWS profile (keeps mode switch pending until Save). */
function BedrockProfileRow({
  profile,
  switching = false,
  onCancel,
  onSave,
}: {
  profile?: string;
  switching?: boolean;
  onCancel?: () => void;
  onSave: (awsProfile: string) => Promise<boolean>;
}) {
  const [editing, setEditing] = useState(switching);
  const [value, setValue] = useState(profile ?? '');
  const [busy, setBusy] = useState(false);

  const save = async () => {
    if (busy) return;
    setBusy(true);

    try {
      const ok = await onSave(value.trim());

      if (ok) setEditing(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsRow
      title="AWS profile"
      description={
        switching
          ? 'Save to switch to your local AWS credential chain (this removes the stored key). Leave blank for the default profile.'
          : (profile ??
            'Default credential chain (~/.aws, aws sso login, or env).')
      }
    >
      {editing ? (
        <form
          className="flex items-center gap-1.5"
          onSubmit={e => {
            e.preventDefault();
            void save();
          }}
        >
          <Input
            className="h-8 w-52 font-mono type-small"
            placeholder="default (optional)"
            value={value}
            onChange={e => setValue(e.target.value)}
            autoComplete="off"
            spellCheck={false}
            autoFocus
          />
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => {
              setEditing(false);
              onCancel?.();
            }}
          >
            Cancel
          </Button>
          <Button type="submit" size="sm" disabled={busy}>
            Save
          </Button>
        </form>
      ) : (
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            setValue(profile ?? '');
            setEditing(true);
          }}
        >
          Edit
        </Button>
      )}
    </SettingsRow>
  );
}

/** Inline editor for Amazon Bedrock API key (with auto-open when switching auth modes). */
function BedrockApiKeyRow({
  hasKey,
  defaultOpen = false,
  onCancel,
  onSave,
}: {
  hasKey: boolean;
  defaultOpen?: boolean;
  onCancel?: () => void;
  onSave: (apiKey: string) => Promise<boolean>;
}) {
  const [editing, setEditing] = useState(defaultOpen);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);

  const save = async () => {
    if (!value.trim() || busy) return;
    setBusy(true);

    try {
      const ok = await onSave(value.trim());

      if (ok) setEditing(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsRow
      title="Bedrock API key"
      description={
        hasKey
          ? local()
            ? 'Encrypted with your OS keychain. It never leaves this computer.'
            : 'Saved encrypted in your account.'
          : 'Enter a Bedrock API key to switch to bearer token authentication.'
      }
    >
      {editing ? (
        <form
          className="flex items-center gap-1.5"
          onSubmit={e => {
            e.preventDefault();
            void save();
          }}
        >
          <Input
            type="password"
            className="h-8 w-56 font-mono type-small"
            placeholder="ABSK..."
            value={value}
            onChange={e => setValue(e.target.value)}
            autoComplete="off"
            spellCheck={false}
            autoFocus
          />
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => {
              setEditing(false);
              onCancel?.();
            }}
          >
            Cancel
          </Button>
          <Button type="submit" size="sm" disabled={!value.trim() || busy}>
            Save
          </Button>
        </form>
      ) : (
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            setValue('');
            setEditing(true);
          }}
        >
          {hasKey ? 'Replace' : 'Add key'}
        </Button>
      )}
    </SettingsRow>
  );
}

/** Inline editor for Amazon Bedrock IAM access keys (Access Key ID, Secret Access Key, optional Session Token). */
function BedrockIamRow({
  hasKey,
  defaultOpen = false,
  onCancel,
  onSave,
}: {
  hasKey: boolean;
  defaultOpen?: boolean;
  onCancel?: () => void;
  onSave: (update: {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
  }) => Promise<boolean>;
}) {
  const [editing, setEditing] = useState(defaultOpen);
  const [accessKeyId, setAccessKeyId] = useState('');
  const [secretAccessKey, setSecretAccessKey] = useState('');
  const [sessionToken, setSessionToken] = useState('');
  const [busy, setBusy] = useState(false);

  const open = () => {
    setAccessKeyId('');
    setSecretAccessKey('');
    setSessionToken('');
    setEditing(true);
  };

  const valid = Boolean(accessKeyId.trim() && secretAccessKey.trim());

  const save = async () => {
    if (!valid || busy) return;
    setBusy(true);

    try {
      const ok = await onSave({
        accessKeyId: accessKeyId.trim(),
        secretAccessKey: secretAccessKey.trim(),
        sessionToken: sessionToken.trim(),
      });

      if (ok) setEditing(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsRow
      title="AWS access keys"
      description={
        hasKey
          ? local()
            ? 'Encrypted with your OS keychain. It never leaves this computer.'
            : 'Saved encrypted in your account.'
          : 'No AWS access keys saved yet.'
      }
    >
      {editing ? (
        <form
          className="flex flex-col gap-2 sm:min-w-72"
          onSubmit={e => {
            e.preventDefault();
            void save();
          }}
        >
          <Input
            className="h-8 font-mono type-small"
            placeholder="AWS Access Key ID (AKIA...)"
            value={accessKeyId}
            onChange={e => setAccessKeyId(e.target.value)}
            autoComplete="off"
            spellCheck={false}
            autoFocus
          />
          <Input
            type="password"
            className="h-8 font-mono type-small"
            placeholder="AWS Secret Access Key"
            value={secretAccessKey}
            onChange={e => setSecretAccessKey(e.target.value)}
            autoComplete="off"
            spellCheck={false}
          />
          <Input
            type="password"
            className="h-8 font-mono type-small"
            placeholder="Session token (optional)"
            value={sessionToken}
            onChange={e => setSessionToken(e.target.value)}
            autoComplete="off"
            spellCheck={false}
          />
          <div className="flex justify-end gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => {
                setEditing(false);
                onCancel?.();
              }}
            >
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={!valid || busy}>
              Save
            </Button>
          </div>
        </form>
      ) : (
        <Button size="sm" variant="outline" onClick={open}>
          {hasKey ? 'Replace' : 'Add keys'}
        </Button>
      )}
    </SettingsRow>
  );
}

/** A setting with an inline field that opens when you click its button. */
function EditableRow({
  title,
  description,
  action,
  initial = '',
  secret,
  allowEmpty,
  onSave,
}: {
  title: string;
  description: ReactNode;
  action: string;
  initial?: string;
  secret?: boolean;
  allowEmpty?: boolean;
  onSave: (value: string) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(initial);

  const canSave = allowEmpty ? true : Boolean(value.trim());

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!canSave) return;
    void onSave(value.trim()).then(() => {
      setEditing(false);
      if (secret) setValue('');
    });
  };

  if (!editing) {
    return (
      <SettingsRow title={title} description={description}>
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            setValue(initial);
            setEditing(true);
          }}
        >
          {action}
        </Button>
      </SettingsRow>
    );
  }

  return (
    <SettingsRow
      title={title}
      description={description}
      controlClassName="max-md:w-full"
    >
      <form
        className="flex max-w-full flex-wrap items-center gap-2 max-md:w-full"
        onSubmit={submit}
      >
        <Input
          autoFocus
          type={secret ? 'password' : 'text'}
          value={value}
          onChange={e => setValue(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              setEditing(false);
            }
          }}
          aria-label={title}
          autoComplete="off"
          spellCheck={false}
          className="h-8 w-60 min-w-[140px] max-md:flex-1"
        />
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={() => setEditing(false)}
        >
          Cancel
        </Button>
        <Button type="submit" size="sm" disabled={!canSave}>
          Save
        </Button>
      </form>
    </SettingsRow>
  );
}

function bifrostRouteLabel(modelId: string): string {
  const lower = modelId.trim().toLowerCase();
  const slash = lower.indexOf('/');
  const prefix = slash >= 0 ? lower.slice(0, slash) : '';
  const bare = slash >= 0 ? lower.slice(slash + 1) : lower;

  if (
    prefix === 'anthropic' ||
    bare.startsWith('claude-') ||
    bare.startsWith('claude.')
  )
    return 'Anthropic API';
  if (prefix === 'openai' || /^(gpt-|o[134]($|-)|chatgpt-)/.test(bare))
    return 'OpenAI API';

  return 'OpenAI-compatible';
}

function bifrostVirtualKeysURL(raw?: string): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;

  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
      !parsed.host
    )
      return null;

    return `${parsed.origin}/workspace/governance/virtual-keys`;
  } catch {
    return null;
  }
}
