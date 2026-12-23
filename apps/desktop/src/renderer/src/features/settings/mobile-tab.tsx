import type {
  MobileAccessState,
  MobileAccessUpdate,
  MobileDevice,
  MobilePairing,
} from '@n8n-werk/protocol/host-api/ipc';
import {MonitorIcon, SmartphoneIcon, WifiIcon} from 'lucide-react';
import {type ReactNode, useEffect, useState} from 'react';

import {CopyButton} from '@/components/copy-button';
import {
  SettingsCard,
  SettingsHeader,
  SettingsRow,
  SettingsSection,
} from '@/components/settings-group';
import {
  type SettingsOption,
  SettingsSelect,
} from '@/components/settings-select';
import {Button} from '@/components/ui/button';
import {Input} from '@/components/ui/input';
import {Switch} from '@/components/ui/switch';
import {local} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {KEEP_AWAKE_MODES, setKeepAwake, useKeepAwake} from '@/lib/keep-awake';
import {notify} from '@/lib/notify';
import {relativeTime, useRelativeTimeTick} from '@/lib/relative-time';

import {PairPhoneDialog} from './pair-phone-dialog';

const LOOPBACK = '127.0.0.1';

/** Mobile access as the host has it, kept current by its pushes; null until read. */
function useMobileAccess(): [
  MobileAccessState | null,
  (state: MobileAccessState) => void,
] {
  const [state, setState] = useState<MobileAccessState | null>(null);

  useEffect(() => {
    const api = local();
    if (!api) return;
    void api
      .mobileAccess()
      .then(setState)
      .catch(err => notify(ipcErrorMessage(err), 'error'));

    return api.onMobileAccessChanged(setState);
  }, []);

  return [state, setState];
}

function describeStatus(state: MobileAccessState): string {
  if (!state.available)
    return "This build doesn't include the mobile app. In a checkout, build it with: pnpm --filter @n8n-werk/desktop build:web";
  if (state.status === 'error') return state.error ?? "Couldn't start.";
  if (state.status === 'starting') return 'Starting…';
  if (state.status === 'off')
    return 'Off. Nothing listens on the network until you turn it on.';

  return state.url ? `On at ${state.url}` : 'On, for this computer only.';
}

function addressOptions(state: MobileAccessState): SettingsOption[] {
  const options: SettingsOption[] = [
    {
      value: LOOPBACK,
      label: 'This computer only',
      description: 'For Tailscale’s serve command, or another proxy in front.',
      icon: <MonitorIcon size={12} />,
    },
    ...state.addresses.map(({address, kind, name}) =>
      kind === 'tailscale'
        ? {
            value: address,
            label: `Tailscale · ${address}`,
            description: 'For devices on your tailnet. Tailscale encrypts it.',
            icon: <SmartphoneIcon size={12} />,
          }
        : {
            value: address,
            label: `Network · ${address}`,
            description: `For devices on the same network (${name}). Not encrypted: only on one you trust.`,
            icon: <WifiIcon size={12} />,
          },
    ),
  ];

  if (!options.some(o => o.value === state.address))
    options.push({
      value: state.address,
      label: state.address,
      description: "This computer isn't on this network right now.",
      icon: <WifiIcon size={12} />,
    });

  return options;
}

/** A text setting saved when the user leaves it or presses Enter; what the host refuses goes back to what it was. */
function SavedInput({
  value,
  onSave,
  ...props
}: {
  value: string;
  onSave: (value: string) => Promise<boolean>;
  'aria-label': string;
  className?: string;
  placeholder?: string;
  inputMode?: 'numeric' | 'url';
}) {
  const [draft, setDraft] = useState(value);
  const [shown, setShown] = useState(value);

  if (shown !== value) {
    setShown(value);
    setDraft(value);
  }

  const save = async () => {
    if (draft.trim() === value) return setDraft(value);
    if (!(await onSave(draft.trim()))) setDraft(value);
  };

  return (
    <Input
      {...props}
      spellCheck={false}
      autoComplete="off"
      value={draft}
      onChange={e => setDraft(e.target.value)}
      onBlur={() => void save()}
      onKeyDown={e => {
        if (e.key === 'Enter') e.currentTarget.blur();
      }}
    />
  );
}

function DeviceRow({
  device,
  onRemove,
}: {
  device: MobileDevice;
  onRemove: () => void;
}) {
  useRelativeTimeTick();
  const seen = device.lastSeenAt ?? device.pairedAt;
  const ago = relativeTime(seen);

  return (
    <SettingsRow
      icon={<SmartphoneIcon size={16} className="text-muted-ink" />}
      title={device.name}
      description={
        ago === 'now' ? 'Seen just now' : `Last seen ${lastSeen(seen, ago)}`
      }
    >
      <Button
        size="sm"
        variant="outline"
        aria-label={`Remove ${device.name}`}
        onClick={onRemove}
      >
        Remove
      </Button>
    </SettingsRow>
  );
}

/** "5m ago", but "Dec 3" as it is. */
const lastSeen = (at: number, ago: string) =>
  Date.now() - at < 7 * 24 * 60 * 60_000 ? `${ago} ago` : ago;

