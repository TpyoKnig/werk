import type {AppSettings} from '@n8n-werk/protocol/host-api/types';
import {useState} from 'react';

import {
  SettingsCard,
  SettingsHeader,
  SettingsRow,
  SettingsSection,
} from '@/components/settings-group';
import {Switch} from '@/components/ui/switch';
import {Textarea} from '@/components/ui/textarea';

import type {Save} from './agent-tab';

export function PrReviewTab({
  settings,
  blurb,
  onSave,
}: {
  settings: AppSettings;
  blurb: string;
  onSave: Save;
}) {
  return (
    <>
      <SettingsHeader title="PR review" description={blurb} />

      <SettingsSection
        title="Automatic"
        hint="What PR Review does as soon as a PR opens, without you asking."
      >
        <SettingsCard>
          <SettingsRow
            title="Make the diagram automatically"
            description="Draw the PR diagram when a PR opens, instead of waiting for you to ask."
          >
            <Switch
              checked={settings.prAutoDiagram}
              aria-label="Make the diagram automatically"
              onCheckedChange={on => void onSave({prAutoDiagram: on})}
            />
          </SettingsRow>
          <SettingsRow
            title="Start the review automatically"
            description="Start reviewing when a PR opens, instead of waiting for you to ask."
          >
            <Switch
              checked={settings.prAutoReview}
              aria-label="Start the review automatically"
              onCheckedChange={on => void onSave({prAutoReview: on})}
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="Review guidelines"
        hint="Guidelines for one repo go in that project's settings."
      >
        <GuidelinesField
          value={settings.prReviewGuidelines}
          onSave={text => void onSave({prReviewGuidelines: text})}
        />
      </SettingsSection>
    </>
  );
}

/**
 * The guidelines for every repo, saved when the field loses focus and only when they changed. Saved elsewhere (Code
 * review's Save to settings) while it isn't being edited, the field takes the new text.
 */
function GuidelinesField({
  value,
  onSave,
}: {
  value: string;
  onSave: (text: string) => void;
}) {
  const [text, setText] = useState(value);
  const [editing, setEditing] = useState(false);
  const [seen, setSeen] = useState(value);

  if (value !== seen && !editing) {
    setSeen(value);
    setText(value);
  }

  return (
    <Textarea
      aria-label="Review guidelines"
      className="min-h-32 text-sm"
      value={text}
      maxLength={4000}
      placeholder="What the reviewer should look for, or leave alone, in every PR."
      onChange={e => setText(e.target.value)}
      onFocus={() => setEditing(true)}
      onBlur={() => {
        setEditing(false);
        if (text !== value) onSave(text);
      }}
    />
  );
}
