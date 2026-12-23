import type {ScriptStep, ToolFileEdit} from '@n8n-werk/protocol';
import {
  Code2Icon,
  CornerDownRightIcon,
  FileTextIcon,
  FolderIcon,
  PencilIcon,
  SearchIcon,
  TerminalIcon,
} from 'lucide-react';
import {
  type ReactElement,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from 'react';

import {CodeBlock, CodePre} from '@/components/code-block';
import {languageFor} from '@/components/code-languages';
import {FileTree} from '@/components/file-tree';
import {ChevronRightIcon} from '@/components/icons';
import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {useArtifacts} from '@/features/artifacts/context';
import {LineStat} from '@/features/changes/diff-meter';
import {DiffViewer} from '@/features/changes/lazy-viewers';
import {WithSplitMenu} from '@/features/panes';
import {CommandTerminal} from '@/features/terminal';
import {host} from '@/lib/host';
import {cn} from '@/lib/utils';

import type {Item} from './transcript-reducer';

type ScriptItem = Extract<Item, {kind: 'tool'}>;
type EditEntry = Extract<ToolFileEdit, {kind: 'edit'}>;

const FILE_TOOLS = new Set([
  'read_file',
  'edit_file',
  'multi_edit',
  'write_file',
]);

const ALIGN_CONTENT = '[&_pre]:pl-[33px] [&_.font-mono>div]:pl-[33px]';
const CAP = 16;

function plural(n: number, one: string, many = one + 's'): string {
  return `${n} ${n === 1 ? one : many}`;
}

function splitPath(full: string): {name: string; dir: string} {
  const i = full.lastIndexOf('/');

  return i === -1
    ? {name: full, dir: ''}
    : {name: full.slice(i + 1), dir: full.slice(0, i)};
}

function timing(item: ScriptItem): string | null {
  const m = item.summary?.match(/(\d+)ms\)$/);
  if (!m) return null;
  const ms = Number(m[1]);

  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`;
}

function parseOutput(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function parseJsonString(
  text: string,
): {ok: true; value: unknown} | {ok: false} {
  const trimmed = text.trim();

  if (
    !(
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'))
    )
  ) {
    return {ok: false};
  }

  try {
    return {ok: true, value: JSON.parse(trimmed)};
  } catch {
    return {ok: false};
  }
}

function formatRawView(data: unknown): {isJson: boolean; text: string} {
  if (typeof data !== 'string') {
    return {isJson: true, text: JSON.stringify(data, null, 2)};
  }

  const parsed = parseJsonString(data);

  return parsed.ok
    ? {isJson: true, text: JSON.stringify(parsed.value, null, 2)}
    : {isJson: false, text: data};
}

function print(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

function lineCount(text: string): number {
  if (!text) return 0;

  return (text.match(/\n/g)?.length ?? 0) + (text.endsWith('\n') ? 0 : 1);
}

function isNonZeroExit(step: ScriptStep): boolean {
  return step.status === 'error' && step.exitCode !== undefined;
}

/** The step never ran: the user rejected it, or nobody answered its approval card. */
function isRefused(step: ScriptStep): boolean {
  return step.status === 'denied' || step.status === 'unanswered';
}

function stepMeta(step: ScriptStep): string {
  if (step.status === 'running') return 'Unfinished';
  if (step.status === 'denied') return 'Denied';
  if (step.status === 'unanswered') return 'Not answered';

  if (step.exitCode !== undefined) {
    return step.exitCode === 0 ? 'Passed' : `Exit ${step.exitCode}`;
  }

  if (step.status === 'error') return 'Failed';

  if (step.count !== undefined) {
    if (step.tool === 'search') return plural(step.count, 'match', 'matches');
    if (step.tool === 'read_file') return plural(step.count, 'line');

    return plural(step.count, 'file');
  }

  if (step.tool === 'edit_file' || step.tool === 'multi_edit') return 'Edited';

  return 'Done';
}

function stepsSummary(steps: ScriptStep[]): string {
  const c = {
    edit: 0,
    read: 0,
    search: 0,
    list: 0,
    cmd: 0,
    other: 0,
    denied: 0,
    unanswered: 0,
  };

  for (const s of steps) {
    if (s.status === 'denied' || s.status === 'unanswered') {
      c[s.status]++;
      continue;
    }

    if (s.tool === 'read_file') c.read++;
    else if (s.tool === 'list_files') c.list++;
    else if (s.tool === 'search') c.search++;
    else if (s.tool === 'run_command') c.cmd++;
    else if (FILE_TOOLS.has(s.tool)) c.edit++;
    else c.other++;
  }

  return [
    c.edit && `${c.edit} edited`,
    c.read && `${c.read} read`,
    c.search && `${c.search} searched`,
    c.list && `${c.list} listed`,
    c.cmd && plural(c.cmd, 'command'),
    c.other && plural(c.other, 'call'),
    c.denied && `${c.denied} denied`,
    c.unanswered && `${c.unanswered} not answered`,
  ]
    .filter(Boolean)
    .join(' · ');
}

function editStats(edits: EditEntry[]): {additions: number; deletions: number} {
  const ls = (t: string) => (t === '' ? [] : t.split('\n'));
  let additions = 0;
  let deletions = 0;

  for (const e of edits) {
    const a = ls(e.oldString ?? '');
    const b = ls(e.newString ?? '');
    let s = 0;
    while (s < a.length && s < b.length && a[s] === b[s]) s++;
    let n = 0;

    while (
      n < a.length - s &&
      n < b.length - s &&
      a[a.length - 1 - n] === b[b.length - 1 - n]
    ) {
      n++;
    }

    deletions += a.length - s - n;
    additions += b.length - s - n;
  }

  return {additions, deletions};
}

function StepIcon({
  tool,
  className,
}: {
  tool: string;
  className?: string;
}): ReactElement {
  const p = {size: 13, className: cn('shrink-0', className)};
  if (tool === 'read_file') return <FileTextIcon {...p} />;
  if (tool === 'list_files') return <FolderIcon {...p} />;
  if (tool === 'search') return <SearchIcon {...p} />;
  if (tool === 'run_command') return <TerminalIcon {...p} />;
  if (FILE_TOOLS.has(tool)) return <PencilIcon {...p} />;

  return <Code2Icon {...p} />;
}

function squareColor(index: number, green: number, red: number): string {
  if (index < green) return 'bg-diff-insert-ink';
  if (index < green + red) return 'bg-diff-delete-ink';

  return 'bg-surface-strong';
}

/** Five green/red squares for an edit step, with exact +N −M counts on hover. */
function DiffSquares({
  additions,
  deletions,
}: {
  additions: number;
  deletions: number;
}): ReactElement {
  const total = additions + deletions;
  const green = total ? Math.round((additions / total) * 5) : 0;
  const red = total
    ? Math.min(5 - green, Math.round((deletions / total) * 5))
    : 0;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            className="inline-flex shrink-0 items-center gap-px py-1"
            aria-label={`+${additions} −${deletions}`}
          />
        }
      >
        {Array.from({length: 5}, (_, i) => (
          <span
            key={i}
            className={cn('size-2 rounded-[2px]', squareColor(i, green, red))}
          />
        ))}
      </TooltipTrigger>
      <TooltipContent side="top">
        <LineStat
          additions={additions}
          deletions={deletions}
          className="text-[11px]"
        />
      </TooltipContent>
    </Tooltip>
  );
}

/** Shows the first ~16 lines with a fade and a "Show all" link; clicking enables bounded scrolling. */
function Capped({
  lines,
  unit = 'lines',
  children,
}: {
  lines: number;
  unit?: string;
  children: ReactNode;
}): ReactElement {
  const [all, setAll] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const overflows = lines > CAP;
  const capped = overflows && !all;
  const scrollable = overflows && all;

  const toggle = () => {
    setAll(prev => {
      if (prev && bodyRef.current) bodyRef.current.scrollTop = 0;

      return !prev;
    });
  };

  return (
    <div className="border-b border-hairline bg-code-bg">
      <div
        ref={bodyRef}
        className={cn(
          'relative',
          capped && 'max-h-[288px] overflow-hidden',
          scrollable &&
            'max-h-[420px] overflow-y-auto [&::-webkit-scrollbar-thumb]:bg-surface-strong [&::-webkit-scrollbar-thumb:hover]:bg-hairline-strong',
        )}
      >
        {children}
        {capped && (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-linear-to-b from-transparent to-code-bg" />
        )}
      </div>
      {overflows && (
        <button
          type="button"
          onClick={toggle}
          className={cn(
            'w-full cursor-pointer py-1.5 pl-[33px] text-left text-[11.5px] text-muted-soft transition-colors hover:text-ink',
            scrollable && 'border-t border-hairline/70',
          )}
        >
          {scrollable ? 'Show less' : `Show all ${lines} ${unit}`}
        </button>
      )}
    </div>
  );
}

function Row({
  open,
  onToggle,
  children,
  className,
}: {
  open?: boolean;
  onToggle?: () => void;
  children: ReactNode;
  className?: string;
}): ReactElement {
  const cls = cn(
    'group/r flex w-full items-center gap-2 px-3 py-[6px] text-left',
    className,
  );

  if (!onToggle) {
    return (
      <div className={cls}>
        {children}
        <span className="w-3 shrink-0" />
      </div>
    );
  }

  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={onToggle}
      className={cn(
        cls,
        'cursor-pointer transition-colors hover:bg-floor-hover',
        open &&
          'bg-code-bg shadow-[inset_0_1px_0_var(--color-hairline)] hover:bg-code-bg',
      )}
    >
      {children}
      <ChevronRightIcon
        size={11}
        className={cn(
          'shrink-0 text-muted-soft transition-[rotate,opacity] duration-(--duration-fast)',
          open
            ? 'rotate-90 text-ink opacity-100'
            : 'opacity-40 group-hover/r:opacity-100',
        )}
      />
    </button>
  );
}

/* ---------- return fields ---------- */

type Field =
  | {key: string; kind: 'scalar'; value: string}
  | {
      key: string;
      kind: 'code';
      summary: string;
      code: string;
      language?: string;
    }
  | {key: string; kind: 'list'; summary: string; items: string[]}
  | {key: string; kind: 'json'; summary: string; value: unknown};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function inferFieldLanguage(
  key: string,
  steps: ScriptStep[],
): string | undefined {
  const fromKey = languageFor(key);
  if (fromKey) return fromKey;

  const normKey = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!normKey) return undefined;

  for (const step of steps) {
    if (step.tool !== 'read_file' || !step.subject) continue;
    const base = step.subject.split('/').pop() ?? '';
    const stem = base
      .replace(/\.[^.]+$/, '')
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '');

    if (stem && (normKey.includes(stem) || stem.includes(normKey))) {
      return languageFor(step.subject);
    }
  }

  return undefined;
}

function jsonSummary(value: unknown): string {
  if (Array.isArray(value)) return plural(value.length, 'item');
  if (isPlainObject(value)) return plural(Object.keys(value).length, 'key');

  return 'JSON';
}

function fieldsFor(value: unknown, steps: ScriptStep[]): Field[] | null {
  if (!isPlainObject(value)) return null;
  const entries = Object.entries(value);
  if (entries.length === 0) return null;

  return entries.map(([key, v]): Field => {
    if (
      v === null ||
      v === undefined ||
      ['number', 'boolean'].includes(typeof v)
    ) {
      return {key, kind: 'scalar', value: String(v)};
    }

    if (typeof v === 'string') {
      const json = parseJsonString(v);

      if (json.ok) {
        return {
          key,
          kind: 'json',
          summary: jsonSummary(json.value),
          value: json.value,
        };
      }

      if (v.includes('\n') || v.length > 80) {
        return {
          key,
          kind: 'code',
          summary: plural(lineCount(v), 'line'),
          code: v,
          language: inferFieldLanguage(key, steps),
        };
      }

      return {key, kind: 'scalar', value: JSON.stringify(v)};
    }

    if (Array.isArray(v) && v.every(x => typeof x === 'string')) {
      return {key, kind: 'list', summary: plural(v.length, 'item'), items: v};
    }

    return {
      key,
      kind: 'json',
      summary: Array.isArray(v)
        ? plural(v.length, 'item')
        : plural(Object.keys(v as object).length, 'key'),
      value: v,
    };
  });
}

function returnSummary(value: unknown): string {
  if (typeof value === 'string') {
    const json = parseJsonString(value);
    if (json.ok) return returnSummary(json.value);
    const lines = lineCount(value);

    return lines > 1 ? plural(lines, 'line') : value.slice(0, 60);
  }

  if (Array.isArray(value)) return plural(value.length, 'item');

  if (isPlainObject(value)) {
    return plural(Object.keys(value).length, 'field');
  }

  return String(value);
}

function ListBody({items}: {items: string[]}): ReactElement {
  return (
    <div className="py-2 font-mono text-[11.5px]">
      {items.map((f, idx) => (
        <div
          key={`${idx}-${f}`}
          className="truncate px-3 py-0.5 text-muted-ink"
        >
          {f}
        </div>
      ))}
    </div>
  );
}

function FormattedCapped({
  value,
  language,
}: {
  value: unknown;
  language?: string;
}): ReactElement {
  if (typeof value === 'string') {
    const json = parseJsonString(value);

    if (json.ok) {
      const formatted = JSON.stringify(json.value, null, 2);

      return (
        <Capped lines={lineCount(formatted)}>
          <CodeBlock
            language="json"
            code={formatted}
            wrap
            className="max-h-none overflow-visible rounded-none border-0 bg-transparent px-3 py-2.5"
          />
        </Capped>
      );
    }

    if (language) {
      return (
        <Capped lines={lineCount(value)}>
          <CodeBlock
            language={language}
            code={value}
            wrap
            className="max-h-none overflow-visible rounded-none border-0 bg-transparent px-3 py-2.5"
          />
        </Capped>
      );
    }

    return (
      <Capped lines={lineCount(value)}>
        <CodePre className="max-h-none overflow-visible rounded-none border-0 bg-transparent px-3 py-2.5 text-[11.5px]">
          {value}
        </CodePre>
      </Capped>
    );
  }

  if (value !== null && typeof value === 'object') {
    const formatted = JSON.stringify(value, null, 2);

    return (
      <Capped lines={lineCount(formatted)}>
        <CodeBlock
          language="json"
          code={formatted}
          wrap
          className="max-h-none overflow-visible rounded-none border-0 bg-transparent px-3 py-2.5"
        />
      </Capped>
    );
  }

  return (
    <div className="border-b border-hairline bg-code-bg py-2.5 pr-3 pl-[33px] font-mono text-[11.5px] text-ink">
      {String(value)}
    </div>
  );
}

function FieldDetail({field}: {field: Field}): ReactElement | null {
  if (field.kind === 'code') {
    if (field.language) {
      return (
        <Capped lines={lineCount(field.code)}>
          <CodeBlock
            className="max-h-none overflow-visible rounded-none border-0 bg-transparent px-3 py-2.5"
            language={field.language}
            code={field.code}
            wrap
          />
        </Capped>
      );
    }

    return (
      <Capped lines={lineCount(field.code)}>
        <CodePre className="max-h-none overflow-visible rounded-none border-0 bg-transparent px-3 py-2.5 text-[11.5px]">
          {field.code}
        </CodePre>
      </Capped>
    );
  }

  if (field.kind === 'list') {
    return (
      <Capped lines={field.items.length} unit="items">
        <ListBody items={field.items} />
      </Capped>
    );
  }

  if (field.kind === 'json') {
    const j = JSON.stringify(field.value, null, 2);

    return (
      <Capped lines={lineCount(j)}>
        <CodeBlock
          language="json"
          code={j}
          wrap
          className="max-h-none overflow-visible rounded-none border-0 bg-transparent px-3 py-2.5"
        />
      </Capped>
    );
  }

  return null;
}

function ReturnSection({
  value,
  steps,
  defaultOpen = false,
}: {
  value: unknown;
  steps: ScriptStep[];
  defaultOpen?: boolean;
}): ReactElement {
  const [retOpen, setRetOpen] = useState(defaultOpen);
  const [openField, setOpenField] = useState<Record<string, boolean>>({});
  const fields = fieldsFor(value, steps);

  return (
    <div className={cn(steps.length > 0 && 'border-t border-hairline')}>
      <Row open={retOpen} onToggle={() => setRetOpen(v => !v)}>
        <CornerDownRightIcon size={13} className="shrink-0 text-muted-soft" />
        <span className="w-11 shrink-0 text-[11.5px] text-muted-soft">
          Return
        </span>
        <span className="flex-1" />
        <span className="shrink-0 text-[11.5px] text-muted-soft tabular-nums">
          {fields ? plural(fields.length, 'field') : returnSummary(value)}
        </span>
      </Row>
      {retOpen &&
        (fields ? (
          <div className="mb-0.5">
            {fields.map(f => (
              <div key={f.key}>
                <Row
                  className="pl-[33px]"
                  open={openField[f.key]}
                  onToggle={
                    f.kind === 'scalar'
                      ? undefined
                      : () => setOpenField(s => ({...s, [f.key]: !s[f.key]}))
                  }
                >
                  <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-muted-ink">
                    {f.key}
                  </span>
                  <span
                    className={cn(
                      'shrink-0 text-[11.5px] tabular-nums',
                      f.kind === 'scalar'
                        ? 'font-mono text-muted-ink'
                        : 'text-muted-soft',
                    )}
                  >
                    {f.kind === 'scalar' ? f.value : f.summary}
                  </span>
                </Row>
                {openField[f.key] && (
                  <div className={ALIGN_CONTENT}>
                    <FieldDetail field={f} />
                  </div>
                )}
              </div>
            ))}
          </div>
        ) : (
          <div className={ALIGN_CONTENT}>
            <FormattedCapped value={value} />
          </div>
        ))}
    </div>
  );
}

/* ---------- step previews ---------- */

type ReadPreviewState =
  | {kind: 'loading'}
  | {kind: 'text'; text: string}
  | {kind: 'image'; url: string}
  | {kind: 'note'; message: string};

function ReadFilePreview({path}: {path: string}): ReactElement {
  const [state, setState] = useState<ReadPreviewState>({kind: 'loading'});

  useEffect(() => {
    let cancelled = false;

    host
      .readFile(path)
      .then(artifact => {
        if (cancelled) return;

        if (artifact.type === 'text') {
          setState({kind: 'text', text: artifact.text});
        } else if (artifact.type === 'image') {
          setState({kind: 'image', url: artifact.url});
        } else if (artifact.type === 'unsupported') {
          setState({kind: 'note', message: artifact.reason});
        } else {
          setState({
            kind: 'note',
            message: 'Preview unavailable in transcript',
          });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setState({kind: 'note', message: 'File could not be read'});
        }
      });

    return () => {
      cancelled = true;
    };
  }, [path]);

  if (state.kind === 'loading') {
    return (
      <div className="border-b border-hairline bg-code-bg py-2 pr-3 pl-[33px] text-[11.5px] text-muted-soft">
        Loading file…
      </div>
    );
  }

  if (state.kind === 'image') {
    return (
      <div className="border-b border-hairline bg-code-bg py-3 pr-3 pl-[33px]">
        <img
          src={state.url}
          alt={path}
          className="max-h-[260px] rounded-(--radius-sm)"
        />
      </div>
    );
  }

  if (state.kind === 'note') {
    return (
      <div className="border-b border-hairline bg-code-bg py-2 pr-3 pl-[33px] text-[11.5px] text-muted-soft">
        {state.message}
      </div>
    );
  }

  return (
    <Capped lines={lineCount(state.text)}>
      <CodeBlock
        language={languageFor(path)}
        code={state.text}
        wrap
        className="max-h-none overflow-visible rounded-none border-0 bg-transparent px-3 py-2.5"
      />
    </Capped>
  );
}

const SEARCH_LINE = /^(.+?):(\d+):(.*)$/;

function SearchOutput({output}: {output: string}): ReactElement {
  const {openFile} = useArtifacts();
  const lines = output.split('\n').filter(Boolean);
  const parsed = lines.map(line => {
    const m = SEARCH_LINE.exec(line);

    return m
      ? {path: m[1] ?? '', line: m[2] ?? '', text: m[3] ?? ''}
      : {raw: line};
  });

  return (
    <Capped lines={parsed.length * 2}>
      <div className="py-1.5 font-mono text-[11.5px] leading-relaxed">
        {parsed.map((entry, idx) =>
          'raw' in entry ? (
            <div
              key={idx}
              className="py-0.5 pr-3 pl-[33px] whitespace-pre-wrap text-muted-soft [overflow-wrap:anywhere]"
            >
              {entry.raw}
            </div>
          ) : (
            <div key={idx} className="space-y-0.5 py-1 pr-3 pl-[33px]">
              {openFile ? (
                <button
                  type="button"
                  onClick={() => openFile(entry.path)}
                  className="block cursor-pointer text-left text-muted-soft hover:text-ink hover:underline"
                >
                  {entry.path}:{entry.line}
                </button>
              ) : (
                <div className="text-muted-soft">
                  {entry.path}:{entry.line}
                </div>
              )}
              <div className="truncate text-ink">{entry.text.trim()}</div>
            </div>
          ),
        )}
      </div>
    </Capped>
  );
}

function StepDetail({
  step,
  changes,
  canReadPreview,
  softExit,
}: {
  step: ScriptStep;
  changes: EditEntry[];
  canReadPreview: boolean;
  softExit: boolean;
}): ReactElement | null {
  if (changes.length > 0) {
    return (
      <div className="border-b border-hairline bg-code-bg">
        {changes.map((e, k) => (
          <div key={k} className={cn(k > 0 && 'border-t border-hairline')}>
            <DiffViewer
              path={step.subject}
              original={e.oldString ?? ''}
              modified={e.newString ?? ''}
              lineNumbers={false}
            />
          </div>
        ))}
      </div>
    );
  }

  if (step.tool === 'run_command') {
    const termOutput =
      (step.output ?? '') +
      (step.exitCode !== undefined ? `\n\n[exit code ${step.exitCode}]` : '');

    return (
      <div className="border-b border-hairline">
        <CommandTerminal
          command={step.subject}
          output={termOutput}
          running={step.status === 'running'}
          failed={(step.status === 'error' || isRefused(step)) && !softExit}
          flush
          padding="py-2.5 pr-3 pl-[33px]"
        />
      </div>
    );
  }

  if (canReadPreview) {
    return (
      <div className={ALIGN_CONTENT}>
        <ReadFilePreview key={step.subject} path={step.subject} />
      </div>
    );
  }

  if (!step.output) return null;

  if (step.tool === 'list_files') {
    const lines = step.output.split('\n').filter(Boolean);

    return (
      <Capped lines={lines.length} unit="items">
        <FileTree
          output={step.output}
          className="max-h-none overflow-visible rounded-none border-0 bg-transparent py-1.5 pr-3 pl-[25px]"
        />
      </Capped>
    );
  }

  if (step.tool === 'search') {
    return <SearchOutput output={step.output} />;
  }

  return (
    <div className={ALIGN_CONTENT}>
      <FormattedCapped value={step.output} />
    </div>
  );
}

function OpenFileButton({
  path,
  visible,
}: {
  path: string;
  visible: boolean;
}): ReactElement | null {
  const {openFile, canSplit} = useArtifacts();
  if (!openFile || !path) return null;

  return (
    <WithSplitMenu
      onOpen={() => openFile(path)}
      onSplit={canSplit ? edge => openFile(path, edge) : undefined}
    >
      <button
        type="button"
        onClick={() => openFile(path)}
        className={cn(
          'shrink-0 cursor-pointer rounded-(--radius-sm) px-1.5 py-px text-[11px] text-muted-soft transition-opacity hover:bg-surface-strong hover:text-ink',
          visible ? 'opacity-100' : 'opacity-0 group-hover/r:opacity-100',
        )}
      >
        Open
      </button>
    </WithSplitMenu>
  );
}

function stepTone(step: ScriptStep, soft: boolean, boldSoft = false): string {
  if (soft)
    return boldSoft ? 'font-medium text-warning-ink' : 'text-warning-ink';
  if (step.status === 'error' || isRefused(step)) return 'text-danger';

  return 'text-muted-soft';
}

function StepTrailing({
  step,
  changes,
  soft,
  expandable,
  open,
  onToggle,
}: {
  step: ScriptStep;
  changes: EditEntry[];
  soft: boolean;
  expandable: boolean;
  open: boolean;
  onToggle: () => void;
}): ReactElement {
  const chevron = expandable ? (
    <ChevronRightIcon
      size={11}
      className={cn(
        'shrink-0 text-muted-soft transition-[rotate,opacity] duration-(--duration-fast)',
        open
          ? 'rotate-90 text-ink opacity-100'
          : 'opacity-40 group-hover/r:opacity-100',
      )}
    />
  ) : (
    <span className="w-3 shrink-0" />
  );

  if (changes.length > 0) {
    return (
      <>
        <DiffSquares {...editStats(changes)} />
        {expandable ? (
          <button
            type="button"
            tabIndex={-1}
            aria-hidden="true"
            onClick={onToggle}
            className="inline-flex shrink-0 cursor-pointer items-center"
          >
            {chevron}
          </button>
        ) : (
          chevron
        )}
      </>
    );
  }

  const meta = (
    <span
      className={cn(
        'shrink-0 text-[11.5px] tabular-nums',
        stepTone(step, soft, true),
      )}
    >
      {stepMeta(step)}
    </span>
  );

  if (!expandable) {
    return (
      <>
        {meta}
        {chevron}
      </>
    );
  }

  return (
    <button
      type="button"
      tabIndex={-1}
      aria-hidden="true"
      onClick={onToggle}
      className="inline-flex shrink-0 cursor-pointer items-center gap-2"
    >
      {meta}
      {chevron}
    </button>
  );
}

function InlineStep({
  step,
  label,
  edits,
  scriptOk,
}: {
  step: ScriptStep;
  label: string;
  edits: ToolFileEdit[];
  scriptOk: boolean;
}): ReactElement {
  const soft = scriptOk && isNonZeroExit(step);
  const canReadPreview =
    step.tool === 'read_file' &&
    step.status === 'ok' &&
    Boolean(step.subject) &&
    !step.output;

  const changes = edits.filter((e): e is EditEntry => e.kind === 'edit');
  const expandable =
    Boolean(step.output) ||
    changes.length > 0 ||
    canReadPreview ||
    (step.tool === 'run_command' && step.exitCode !== undefined);

  const [open, setOpen] = useState(
    (step.status === 'error' || isRefused(step)) && !soft,
  );

  const isFileStep = FILE_TOOLS.has(step.tool) && Boolean(step.subject);
  const {name, dir} = isFileStep
    ? splitPath(step.subject)
    : {name: step.subject, dir: ''};

  const toggle = () => setOpen(v => !v);

  const subjectContent = (
    <>
      <StepIcon tool={step.tool} className={stepTone(step, soft)} />
      <span className="w-11 shrink-0 text-[11.5px] text-muted-soft">
        {label}
      </span>
      <span
        className={cn(
          'min-w-0 flex-1 truncate text-[12px]',
          step.tool === 'run_command' && 'font-mono text-[11.5px]',
        )}
        title={step.subject}
      >
        <span className="text-ink">{name}</span>
        {dir && <span className="ml-1.5 text-muted-soft">{dir}</span>}
      </span>
    </>
  );

  return (
    <div>
      <div
        className={cn(
          'group/r flex w-full items-center gap-2 px-3 py-[6px] text-left transition-colors',
          expandable && 'hover:bg-floor-hover',
          open &&
            expandable &&
            'bg-code-bg shadow-[inset_0_1px_0_var(--color-hairline)] hover:bg-code-bg',
        )}
      >
        {expandable ? (
          <button
            type="button"
            aria-expanded={open}
            onClick={toggle}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
          >
            {subjectContent}
          </button>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-2">
            {subjectContent}
          </div>
        )}
        {isFileStep && <OpenFileButton path={step.subject} visible={open} />}
        <StepTrailing
          step={step}
          changes={changes}
          soft={soft}
          expandable={expandable}
          open={open}
          onToggle={toggle}
        />
      </div>
      {open && expandable && (
        <StepDetail
          step={step}
          changes={changes}
          canReadPreview={canReadPreview}
          softExit={soft}
        />
      )}
    </div>
  );
}

function ScriptStepsList({
  steps,
  fileEdits,
  label,
  scriptOk,
}: {
  steps: ScriptStep[];
  fileEdits?: ToolFileEdit[];
  label: (tool: string) => string;
  scriptOk: boolean;
}): ReactElement {
  return (
    <div>
      {steps.map((step, i) => {
        // Without an operation id, a repeated edit to the same file cannot be attributed reliably.
        const editable =
          step.status === 'ok' &&
          (step.tool === 'edit_file' || step.tool === 'multi_edit');

        const unique =
          editable &&
          steps.filter(
            s =>
              s.subject === step.subject &&
              (s.tool === 'edit_file' || s.tool === 'multi_edit'),
          ).length === 1;

        return (
          <InlineStep
            key={i}
            step={step}
            label={step.tool === 'call_tool' ? 'Call' : label(step.tool)}
            edits={
              unique
                ? (fileEdits?.filter(e => e.path === step.subject) ?? [])
                : []
            }
            scriptOk={scriptOk}
          />
        );
      })}
    </div>
  );
}

/* ---------- decoding & summary ---------- */

function shellResult(result: unknown) {
  return result &&
    typeof result === 'object' &&
    'output' in result &&
    typeof result.output === 'string' &&
    'exitCode' in result
    ? result
    : null;
}

function decodeResult(output: string, shown: number) {
  const data = parseOutput(output);
  const payload =
    data && typeof data === 'object' && !Array.isArray(data) ? data : null;

  let result: unknown = data;
  if (payload && 'meta' in payload) result = undefined;
  if (payload && 'result' in payload) result = payload.result;
  const logs =
    payload && 'logs' in payload && Array.isArray(payload.logs)
      ? payload.logs.join('\n')
      : '';

  const timeout =
    payload !== null && 'timedOut' in payload && payload.timedOut === true;

  const shell = shellResult(result);
  const value = shell ? String(shell.output) : result;
  const text = shell ? String(shell.output) : print(result);

  const meta = payload && 'meta' in payload ? payload.meta : null;
  const calls =
    meta &&
    typeof meta === 'object' &&
    'calls' in meta &&
    typeof meta.calls === 'number'
      ? meta.calls
      : 0;

  return {
    data,
    logs,
    timeout,
    value,
    text,
    exitCode: shell?.exitCode,
    omitted: shown ? calls - shown : 0,
  };
}

function footerStatus(
  item: ScriptItem,
  timeout: boolean,
  exitCode: unknown,
  steps: ScriptStep[],
): string {
  if (timeout) return 'Timed out';
  if (item.stopped) return 'Stopped';
  if (item.status === 'error') return 'Script failed';
  if (item.status === 'running') return 'Running';

  if (
    item.input &&
    typeof item.input === 'object' &&
    'background' in item.input &&
    item.input.background
  ) {
    return 'Started in background';
  }

  const t = timing(item);
  const base = t ? `Ran in ${t}` : 'Finished';

  return exitCode != null && !steps.length
    ? `${base} · Exit ${String(exitCode)}`
    : base;
}

function failureSummary(
  steps: ScriptStep[],
  failed: ScriptStep[],
  timedOut: boolean,
): string {
  if (timedOut) return 'Timed out';
  if (steps.length === 1 && steps[0]) return stepMeta(steps[0]);
  const count = plural(failed.length, 'step');
  if (failed.every(s => s.status === 'denied')) return `${count} denied`;
  if (failed.every(s => s.status === 'unanswered'))
    return `${count} not answered`;

  return `${count} failed`;
}

function SourceDrawer({
  source,
  code,
  rawView,
}: {
  source: 'script' | 'raw';
  code: string;
  rawView: {isJson: boolean; text: string};
}): ReactElement {
  if (source === 'script') {
    return (
      <div className="border-t border-hairline bg-code-bg">
        <CodeBlock
          className="max-h-none rounded-none border-0 bg-transparent px-3 py-2.5"
          language="javascript"
          code={code}
          wrap
        />
      </div>
    );
  }

  return (
    <div className="border-t border-hairline bg-code-bg">
      {rawView.isJson ? (
        <CodeBlock
          className="max-h-none rounded-none border-0 bg-transparent px-3 py-2.5"
          language="json"
          code={rawView.text}
          wrap
        />
      ) : (
        <CodePre className="max-h-none rounded-none border-0 bg-transparent px-3 py-2.5 text-[11.5px]">
          {rawView.text}
        </CodePre>
      )}
    </div>
  );
}

export function ScriptSummary({item}: {item: ScriptItem}): ReactElement | null {
  const steps = item.scriptSteps;
  if (!steps?.length) return null;
  const failed = steps.filter(
    s => (s.status === 'error' && !isNonZeroExit(s)) || isRefused(s),
  );

  const softExit =
    item.status === 'ok'
      ? steps.find(s => s.exitCode !== undefined && s.exitCode !== 0)
      : undefined;

  const timedOut = Boolean(item.summary?.includes('(timed out after '));

  if (timedOut || failed.length) {
    return (
      <span className="shrink-0 text-[11.5px] text-danger">
        {failureSummary(steps, failed, timedOut)}
      </span>
    );
  }

  const text = stepsSummary(steps);

  return (
    <span className="inline-flex shrink-0 items-center gap-1.5">
      {softExit && (
        <span className="shrink-0 rounded-(--radius-sm) bg-warning-soft px-1.5 py-px text-[11px] font-medium text-warning-ink">
          Exit {softExit.exitCode}
        </span>
      )}
      <span className="shrink-0 text-[11.5px] text-muted-soft tabular-nums">
        {text}
      </span>
    </span>
  );
}

export function ScriptResult({
  item,
  label,
}: {
  item: ScriptItem;
  label: (tool: string) => string;
}): ReactElement {
  const [source, setSource] = useState<'' | 'script' | 'raw'>('');
  const code =
    item.input &&
    typeof item.input === 'object' &&
    'code' in item.input &&
    typeof item.input.code === 'string'
      ? item.input.code
      : '';

  const steps = item.scriptSteps ?? [];
  const {data, logs, timeout, value, text, exitCode, omitted} = decodeResult(
    item.output,
    steps.length,
  );

  const scriptOk = !timeout && item.status === 'ok';
  const failed =
    timeout ||
    item.status === 'error' ||
    steps.some(
      s => (s.status === 'error' && !isNonZeroExit(s)) || isRefused(s),
    );

  const repeated = steps.some(s => s.output === text);
  const hasReturn =
    value !== undefined && value !== null && value !== '' && !repeated;

  const rawView = formatRawView(data);
  const status = footerStatus(item, timeout, exitCode, steps);

  return (
    <div className="mt-1.5 mb-2 ml-1.5 overflow-hidden rounded-(--radius-card) border border-hairline bg-surface text-[12px] text-ink">
      <div>
        {steps.length > 0 && (
          <ScriptStepsList
            steps={steps}
            fileEdits={item.fileEdits}
            label={label}
            scriptOk={scriptOk}
          />
        )}
        {omitted > 0 && (
          <p className="border-t border-hairline px-3 py-1.5 text-[11.5px] text-muted-soft">
            {plural(omitted, 'additional call')} not shown
          </p>
        )}
        {logs && (
          <div className="border-t border-hairline bg-code-bg">
            <CodePre className="max-h-[288px] rounded-none border-0 bg-transparent px-3 py-2.5 text-[11.5px]">
              {logs}
            </CodePre>
          </div>
        )}
        {hasReturn && (
          <ReturnSection
            value={value}
            steps={steps}
            defaultOpen={steps.length === 0}
          />
        )}
      </div>

      {source && <SourceDrawer source={source} code={code} rawView={rawView} />}

      <div className="flex items-center gap-3 border-t border-hairline px-3 py-1.5 text-[11px] text-muted-soft">
        <span className={cn('flex-1 tabular-nums', failed && 'text-danger')}>
          {status}
        </span>
        {code && (
          <button
            type="button"
            aria-pressed={source === 'script'}
            onClick={() => setSource(s => (s === 'script' ? '' : 'script'))}
            className={cn(
              'cursor-pointer transition-colors hover:text-ink',
              source === 'script' && 'text-ink',
            )}
          >
            Script
          </button>
        )}
        {item.output && (
          <button
            type="button"
            aria-pressed={source === 'raw'}
            onClick={() => setSource(s => (s === 'raw' ? '' : 'raw'))}
            className={cn(
              'cursor-pointer transition-colors hover:text-ink',
              source === 'raw' && 'text-ink',
            )}
          >
            Raw output
          </button>
        )}
      </div>
    </div>
  );
}
