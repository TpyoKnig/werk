import type {PrDiagram} from '@n8n-werk/protocol/host-api/pr-diagram';
import {
  DownloadIcon,
  MaximizeIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from 'lucide-react';
import type {Ref} from 'react';

import {Button} from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {cn} from '@/lib/utils';

import type {useNotesPanel} from './canvas';
import {NodePanel} from './node-panel';
import type {PanelSide} from './panel-state';

// The overlays the map and the sequence share.

/** Zoom out, zoom in, Fit and Export, top right of the frame. */
export function CanvasToolbar({
  ref,
  onZoom,
  onFit,
  onExport,
}: {
  ref: Ref<HTMLDivElement>;
  onZoom: (factor: number) => void;
  onFit: () => void;
  onExport: (kind: 'svg' | 'png') => void;
}) {
  return (
    <div
      ref={ref}
      className="absolute top-3 right-3 flex items-center gap-0.5 rounded-[var(--radius-control)] border border-hairline bg-surface/95 p-0.5 shadow-sm backdrop-blur"
    >
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Zoom out"
        title="Zoom out (−)"
        onClick={() => onZoom(0.8)}
      >
        <ZoomOutIcon />
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Zoom in"
        title="Zoom in (+)"
        onClick={() => onZoom(1.25)}
      >
        <ZoomInIcon />
      </Button>
      <Button
        variant="ghost"
        size="sm"
        title="Fit to the frame (0)"
        onClick={onFit}
      >
        <MaximizeIcon />
        Fit
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button variant="ghost" size="sm" title="Export the diagram">
              <DownloadIcon />
              Export
            </Button>
          }
        />
        <DropdownMenuContent align="end" sideOffset={6} className="min-w-32">
          <DropdownMenuItem onClick={() => onExport('svg')}>
            SVG
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => onExport('png')}>
            PNG
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/**
 * The shown component's notes panel over the canvas, on `side`. Only the panel takes the pointer; the column under it
 * is the canvas's. Resting on a preview keeps it, and a click in it pins it.
 */
export function NotesOverlay({
  diagram,
  panel,
  side,
  prFiles,
  onClose,
  onShowFile,
}: {
  diagram: PrDiagram;
  panel: ReturnType<typeof useNotesPanel>;
  side: PanelSide;
  prFiles: ReadonlySet<string>;
  onClose: () => void;
  onShowFile: (path: string) => void;
}) {
  const {shownId, pinned} = panel;
  const component = shownId
    ? diagram.components.find(c => c.id === shownId)
    : undefined;

  if (!component) return null;

  return (
    <div
      className={cn(
        'pointer-events-none absolute bottom-3 flex items-start',
        // The left has no toolbar to clear.
        side === 'left' ? 'top-3 left-3' : 'top-14 right-3',
      )}
    >
      <div
        className="pointer-events-auto flex max-h-full"
        onPointerEnter={panel.holdPreview}
        onPointerLeave={() => {
          if (!pinned) panel.previewSoon(null);
        }}
        onPointerDownCapture={() => {
          if (!pinned) panel.pin(component.id);
        }}
      >
        <NodePanel
          component={component}
          boundary={
            component.boundary
              ? diagram.boundaries.find(b => b.id === component.boundary)?.label
              : undefined
          }
          pinned={pinned === component.id}
          prFiles={prFiles}
          onClose={onClose}
          onShowFile={onShowFile}
        />
      </div>
    </div>
  );
}
