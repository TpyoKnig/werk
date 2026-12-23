import {n8nMcpSettingsUrl} from '@n8n-werk/protocol';

import {InfoHint} from '@/components/info-hint';
import {Input} from '@/components/ui/input';
import {local, secretsSavedRemotely} from '@/lib/host';
import {cn} from '@/lib/utils';

import type {SecretAsk} from './secrets';

function SecretStorageHint({name}: {name: string}) {
  return (
    <InfoHint size={13} label={`How ${name} is stored`}>
      {local()
        ? 'Encrypted on this computer. The agent never sees it.'
        : `${secretsSavedRemotely()}. The agent never sees it.`}
    </InfoHint>
  );
}

/** Password fields for the secrets a server needs; the values go straight to the host's encrypted store. */
export function SecretFields({
  asks,
  values,
  onChange,
  disabled,
  saved = [],
  instanceUrl,
  autoFocus,
}: {
  asks: SecretAsk[];
  values: Record<string, string>;
  onChange: (values: Record<string, string>) => void;
  disabled?: boolean;
  /** Secrets already stored: their fields replace the value, and may stay empty to keep it. */
  saved?: string[];
  instanceUrl?: string;
  autoFocus?: boolean;
}) {
  if (asks.length === 0) return null;
  const n8nSettings = n8nMcpSettingsUrl(
    values.N8N_INSTANCE_URL?.trim() || instanceUrl || '',
  );

  return (
    <div className="flex flex-col gap-2.5">
      {asks.map((s, index) => (
        <div key={s.name} className="flex flex-col gap-1.5">
          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
            <span className="inline-flex min-w-0 items-center gap-1">
              <label
                htmlFor={`secret-${s.name}`}
                className={cn(
                  'wrap-anywhere type-small text-ink',
                  !s.label && 'font-mono',
                )}
              >
                {s.label ?? s.name}
              </label>
              {s.kind !== 'url' && (
                <SecretStorageHint name={s.label ?? s.name} />
              )}
            </span>
            {s.kind !== 'url' && s.help && (
              <a
                href={
                  s.name === 'N8N_MCP_TOKEN' ? (n8nSettings ?? s.help) : s.help
                }
                target="_blank"
                rel="noreferrer"
                className="ml-auto type-caption text-muted-ink underline decoration-dotted underline-offset-2 [--text-caption-size:11px] hover:text-ink"
              >
                Where do I get this?
              </a>
            )}
          </div>
          <Input
            id={`secret-${s.name}`}
            type={s.kind === 'url' ? 'text' : 'password'}
            inputMode={s.kind === 'url' ? 'url' : undefined}
            autoFocus={autoFocus && index === 0}
            value={values[s.name] ?? ''}
            onChange={e => onChange({...values, [s.name]: e.target.value})}
            placeholder={
              saved.includes(s.name)
                ? 'Paste a new value'
                : (s.placeholder ?? 'Paste the value')
            }
            autoComplete="off"
            disabled={disabled}
          />
        </div>
      ))}
    </div>
  );
}
