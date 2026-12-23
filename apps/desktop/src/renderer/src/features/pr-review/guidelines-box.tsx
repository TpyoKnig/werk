import {useState} from 'react';

import {SpinnerIcon} from '@/components/icons';
import {Button} from '@/components/ui/button';
import {Textarea} from '@/components/ui/textarea';

import {type Guidelines, guidelinesDirty} from './pr-review-logic';

/** The cap the host's schemas enforce on each field; the textareas stop there so it's never hit. */
const MAX_GUIDELINES = 4000;

/**
 * Code review's box for running the agent review with guidelines edited for that run: "All repos" and "This repo",
 * filled from the settings. Run uses the box's text for that run; with Save to settings ticked it first writes both
 * fields back, and doesn't run when that fails. `mode`: `start` when the review never ran (the run button reads Start
 * review), else `rerun`.
 */
export function GuidelinesBox({
  saved,
  mode,
  busy,
  onRun,
  onSave,
  onCancel,
}: {
  saved: Guidelines;
  mode: 'start' | 'rerun';
  /** Some action on the session is on its way: Run waits for it. */
  busy: boolean;
  onRun: (guidelines: Guidelines) => void | Promise<void>;
  /** Rejects when it couldn't save; the box then keeps its text and doesn't run. */
  onSave: (guidelines: Guidelines) => Promise<void>;
  onCancel: () => void;
}) {
  const [text, setText] = useState<Guidelines>(saved);
  const [keep, setKeep] = useState(false);
  const [saving, setSaving] = useState(false);
  const dirty = guidelinesDirty(text, saved);

  const run = async () => {
    if (keep && dirty) {
      setSaving(true);

      try {
        await onSave(text);
      } catch {
        // Whoever saves says why; the text stays for another try.
        return;
      } finally {
        setSaving(false);
      }
    }

    await onRun(text);
  };

  return (
    <fieldset
      aria-label="Review guidelines for this run"
      className="flex min-w-0 flex-col gap-2 rounded-(--radius-control) border border-border p-2"
    >
      <Field
        label="All repos"
        value={text.all}
        placeholder="What the reviewer should look for, or leave alone, in every PR."
        onChange={all => setText(t => ({...t, all}))}
      />
      <Field
        label="This repo"
        value={text.repo}
        placeholder="What the reviewer should look for, or leave alone, in this project’s PRs."
        onChange={repo => setText(t => ({...t, repo}))}
      />
      <label className="flex items-center gap-1.5 text-[11px] text-muted-ink">
        <input
          type="checkbox"
          checked={keep && dirty}
          disabled={!dirty || saving}
          onChange={e => setKeep(e.target.checked)}
        />
        Save to settings
      </label>
      {dirty && !keep && (
        <p className="text-[11px] text-muted-soft">
          Not saved — used for this run only
        </p>
      )}
      <div className="flex flex-wrap items-center gap-1">
        <Button size="sm" disabled={busy || saving} onClick={() => void run()}>
          {saving && <SpinnerIcon size={14} />}
          {mode === 'start' ? 'Start review' : 'Run review'}
        </Button>
        <Button variant="ghost" size="sm" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </fieldset>
  );
}

function Field({
  label,
  value,
  placeholder,
  onChange,
}: {
  label: string;
  value: string;
  placeholder: string;
  onChange: (value: string) => void;
}) {
  return (
    <label className="flex flex-col gap-1">
      <span className="text-[11px] font-medium text-muted-ink">{label}</span>
      <Textarea
        className="min-h-20 px-2 py-1.5 text-[12px] md:text-[12px]"
        value={value}
        maxLength={MAX_GUIDELINES}
        placeholder={placeholder}
        onChange={e => onChange(e.target.value)}
      />
    </label>
  );
}
