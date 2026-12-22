import {useState} from 'react';

import {
  SettingsCard,
  SettingsRow,
  SettingsSection,
} from '@/components/settings-group';
import {Button} from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {ImportPanel} from '@/features/onboarding/import-panel';

/** Setup's import, for later: tools installed since, or a step that was skipped. */
export function ImportSection() {
  const [open, setOpen] = useState(false);

  return (
    <SettingsSection
      title="Import"
      hint="Bring over what you’ve set up in other coding tools."
    >
      <SettingsCard>
        <SettingsRow
          title="Import from other tools"
          description="Copies connections, workspaces and skills from tools like Claude Code, Cursor and Orca."
        >
          <Button variant="outline" onClick={() => setOpen(true)}>
            Import…
          </Button>
        </SettingsRow>
      </SettingsCard>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Import from other tools</DialogTitle>
            <DialogDescription>
              Pick what to bring over. Nothing in your other tools changes.
            </DialogDescription>
          </DialogHeader>
          <ImportPanel onImported={() => setOpen(false)} />
        </DialogContent>
      </Dialog>
    </SettingsSection>
  );
}
