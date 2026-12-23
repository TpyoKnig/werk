import type {
  MobileDevice,
  MobilePairing,
} from '@n8n-werk/protocol/host-api/ipc';
import {CheckIcon} from 'lucide-react';
import {useEffect, useMemo, useState} from 'react';
import {encode} from 'uqr';

import {CopyButton} from '@/components/copy-button';
import {Button} from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

/** Dark on white in every theme: phone cameras don't all read a light code on a dark ground. */
function QrCode({text, label}: {text: string; label: string}) {
  const {size, path} = useMemo(() => {
    const code = encode(text, {ecc: 'M', border: 2});
    let d = '';

    code.data.forEach((row, y) =>
      row.forEach((dark, x) => {
        if (dark) d += `M${x} ${y}h1v1h-1z`;
      }),
    );

    return {size: code.size, path: d};
  }, [text]);

  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${size} ${size}`}
      shapeRendering="crispEdges"
      className="size-56 rounded-(--radius-control) border border-hairline"
    >
      <rect width={size} height={size} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  );
}

/** Whether `at` has passed, turning true on its own when it does. */
function usePassed(at: number): boolean {
  const [passed, setPassed] = useState<number>();

  useEffect(() => {
    const timer = setTimeout(() => setPassed(at), at - Date.now());

    return () => clearTimeout(timer);
  }, [at]);

  return passed === at;
}

/** Shows one pairing as a QR code and six digits, and says so once a phone has used it. */
export function PairPhoneDialog({
  pairing,
  address,
  devices,
  onNewCode,
  onClose,
}: {
  pairing: MobilePairing;
  address: string | null;
  devices: MobileDevice[];
  onNewCode: () => void;
  onClose: () => void;
}) {
  const [before] = useState(() => new Set(devices.map(d => d.id)));
  const paired = devices.find(d => !before.has(d.id));
  const expired = usePassed(pairing.expiresAt);

  return (
    <Dialog open onOpenChange={open => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{paired ? 'Phone paired' : 'Pair a phone'}</DialogTitle>
          <DialogDescription>
            {paired
              ? 'It stays connected until you remove it here.'
              : 'Scan this with your phone’s camera, on the same tailnet or network.'}
          </DialogDescription>
        </DialogHeader>

        {paired ? (
          <div className="flex items-center gap-2 py-6 type-body text-ink">
            <CheckIcon size={16} className="text-success-ink" />
            {paired.name}
          </div>
        ) : expired ? (
          <p className="py-6 type-small text-muted-ink">
            This code has expired.
          </p>
        ) : (
          <div className="flex flex-col items-center gap-4">
            {pairing.link && (
              <QrCode text={pairing.link} label="QR code to pair a phone" />
            )}
            <div className="flex w-full flex-col gap-1 type-small text-muted-ink">
              <div className="flex items-center gap-1">
                <span className="min-w-0 truncate">
                  Or open <span className="text-ink">{address}</span>
                </span>
                {address && (
                  <CopyButton
                    text={address}
                    label="Copy address"
                    className="opacity-100"
                  />
                )}
              </div>
              <div>
                and enter{' '}
                <span className="font-mono font-medium tracking-wider text-ink">
                  {pairing.code}
                </span>
              </div>
            </div>
          </div>
        )}

        <DialogFooter>
          {expired && !paired && (
            <Button variant="outline" onClick={onNewCode}>
              New code
            </Button>
          )}
          <Button onClick={onClose}>{paired ? 'Done' : 'Close'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