/** Settings → Mobile: serves the app to the user's phone on their own network, and says which phones may use it. */
export function MobileTab({blurb}: {blurb: string}) {
  const [state, setState] = useMobileAccess();
  const [pairing, setPairing] = useState<MobilePairing | null>(null);
  const keepAwake = useKeepAwake();

  const save = async (update: MobileAccessUpdate): Promise<boolean> => {
    try {
      const next = await local()?.setMobileAccess(update);
      if (next) setState(next);

      return true;
    } catch (err) {
      notify(ipcErrorMessage(err), 'error');

      return false;
    }
  };

  const pair = async () => {
    try {
      setPairing((await local()?.startMobilePairing()) ?? null);
    } catch (err) {
      notify(ipcErrorMessage(err), 'error');
    }
  };

  const remove = async (device: MobileDevice) => {
    if (
      !confirm(`Remove ${device.name}? It has to be paired again to connect.`)
    )
      return;

    try {
      const next = await local()?.revokeMobileDevice(device.id);
      if (next) setState(next);
    } catch (err) {
      notify(ipcErrorMessage(err), 'error');
    }
  };

  if (!state) return <SettingsHeader title="Mobile" description={blurb} />;

  const options = addressOptions(state);
  const serveCommand = `tailscale serve --bg ${state.port}`;
  const needsAddress = state.status === 'on' && !state.url;

  let pairHint: ReactNode = 'Scan a QR code with the phone, or type in a code.';
  if (state.status !== 'on') pairHint = 'Turn on mobile access first.';
  else if (needsAddress)
    pairHint =
      'Your phone needs an address first: choose a network above, or fill in the web address.';

  return (
    <>
      <SettingsHeader title="Mobile" description={blurb} />

      <SettingsSection
        title="Access"
        hint="Your phone connects straight to this computer, over your tailnet or local network. Don't expose it to the public internet."
      >
        <SettingsCard>
          <SettingsRow
            title="Mobile access"
            description={describeStatus(state)}
          >
            <Switch
              checked={state.enabled}
              disabled={!state.available && !state.enabled}
              onCheckedChange={enabled => void save({enabled})}
              aria-label="Mobile access"
            />
          </SettingsRow>
          <SettingsRow
            title="Reachable from"
            description={
              options.find(o => o.value === state.address)?.description
            }
          >
            <SettingsSelect
              title="Reachable from"
              aria-label="Reachable from"
              label={options.find(o => o.value === state.address)?.label}
              value={state.address}
              onValueChange={address => void save({address})}
              options={options}
            />
          </SettingsRow>
          <SettingsRow title="Port">
            <SavedInput
              aria-label="Port"
              inputMode="numeric"
              className="w-24"
              value={String(state.port)}
              onSave={port => save({port: Number(port)})}
            />
          </SettingsRow>
          <SettingsRow
            title="Web address"
            description={
              state.address === LOOPBACK ? (
                <>
                  With Tailscale, run{' '}
                  <span className="inline-flex items-center gap-0.5 align-middle">
                    <code className="font-mono text-ink">{serveCommand}</code>
                    <CopyButton
                      text={serveCommand}
                      label="Copy command"
                      className="opacity-100"
                    />
                  </span>{' '}
                  in a terminal, then paste the https address it prints.
                </>
              ) : (
                'Only if your phone reaches this computer at another address, e.g. through a proxy.'
              )
            }
          >
            <SavedInput
              aria-label="Web address"
              inputMode="url"
              className="w-64 max-md:w-full"
              placeholder="https://my-mac.tailnet.ts.net"
              value={state.publicUrl ?? ''}
              onSave={publicUrl => save({publicUrl: publicUrl || null})}
            />
          </SettingsRow>
          {keepAwake && (
            <SettingsRow
              title="Keep this computer awake"
              description="Phones can't reach it while it sleeps."
            >
              <SettingsSelect
                title="Keep this computer awake"
                aria-label="Keep this computer awake"
                label={
                  KEEP_AWAKE_MODES.find(m => m.value === keepAwake.mode)?.label
                }
                value={keepAwake.mode}
                onValueChange={value => {
                  const mode = KEEP_AWAKE_MODES.find(m => m.value === value);
                  if (mode) setKeepAwake(mode.value);
                }}
                options={KEEP_AWAKE_MODES.map(m => ({
                  value: m.value,
                  label: m.label,
                  description: m.description,
                  icon: <m.icon size={12} />,
                }))}
              />
            </SettingsRow>
          )}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="Phones"
        hint="A paired phone can run agents on this computer with your settings, so pair only your own."
      >
        <SettingsCard>
          <SettingsRow title="Pair a phone" description={pairHint}>
            <Button
              variant="outline"
              disabled={!state.url || state.status !== 'on'}
              onClick={() => void pair()}
            >
              Pair a phone
            </Button>
          </SettingsRow>
          {state.devices.map(device => (
            <DeviceRow
              key={device.id}
              device={device}
              onRemove={() => void remove(device)}
            />
          ))}
        </SettingsCard>
      </SettingsSection>

      {pairing && (
        <PairPhoneDialog
          pairing={pairing}
          address={state.url}
          devices={state.devices}
          onNewCode={() => void pair()}
          onClose={() => {
            setPairing(null);
            void local()?.stopMobilePairing();
          }}
        />
      )}
    </>
  );
}
