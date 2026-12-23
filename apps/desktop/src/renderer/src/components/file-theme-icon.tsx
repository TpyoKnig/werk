import {FileIcon, FolderIcon, FolderOpenIcon} from 'lucide-react';
import type {ReactNode} from 'react';
import {useSyncExternalStore} from 'react';

import {
  getActiveIconTheme,
  resolveIconUrl,
  subscribeIconTheme,
} from '@/lib/icon-theme';
import {cn} from '@/lib/utils';

/**
 * Renders an icon from the active custom file icon theme when one is selected and has a matching asset,
 * otherwise falls back to `fallback` (or Werk's default monochrome File/Folder icon).
 */
export function FileThemeIcon({
  name,
  dir = false,
  open = false,
  size = 14,
  className,
  fallback,
}: {
  name: string;
  dir?: boolean;
  open?: boolean;
  size?: number;
  className?: string;
  /** Custom fallback when Default icons are active or the pack lacks a folder icon. Pass `null` to render nothing. */
  fallback?: ReactNode;
}) {
  const pack = useSyncExternalStore(subscribeIconTheme, getActiveIconTheme);
  const src = pack ? resolveIconUrl(pack, name, {dir, open}) : null;

  if (src) {
    return (
      <img
        src={src}
        alt=""
        aria-hidden="true"
        width={size}
        height={size}
        style={{width: size, height: size}}
        className={cn('shrink-0 object-contain select-none', className)}
      />
    );
  }

  if (fallback !== undefined) return <>{fallback}</>;

  if (dir) {
    return open ? (
      <FolderOpenIcon
        size={size}
        className={cn('shrink-0 text-muted-ink', className)}
      />
    ) : (
      <FolderIcon
        size={size}
        className={cn('shrink-0 text-muted-ink', className)}
      />
    );
  }

  return (
    <FileIcon
      size={size}
      className={cn('shrink-0 text-muted-ink', className)}
    />
  );
}
