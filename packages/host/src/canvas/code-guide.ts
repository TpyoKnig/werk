import {mkdir, readFile, rm, unlink, writeFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';

import {type ExtraTools, fail, ok, toolFromDef} from '@n8n-werk/core';
import {
  CodeGuideInput,
  CodeGuideSnapshot,
  type GuideDiagram,
  guideDiagramFile,
  MAX_GUIDE_BYTES,
  MAX_GUIDE_FILE_BYTES,
  SHOW_CODE_GUIDE,
} from '@n8n-werk/protocol/host-api/code-guide';
import {previewKey} from '@n8n-werk/protocol/host-api/preview';
import {CloudSandbox} from '@n8n-werk/sandbox';

import type {BlobStore} from '../data/blob-store';
import {canvasDocument} from './canvas-kit';
import {type ThemeChoices, resolveTheme, themeCss} from './canvas-theme';
import {deduplicatePreviewDir, uploadPreviewToBlobs} from './preview-cas';

const snapshotPath = (threadDir: string, callId: string) =>
  join(threadDir, 'code-guides', `${previewKey(callId)}.json`);

/** Reads only saved evidence. A missing snapshot must never fall back to the working tree. */
export async function readCodeGuide(
  threadDir: string,
  callId: string,
): Promise<CodeGuideSnapshot> {
  const guide = CodeGuideSnapshot.parse(
    JSON.parse(await readFile(snapshotPath(threadDir, callId), 'utf8')),
  );

  if (guide.references.some(r => !guide.files[r.file]))
    throw new Error('The saved code guide has a missing file.');

  return guide;
}

const escapeHtml = (text: string) =>
  text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

/** A step's diagram as a page on the canvas kit, so it looks and behaves as a diagram in the chat does. */
export function diagramPage(
  title: string,
  diagram: GuideDiagram,
  theme = '',
): string {
  const {type, ...rest} = diagram;
  // kit.js writes steps[].text via innerHTML, while the guide schema treats it as plain text.
  const spec =
    diagram.type === 'diagram' && diagram.steps
      ? {
          ...rest,
          steps: diagram.steps.map(step => ({
            ...step,
            text: escapeHtml(step.text),
          })),
        }
      : rest;

  // Escaped so that no text in the spec can close the script.
  const json = JSON.stringify(spec).replaceAll('<', '\\u003c');

  return canvasDocument(
    title,
    `<div id="step-diagram"></div><script>canvas.${type}('#step-diagram', ${json});</script>`,
    theme,
  );
}

export function codeGuideTools({
  threadId,
  threadDir,
  designDir,
  projectKey,
  choices,
  blobs,
  deferred = false,
  onShown,
}: {
  threadId?: string;
  threadDir: string;
  /** Where to find the project's design for step diagrams, as for show_page. */
  designDir?: string;
  projectKey?: string;
  choices?: ThemeChoices;
  /** Optional cloud blob store: used when the sandbox runs in the cloud so step diagrams are persisted there. */
  blobs?: BlobStore;
  deferred?: boolean;
  onShown?: () => void;
}): ExtraTools {
  return {
    tools: {
      [SHOW_CODE_GUIDE]: toolFromDef({
        description:
          'Show a guided implementation walkthrough as an artifact. Supply ordered file references and comments on line ranges. The host captures the full current files, including uncommitted changes. The user scrolls through code and guidance, or jumps with a side navigator. A reference can have a diagram, drawn under its comment as in show_page: add one only where a picture explains the step better than text. Reuse a group to publish another version without changing the old snapshots.',
        schema: CodeGuideInput,
        async run(input, ctx) {
          if (!ctx.callId)
            return fail('This call has no id to save the code guide under.');

          try {
            const files: CodeGuideSnapshot['files'] = [];
            const references: CodeGuideSnapshot['references'] = [];
            const byPath = new Map<string, number>();
            let bytes = 0;

            for (const ref of input.references) {
              ctx.signal.throwIfAborted();
              const locations = ctx.sandbox.locate(ref.path);
              if (locations.length !== 1)
                throw new Error('Each reference must name one workspace file.');
              const {mount, abs} = locations[0]!;
              const relative = abs
                .slice(mount.path.length)
                .replaceAll('\\', '/')
                .replace(/^\//, '');

              if (!relative)
                throw new Error(
                  'Each reference must name a file, not a workspace folder.',
                );
              const path = `${mount.name}/${relative}`;
              let file = byPath.get(path);

              if (file === undefined) {
                const info = await ctx.sandbox.stat(abs);
                if (!info) throw new Error(`File not found: ${ref.path}`);
                if (info.size > MAX_GUIDE_FILE_BYTES)
                  throw new Error(
                    `File is too large for a code guide: ${ref.path}`,
                  );
                const text = await ctx.sandbox.readFile(ref.path);
                const size = Buffer.byteLength(text, 'utf8');
                if (size > MAX_GUIDE_FILE_BYTES)
                  throw new Error(
                    `File is too large for a code guide: ${ref.path}`,
                  );
                if (text.includes('\0'))
                  throw new Error(
                    `Code guides need UTF-8 text files: ${ref.path}`,
                  );
                bytes += size;
                if (bytes > MAX_GUIDE_BYTES)
                  throw new Error(
                    'The code guide exceeds the 5 MB snapshot limit.',
                  );
                file = files.length;
                byPath.set(path, file);
                files.push({path, text});
              }

              const text = files[file]!.text;
              const lines =
                text === ''
                  ? 0
                  : text.split('\n').length - (text.endsWith('\n') ? 1 : 0);

              if (ref.endLine > lines)
                throw new Error(
                  `Line ${ref.endLine} is outside ${ref.path} (${lines} lines).`,
                );
              references.push({
                file,
                title: ref.title,
                startLine: ref.startLine,
                endLine: ref.endLine,
                comment: ref.comment,
                ...(ref.diagram ? {diagram: ref.diagram} : {}),
              });
            }

            const guide: CodeGuideSnapshot = {
              title: input.title,
              question: input.question,
              summary: input.summary,
              capturedAt: Date.now(),
              files,
              references,
            };

            ctx.signal.throwIfAborted();

            const snapshot = snapshotPath(threadDir, ctx.callId);
            await mkdir(join(threadDir, 'code-guides'), {recursive: true});
            await writeFile(snapshot, JSON.stringify(guide), {flag: 'wx'});

            if (references.some(r => r.diagram)) {
              const key = previewKey(ctx.callId);
              const dir = join(threadDir, 'previews', key);
              const dataDir = dirname(dirname(threadDir));

              try {
                const theme = await resolveTheme({
                  choices,
                  projectDir: designDir,
                  projectKey,
                });

                await mkdir(dir, {recursive: true});

                for (const [i, r] of references.entries()) {
                  if (!r.diagram) continue;
                  await writeFile(
                    join(dir, guideDiagramFile(i)),
                    diagramPage(r.title, r.diagram, themeCss(theme.tokens)),
                  );
                }

                await deduplicatePreviewDir(dir, dataDir);
              } catch (err) {
                await unlink(snapshot).catch(() => {});
                await rm(dir, {recursive: true, force: true}).catch(() => {});
                throw err;
              }

              if (ctx.sandbox instanceof CloudSandbox && threadId && blobs) {
                await uploadPreviewToBlobs(
                  dir,
                  threadId,
                  key,
                  blobs,
                  dataDir,
                ).catch(err => {
                  console.error(
                    `[code-guide] failed to upload cloud step diagrams ${threadId}/${key}:`,
                    err,
                  );
                });
              }
            }

            onShown?.();

            return ok(
              `Showing a code guide with ${references.length} references and ${files.length} saved files. The guide preserves the files as they are now; later edits do not change it.`,
              input.title,
            );
          } catch (err) {
            return fail(
              err instanceof Error
                ? err.message
                : 'Could not save the code guide.',
            );
          }
        },
      }),
    },
    sections: [
      {
        slot: 'app',
        title: 'Code guides',
        body: `When the user asks to see an implementation or understand how code works, use ${SHOW_CODE_GUIDE}${deferred ? " (in the tool catalog's display namespace)" : ''} instead of pasting code snippets into chat. Read the files first, and give the references in explanation order. Keep the chat response short; the explanation belongs in the guide. When a picture helps a step, give that reference a diagram instead of a separate show_page. Use show_page for other diagrams and interactive UI, not for displaying source files.`,
      },
    ],
  };
}
