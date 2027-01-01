import {
  SettingsCard,
  SettingsHeader,
  SettingsRow,
  SettingsSection,
} from '@/components/settings-group';
import {Switch} from '@/components/ui/switch';
import {
  FEATURE_FLAGS,
  type FeatureFlagId,
  useFeatureFlags,
} from '@/features/feature-flags';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {notify} from '@/lib/notify';

const IDS = (Object.keys(FEATURE_FLAGS) as FeatureFlagId[]).filter(
  id => id !== 'cloud',
);

/** Features still being built. Each is off until turned on here (the dev build starts with them on). */
export function FeatureFlagsTab({blurb}: {blurb: string}) {
  const flags = useFeatureFlags();

  return (
    <>
      <SettingsHeader title="Feature flags" description={blurb} />
      <SettingsSection
        title="Experimental"
        hint="These features are currently in experimental mode and the experience isn't polished yet."
      >
        <SettingsCard>
          {IDS.length === 0 && (
            <SettingsRow
              title="Nothing behind a flag"
              description="Every feature in this version is on for everyone."
            />
          )}
          {IDS.map(id => (
            <SettingsRow
              key={id}
              title={FEATURE_FLAGS[id].label}
              description={FEATURE_FLAGS[id].description}
            >
              <Switch
                checked={flags.enabled(id)}
                onCheckedChange={on =>
                  void flags
                    .set(id, on)
                    .catch((err: unknown) =>
                      notify(ipcErrorMessage(err), 'error'),
                    )
                }
                aria-label={FEATURE_FLAGS[id].label}
              />
            </SettingsRow>
          ))}
        </SettingsCard>
      </SettingsSection>
    </>
  );
}
