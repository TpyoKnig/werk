import {
  PREVIEW_SCHEME,
  type PreviewMessage,
} from '@n8n-werk/protocol/host-api/preview';
import {ExternalLinkIcon} from 'lucide-react';
import {useEffect, useRef, useState, useLayoutEffect} from 'react';

import {FileThemeIcon} from '@/components/file-theme-icon';
import {FileIcon, XIcon} from '@/components/icons';
import {ImageMenu} from '@/components/image-menu';
import {Markdown} from '@/components/markdown';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
} from '@/components/ui/dialog';

/** The full-size image, or a way to load it when the thumbnail is only a small preview. */
type FullImage = string | (() => Promise<string | null>);

/**
 * How the app shows a file that isn't an image: an HTML page, PDF, video or audio file from where it's served, or a
 * text file's contents, loaded when it's opened (null when it can't be shown).
 */
export type AttachmentView =
  | {kind: 'page' | 'pdf' | 'video' | 'audio'; src: string}
  | {kind: 'text'; load: () => Promise<string | null>};

/**
 * An attached file: a thumbnail for images that have one, otherwise its name.
 * Clicking a thumbnail opens the image in a larger viewer; clicking a file with a view shows it in the app (an HTML
 * page sandboxed, a PDF in Chromium's viewer, media in a player, text as it reads); clicking another file opens it in
 * its default app.
 */
export function AttachmentChip({
  name,
  preview,
  full,
  view,
  onOpenExternal,
  onRemove,
}: {
  name: string;
  preview?: string | null;
  /** Defaults to the preview itself. */
  full?: FullImage;
  /** How to show the file in the app, when it can be. */
  view?: AttachmentView;
  /** Opens the file in its default app. */
  onOpenExternal?: () => void;
  onRemove?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1).toUpperCase() : '';
  const base = dot > 0 ? name.slice(0, dot) : name;
  const label = (
    <>
      <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-surface ring-1 ring-hairline">
        <FileThemeIcon
          name={name}
          size={15}
          fallback={<FileIcon size={15} className="text-muted-ink" />}
        />
      </span>
      <span className="flex min-w-0 flex-col items-start text-left leading-tight">
        <span className="max-w-full truncate type-small font-medium text-ink">
          {base}
        </span>
        <span className="text-[11px] text-muted-ink">
          {ext === 'HTML' || ext === 'HTM'
            ? 'HTML page'
            : ext
              ? `${ext} file`
              : 'File'}
        </span>
      </span>
    </>
  );

  const onLabel = view ? () => setOpen(true) : onOpenExternal;

  return (
    <div
      title={name}
      className="group/chip relative flex h-12 max-w-56 shrink-0 items-center gap-2 overflow-hidden rounded-lg border border-hairline bg-surface-soft text-ink"
    >
      {preview ? (
        <button
          type="button"
          onClick={() => setOpen(true)}
          aria-label={`View ${name}`}
          className="h-full w-12 cursor-zoom-in"
        >
          <img
            src={preview}
            alt={name}
            className="h-full w-full object-cover"
          />
        </button>
      ) : onLabel ? (
        <button
          type="button"
          onClick={onLabel}
          aria-label={`Open ${name}`}
          className="flex h-full min-w-0 items-center gap-2.5 pr-3.5 pl-2 transition-colors hover:bg-floor-hover"
        >
          {label}
        </button>
      ) : (
        <div className="flex min-w-0 items-center gap-2.5 pr-3.5 pl-2">
          {label}
        </div>
      )}
      {onRemove && (
        <button
          type="button"
          onClick={onRemove}
          title={`Remove ${name}`}
          className="absolute top-0.5 right-0.5 hidden rounded-full bg-ink/70 p-0.5 text-surface group-hover/chip:block focus-visible:block max-md:block"
        >
          <XIcon size={12} />
        </button>
      )}
      {preview && (
        <Dialog open={open} onOpenChange={setOpen}>
          {open && (
            <ImageViewer name={name} preview={preview} full={full ?? preview} />
          )}
        </Dialog>
      )}
      {!preview && view && (
        <Dialog open={open} onOpenChange={setOpen}>
          {open && (
            <FileViewer
              name={name}
              view={view}
              onOpenExternal={onOpenExternal}
              onClose={() => setOpen(false)}
            />
          )}
        </Dialog>
      )}
    </div>
  );
}

