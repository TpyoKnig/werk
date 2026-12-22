import {Button} from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

interface UnsavedChangesProps {
  error: string | null;
  confirming: boolean;
  busy: boolean;
  onCancel: () => void;
  onDiscard: () => void;
  onSave: () => void;
}

export function UnsavedChanges({
  error,
  confirming,
  busy,
  onCancel,
  onDiscard,
  onSave,
}: UnsavedChangesProps) {
  return (
    <>
      <div
        data-sticky-footer
        className="sticky bottom-3 z-10 flex flex-wrap items-center gap-2 rounded-xl border bg-surface p-3 shadow-lg"
      >
        <span role="status" className="mr-auto text-sm text-ink">
          {error ? (
            <span className="wrap-anywhere text-danger">{error}</span>
          ) : (
            'You have unsaved changes.'
          )}
        </span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={onDiscard}
        >
          Discard
        </Button>
        <Button type="submit" size="sm" disabled={busy}>
          Save changes
        </Button>
      </div>
      <Dialog
        open={confirming}
        onOpenChange={open => {
          if (!open && !busy) onCancel();
        }}
      >
        <DialogContent
          className="sm:max-w-md"
          onKeyDown={e => e.stopPropagation()}
        >
          <DialogHeader>
            <DialogTitle>Save changes before leaving?</DialogTitle>
            <DialogDescription>
              If you leave without saving, you’ll lose your changes.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={onCancel}
            >
              Cancel
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={onDiscard}
            >
              Discard changes
            </Button>
            <Button size="sm" disabled={busy} onClick={onSave}>
              Save changes
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