/** A file shown in the app, in a dialog with its name, a way to open it elsewhere, and a close button. */
function FileViewer({
  name,
  view,
  onOpenExternal,
  onClose,
}: {
  name: string;
  view: AttachmentView;
  onOpenExternal?: () => void;
  onClose: () => void;
}) {
  // A page with focus keeps its keys in its frame; it posts the Escape presses it didn't use, which close the dialog.
  const body = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  useLayoutEffect(() => {
    close.current = onClose;
  });

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const msg = e.data as PreviewMessage;
      if (msg?.source !== PREVIEW_SCHEME || msg.type !== 'escape') return;
      const frame = body.current?.querySelector('iframe');
      if (frame && frame.contentWindow === e.source) close.current();
    };

    window.addEventListener('message', onMessage);

    return () => window.removeEventListener('message', onMessage);
  }, []);

  return (
    <DialogContent
      ref={body}
      showCloseButton={false}
      className="flex h-[calc(100dvh-6rem)] w-[calc(100vw-6rem)] max-w-none flex-col gap-0 overflow-hidden p-0 max-md:h-[100dvh] max-md:w-screen max-md:rounded-none max-md:border-0 sm:max-w-none"
    >
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-hairline bg-surface-soft pr-2 pl-4">
        <FileThemeIcon
          name={name}
          size={15}
          fallback={<FileIcon size={15} className="shrink-0 text-muted-ink" />}
        />
        <DialogTitle className="min-w-0 flex-1 truncate type-small font-medium text-ink">
          {name}
        </DialogTitle>
        {onOpenExternal && (
          <button
            type="button"
            onClick={onOpenExternal}
            className="flex h-7 items-center gap-1.5 rounded-md px-2 type-small text-muted-ink hover:bg-floor-hover hover:text-ink"
          >
            <ExternalLinkIcon size={13} />
            {view.kind === 'page' ? 'Open in browser' : 'Open in default app'}
          </button>
        )}
        {onOpenExternal && <div className="mx-1 h-4 w-px bg-hairline" />}
        <DialogClose
          aria-label="Close"
          className="flex size-7 items-center justify-center rounded-md text-muted-ink hover:bg-floor-hover hover:text-ink"
        >
          <XIcon size={15} />
        </DialogClose>
      </div>
      <FileBody name={name} view={view} />
    </DialogContent>
  );
}

function FileBody({name, view}: {name: string; view: AttachmentView}) {
  switch (view.kind) {
    case 'page':
      return (
        <iframe
          title={name}
          src={view.src}
          // No allow-same-origin: the page gets an opaque origin, so it can't touch the app.
          sandbox="allow-scripts allow-forms"
          className="min-h-0 flex-1 border-0 bg-white"
        />
      );
    case 'pdf':
      // Unsandboxed, since Chromium won't show its viewer in a sandboxed frame; the PDF itself runs no code.
      return (
        <iframe
          title={name}
          src={view.src}
          className="min-h-0 flex-1 border-0 bg-surface"
        />
      );
    case 'video':
      return (
        <div className="flex min-h-0 flex-1 items-center justify-center bg-black">
          <video
            src={view.src}
            controls
            autoPlay
            className="max-h-full max-w-full"
          >
            {/* The user's own file, which comes with no captions. */}
            <track kind="captions" />
          </video>
        </div>
      );
    case 'audio':
      return (
        <div className="flex min-h-0 flex-1 items-center justify-center bg-surface p-8">
          <audio src={view.src} controls autoPlay className="w-full max-w-xl">
            <track kind="captions" />
          </audio>
        </div>
      );
    case 'text':
      return <TextBody name={name} load={view.load} />;
  }
}

/** A text file as it reads: Markdown rendered, anything else as plain monospace text. */
function TextBody({
  name,
  load,
}: {
  name: string;
  load: () => Promise<string | null>;
}) {
  const [text, setText] = useState<string | null>();
  useEffect(() => {
    let live = true;
    load()
      .then(t => live && setText(t))
      .catch(() => live && setText(null));

    return () => {
      live = false;
    };
  }, [load]);

  return (
    <div className="min-h-0 flex-1 overflow-auto bg-surface">
      {text === undefined ? null : text === null ? (
        <p className="p-6 type-small text-muted-ink">
          This file can't be shown here.
        </p>
      ) : /\.(md|markdown)$/i.test(name) ? (
        <div className="mx-auto max-w-(--content-width) px-8 py-6">
          <Markdown text={text} />
        </div>
      ) : (
        <pre className="p-6 font-mono text-[12px] leading-relaxed whitespace-pre-wrap text-ink">
          {text}
        </pre>
      )}
    </div>
  );
}

/** The larger image viewer a thumbnail opens, where right-clicking copies or saves the image; render inside an open Dialog. */
export function ImageViewer({
  name,
  preview,
  full,
}: {
  name: string;
  preview: string;
  full: FullImage;
}) {
  const [src, setSrc] = useState(typeof full === 'string' ? full : preview);
  useEffect(() => {
    if (typeof full === 'string') return;
    let live = true;
    full()
      .then(url => live && url && setSrc(url))
      .catch(() => {});

    return () => {
      live = false;
    };
  }, [full]);

  return (
    <DialogContent
      showCloseButton={false}
      className="w-auto max-w-[calc(100vw-4rem)] gap-2 overflow-visible bg-transparent p-0 shadow-none ring-0 sm:max-w-[calc(100vw-4rem)]"
    >
      <DialogTitle className="sr-only">{name}</DialogTitle>
      <ImageMenu name={name} src={src}>
        <img
          src={src}
          alt={name}
          className="max-h-[calc(100dvh-7rem)] max-w-full rounded-lg object-contain shadow-(--shadow-lg)"
        />
      </ImageMenu>
      <p className="truncate text-center type-small text-surface">{name}</p>
    </DialogContent>
  );
}
