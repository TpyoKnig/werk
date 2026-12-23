import {
  describeAnswer,
  type Question,
  type QuestionAnswer,
} from '@n8n-werk/protocol';
import {
  GitBranchIcon,
  MessageCircleQuestionIcon,
  SearchIcon,
} from 'lucide-react';
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from 'react';

import {
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  SpinnerIcon,
  XIcon,
} from '@/components/icons';
import {Markdown} from '@/components/markdown';
import {Kbd} from '@/components/proposal-card';
import {Button} from '@/components/ui/button';
import {focusArrived} from '@/lib/focus';
import {isShortcut, shortcutHint} from '@/lib/shortcuts';
import {cn} from '@/lib/utils';

import type {ApprovalItem} from './group-items';
import {type Draft, type Row, rowsOf} from './question-rows';
import type {Answer} from './transcript-reducer';

const initialDraft = (q: Question, plan: boolean): Draft => ({
  choices: plan ? (q.options?.map(o => o.label) ?? []) : [],
  text: q.type === 'text' ? (q.default ?? '') : '',
});

function toAnswer(q: Question, d: Draft): QuestionAnswer | null {
  if (q.type === 'confirm') return d.yes === undefined ? null : {yes: d.yes};
  if (q.type === 'text') return d.text.trim() ? {text: d.text} : null;
  const text = d.text.trim();
  if (d.choices.length === 0 && !text) return null;

  return {
    ...(d.choices.length ? {choices: d.choices} : {}),
    ...(text ? {text} : {}),
  };
}

/** The row the keyboard is on, or the pointer is over. */
const CURSOR = 'bg-[color-mix(in_srgb,var(--color-ink)_5%,transparent)]';

/** Questions the agent asked: a form while waiting, then the answers given, left in place. */
export function QuestionCard({
  item,
  onAnswer,
}: {
  item: ApprovalItem;
  onAnswer: Answer;
}) {
  const {action} = item;
  if (action.kind !== 'question') return null;

  // Skipped or dismissed, the questions settle into the same card as answers, each row reading "Skipped".
  if (item.status === 'rejected')
    return <Answered questions={action.questions} status="not answered" />;

  if (item.status === 'approved') {
    if (action.skipped || !action.answers)
      return <Answered questions={action.questions} status="skipped" />;

    return <Answered questions={action.questions} answers={action.answers} />;
  }

  return (
    <Pending item={item} questions={action.questions} onAnswer={onAnswer} />
  );
}

/** How long a picked answer stays in view before the next question opens. */
const ADVANCE_MS = 500;

/** The description below the current row's label, else a quiet tag at its end. */
function rowMeta(row: Row, current: boolean): string {
  if (current && row.description) return row.description;
  if (row.recommended) return 'Recommended';

  return row.kind === 'added' ? 'Your own' : '';
}

/**
 * The questions one at a time, as a small command menu: the question, a field to filter the options or type your own,
 * and tight rows with a round mark for one answer or a checkbox for any. Picking one answer moves on (and sends, after
 * the last); a pick-any question toggles with ↵ and moves on with ⌘↵ or the button. Questions left blank go back as
 * unanswered.
 */
function Pending({
  item,
  questions,
  onAnswer,
}: {
  item: ApprovalItem;
  questions: Question[];
  onAnswer: Answer;
}) {
  const [first] = questions;
  const plan =
    questions.length === 1 &&
    first?.type === 'choice' &&
    !!first.multiple &&
    !!first.threadPlan;

  const [drafts, setDrafts] = useState<Draft[]>(() =>
    questions.map(q => initialDraft(q, plan)),
  );

  const [step, setStep] = useState(0);
  const [cursor, setCursor] = useState(0);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const answers = questions.map((q, i) => toAnswer(q, drafts[i]!));
  const answered = answers.filter(a => a !== null).length;
  const multi = questions.length > 1;
  const last = step === questions.length - 1;
  const q = questions[step]!;
  const d = drafts[step]!;
  const many = q.type === 'choice' && !!q.multiple;

  // Focus the open question's field so typing filters and the arrows move at once, as in a command menu.
  const card = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = card.current;
    const field = el?.querySelector<HTMLElement>('input, textarea');
    focusArrived(field ?? el, el);
  }, [step]);

  const go = (i: number) => {
    clearTimeout(timer.current);
    setQuery('');
    setCursor(0);
    setStep(Math.max(0, Math.min(questions.length - 1, i)));
  };

  const update = (i: number, change: Partial<Draft>) =>
    setDrafts(ds => ds.map((x, j) => (j === i ? {...x, ...change} : x)));

  const respond = async (skipped: boolean, given = answers) => {
    if (busy || (!skipped && !given.some(Boolean))) return;
    clearTimeout(timer.current);
    setBusy(true);
    const revised = {
      kind: 'question' as const,
      questions,
      ...(skipped ? {skipped: true} : {answers: given}),
    };

    await onAnswer(item.id, true, undefined, revised).catch(() =>
      setBusy(false),
    );
  };

  const next = () => (last ? void respond(false) : go(step + 1));

  /** Leave the open question blank and move on; after the last, send what was answered, or skip if nothing was. */
  const skipOne = () => {
    const blank = {choices: [], text: '', yes: undefined};
    update(step, blank);
    if (!last) return go(step + 1);

    const answersLeft = answers.map((a, i) => (i === step ? null : a));
    void respond(!answersLeft.some(Boolean), answersLeft);
  };

  /** A single answer was picked: show it for a beat, then move on, sending after the last question. */
  const picked = (change: Partial<Draft>) => {
    update(step, change);
    clearTimeout(timer.current);
    const from = step;
    // The draft above lands on the next render, so the send works from its own copy.
    const given = questions.map((x, i) =>
      toAnswer(x, i === from ? {...drafts[i]!, ...change} : drafts[i]!),
    );

    timer.current = setTimeout(
      () =>
        from === questions.length - 1
          ? void respond(false, given)
          : go(from + 1),
      ADVANCE_MS,
    );
  };

  const choose = (row: Row) => {
    if (row.kind === 'yes' || row.kind === 'no')
      return picked({yes: row.kind === 'yes'});
    if (row.kind === 'added' && many) return update(step, {text: ''});
    setQuery('');
    if (row.kind === 'added') return picked({text: row.value, choices: []});
    if (row.kind === 'own')
      return many
        ? update(step, {text: row.value})
        : picked({text: row.value, choices: []});
    if (!many) return picked({choices: [row.value], text: ''});
    update(step, {
      choices: row.selected
        ? d.choices.filter(c => c !== row.value)
        : [...d.choices, row.value],
    });
  };

  const rows = rowsOf(q, d, query);

  const at = Math.min(cursor, Math.max(0, rows.length - 1));
  const count = d.choices.length + (d.text.trim() ? 1 : 0);
  const submitLabel = multi ? 'Send' : 'Answer';
  let nextLabel = last ? submitLabel : 'Next';
  if (plan) nextLabel = `Start ${count} thread${count === 1 ? '' : 's'}`;

  const moveCursor = (nextAt: number, fieldset: HTMLElement | null) => {
    setCursor(nextAt);
    fieldset?.querySelectorAll<HTMLButtonElement>('button')[nextAt]?.focus();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (busy || e.nativeEvent.isComposing) return;
    const target = e.target instanceof HTMLElement ? e.target : null;
    // A focused button handles its own Space and unmodified Enter keys.
    if (
      target?.closest('button') &&
      (e.key === ' ' || (e.key === 'Enter' && !e.metaKey && !e.ctrlKey))
    )
      return;
    const fieldset = target?.closest('fieldset') ?? null;
    if (isShortcut('submit-field', e)) next();
    else if (e.key === 'ArrowDown' && rows.length)
      moveCursor(Math.min(rows.length - 1, at + 1), fieldset);
    else if (e.key === 'ArrowUp' && rows.length)
      moveCursor(Math.max(0, at - 1), fieldset);
    else if (e.key === 'Enter' && !e.shiftKey) {
      // In a long text answer, Enter is a new line.
      if (q.type === 'text' && q.multiline) return;
      if (q.type === 'text') next();
      else if (rows[at]) choose(rows[at]);
    } else return;
    e.preventDefault();
  };

  return (
    // role="presentation": it only routes the menu's keys from the field inside, and isn't a control itself.
    // Shrinks to fit when its container caps the height: the question and the footer stay put, the rows scroll.
    <div
      ref={card}
      data-question-card=""
      role="presentation"
      tabIndex={-1}
      onKeyDown={onKeyDown}
      className="flex min-h-0 flex-col overflow-hidden rounded-(--radius-card) border border-hairline bg-surface shadow-(--shadow-md) outline-none transition-[border-color] duration-(--duration-fast) ease-(--ease-out) has-[[data-question-input]:focus]:border-hairline-strong/30"
    >
      <div className="flex shrink-0 items-baseline gap-2 px-4 pt-3.5 pb-1.5">
        {step > 0 && (
          <button
            type="button"
            onClick={() => go(step - 1)}
            disabled={busy}
            className="-ml-1 self-center text-muted-soft transition-colors duration-(--duration-fast) hover:text-ink"
            aria-label="Previous question"
          >
            <ChevronLeftIcon size={13} />
          </button>
        )}
        <h2 className="min-w-0 flex-1 type-body text-pretty whitespace-pre-wrap text-ink">
          {q.prompt}
          {many && !plan && (
            <span className="ml-2 type-small text-muted-soft">Pick any</span>
          )}
        </h2>
        {multi && (
          <span className="shrink-0 type-small text-muted-soft tabular-nums">
            {step + 1} / {questions.length}
          </span>
        )}
      </div>

      {q.details && (
        // What to read or do before answering, quieter than the question. Long steps scroll rather than push the
        // answers out of view, and where the card's height is capped (the browser's panel) they give way first.
        // Keys on a link or copy button in here are theirs: Enter opens the link instead of picking an answer.
        <div
          role="presentation"
          onKeyDown={e => e.stopPropagation()}
          className="max-h-64 min-h-8 shrink-[100] overflow-y-auto px-4 pt-1 pb-2 type-small text-muted-ink [&_:is(h1,h2,h3,h4)]:mt-3 [&_:is(h1,h2,h3,h4)]:mb-1 [&_:is(h1,h2,h3,h4)]:type-small [&_:is(h1,h2,h3,h4)]:font-semibold [&_li]:my-0.5 [&_ol]:mb-2 [&_p]:mb-2 [&_ul]:mb-2"
        >
          {q.threadPlan ? (
            <div className="whitespace-pre-wrap wrap-anywhere">{q.details}</div>
          ) : (
            <Markdown text={keepLineBreaks(q.details)} />
          )}
        </div>
      )}

      <span className="sr-only" role="status">
        {rows[at] && `${rows[at].value}, ${at + 1} of ${rows.length}`}
      </span>
      {!plan && (
        <QuestionInput
          question={q}
          value={q.type === 'text' ? d.text : query}
          disabled={busy}
          onChange={value => {
            if (q.type === 'text') update(step, {text: value});
            else {
              setQuery(value);
              setCursor(0);
            }
          }}
        />
      )}

      {rows.length > 0 && (
        <fieldset
          disabled={busy}
          className="flex min-h-0 min-w-0 flex-col overflow-y-auto p-2"
        >
          <legend className="sr-only">{q.prompt}</legend>
          {rows.map((row, n) => (
            <MenuRow
              key={`${row.kind}:${row.value}`}
              row={row}
              round={!many}
              threadPlan={plan}
              current={n === at}
              onHover={() => setCursor(n)}
              onPick={() => choose(row)}
            />
          ))}
        </fieldset>
      )}

      <div className="flex h-10 shrink-0 items-center gap-3 border-t border-hairline-soft bg-surface-soft pr-2 pl-4 type-caption text-muted-soft">
        {!plan && <Hints question={q} nextLabel={nextLabel} />}
        <span className="ml-auto flex items-center gap-2.5">
          {many && !plan && (
            <span className="tabular-nums">
              {count ? `${count} picked` : 'None picked'}
            </span>
          )}
          <Button
            size="xs"
            variant="ghost"
            className="text-muted-ink"
            onClick={skipOne}
            disabled={busy}
          >
            {plan ? 'Cancel' : 'Skip'}
          </Button>
          {/* Picking one answer moves on by itself, so only pick-any and typed answers need the button, and the
              last of several questions, to send what was answered after going back. */}
          {(many || q.type === 'text' || (last && multi)) && (
            <Button
              size="xs"
              // Same light fill as a ticked checkbox, so finishing reads as part of picking.
              className="bg-ink text-canvas hover:bg-ink/85"
              onClick={next}
              disabled={busy || (last && answered === 0)}
            >
              {busy && <SpinnerIcon size={12} />}
              {nextLabel}
              {!last && <ChevronRightIcon size={12} />}
            </Button>
          )}
        </span>
      </div>
    </div>
  );
}

/**
 * Details read like a short message, so a line the agent ends ("Login: …" then "Tunnel: …") stays its own line
 * instead of markdown running the two together. Fenced code is left as it is.
 */
function keepLineBreaks(text: string): string {
  return text
    .split(/(^```[\s\S]*?^```)/m)
    .map((part, i) =>
      i % 2 ? part : part.replace(/([^\n])\n(?=[^\n])/g, '$1  \n'),
    )
    .join('');
}

/** The line under the question: a filter that also takes your own answer, or the answer field of a text question. */
function QuestionInput({
  question: q,
  value,
  disabled,
  onChange,
}: {
  question: Question;
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  if (q.type === 'confirm') return null;
  const bare =
    'bg-transparent type-small text-ink outline-none placeholder:text-muted-soft';

  if (q.type === 'choice')
    return (
      <div className="flex h-9 shrink-0 items-center gap-2.5 border-b border-hairline-soft px-4 text-muted-soft">
        <SearchIcon className="size-3.5 shrink-0" aria-hidden />
        <input
          data-question-input=""
          value={value}
          disabled={disabled}
          aria-label="Filter the answers, or type your own"
          placeholder="Filter, or type your own…"
          onChange={e => onChange(e.target.value)}
          className={cn(bare, 'h-full min-w-0 flex-1')}
        />
      </div>
    );

  const props = {
    'data-question-input': '',
    value,
    disabled,
    'aria-label': q.prompt,
    placeholder: q.placeholder ?? 'Type your answer…',
  };

  return q.multiline ? (
    <textarea
      {...props}
      onChange={e => onChange(e.target.value)}
      className={cn(bare, 'min-h-20 shrink-0 resize-none px-4 pt-1 pb-3')}
    />
  ) : (
    <input
      {...props}
      onChange={e => onChange(e.target.value)}
      className={cn(bare, 'h-10 shrink-0 px-4 pb-1')}
    />
  );
}

/** One tight row, with the current option's full description wrapped below its label. */
function MenuRow({
  row,
  round,
  threadPlan,
  current,
  onHover,
  onPick,
}: {
  row: Row;
  round: boolean;
  threadPlan?: boolean;
  current: boolean;
  onHover: () => void;
  onPick: () => void;
}) {
  const own = row.kind === 'own';

  return (
    <button
      type="button"
      role={threadPlan ? 'checkbox' : undefined}
      aria-checked={threadPlan ? row.selected : undefined}
      aria-pressed={own || threadPlan ? undefined : row.selected}
      title={row.description}
      onFocus={onHover}
      onMouseMove={onHover}
      onClick={onPick}
      className={cn(
        'flex min-h-8 min-w-0 shrink-0 items-start gap-2.5 rounded-(--radius-control) px-2 py-1.5 text-left type-small outline-none',
        current && CURSOR,
      )}
    >
      <span className="flex h-lh shrink-0 items-center">
        <Mark selected={row.selected} round={round} dashed={own} />
      </span>
      {threadPlan ? (
        <ThreadBrief row={row} />
      ) : (
        <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2.5">
          <span
            className={cn(
              'min-w-0 flex-1 whitespace-pre-wrap wrap-anywhere',
              own ? 'text-muted-ink' : 'text-ink',
            )}
          >
            {row.label}
          </span>
          <span
            className={cn(
              'text-muted-soft',
              current && row.description
                ? 'mt-0.5 w-full whitespace-pre-wrap wrap-anywhere'
                : 'ml-auto shrink-0',
            )}
          >
            {rowMeta(row, current)}
          </span>
        </span>
      )}
    </button>
  );
}

function ThreadBrief({row}: {row: Row}) {
  // The numbered label stays intact in the answer. The place line ("In a new worktree on <branch>" or
  // "In <default branch> (no worktree)") ends at the first colon: Git branch names cannot contain one.
  const description = row.description ?? '';
  const separator = description.indexOf(': ');
  const place = separator < 0 ? '' : description.slice(0, separator);
  const prompt = separator < 0 ? description : description.slice(separator + 2);

  return (
    <span className="flex min-w-0 flex-1 flex-col gap-1 wrap-anywhere">
      <strong className="font-semibold text-ink">
        {row.label.replace(/^\d+\. /, '')}
      </strong>
      <span className="whitespace-pre-wrap text-muted-ink">{prompt}</span>
      <span className="flex items-center gap-1 font-mono type-caption text-muted-soft">
        <GitBranchIcon size={12} className="shrink-0" aria-hidden />
        {place}
      </span>
    </span>
  );
}

/** Cmd+Enter (Ctrl+Enter elsewhere), which answers the question or moves to the next. */
const SUBMIT_KEY = shortcutHint('submit-field', '↵') ?? '↵';

/** The keys that work on the open question, in the footer. */
function Hints({
  question: q,
  nextLabel,
}: {
  question: Question;
  nextLabel: string;
}) {
  if (q.type === 'text')
    return <Hint keys={q.multiline ? SUBMIT_KEY : '↵'} label={nextLabel} />;
  if (q.type === 'choice' && q.multiple)
    return (
      <>
        <Hint keys="↵" label="Toggle" />
        <Hint keys={SUBMIT_KEY} label={nextLabel} />
      </>
    );

  return (
    <>
      <Hint keys="↑↓" label="Move" />
      <Hint keys="↵" label="Pick" />
    </>
  );
}

/** A key and what it does, in the footer. */
function Hint({keys, label}: {keys: string; label: string}) {
  return (
    <span className="flex items-center gap-1">
      <Kbd>{keys}</Kbd> {label}
    </span>
  );
}

/** An option's mark on the left of its row: round for one answer, a checkbox for any, filled once picked. */
export function Mark({
  selected,
  round,
  dashed,
}: {
  selected: boolean;
  round: boolean;
  dashed?: boolean;
}) {
  return (
    <span
      aria-hidden
      className={cn(
        'flex size-3.5 shrink-0 items-center justify-center border transition-colors duration-(--duration-fast)',
        round ? 'rounded-full' : 'rounded-[4px]',
        selected ? 'border-ink bg-ink text-canvas' : 'border-muted-soft/60',
        dashed && 'border-dashed',
      )}
    >
      {selected && <CheckIcon size={9} />}
    </span>
  );
}

/**
 * Answered questions settle into the subagent card's frame, read-only: a header saying how many were answered, then
 * an inset panel with a row per question, the prompt on top and the answer under it. A row opens to show the whole
 * question, its details and the whole answer.
 */
function Answered({
  questions,
  answers,
  status,
}: {
  questions: Question[];
  /** None when the whole set was skipped or dismissed: every row reads "Skipped". */
  answers?: (QuestionAnswer | null)[];
  /** Said in the header after the label; by default how many were answered. */
  status?: string;
}) {
  const given = questions.map((q, i) =>
    answers ? describeAnswer(q, answers[i]) : null,
  );

  const count = given.filter(Boolean).length;
  const many = questions.length > 1;
  const progress =
    status ?? (many ? `${count} of ${questions.length} answered` : 'answered');

  return (
    <div className="overflow-hidden rounded-[16px] border border-hairline bg-surface-card">
      <div className="flex items-center gap-2 px-4 pt-2.5 pb-2 type-small font-medium text-ink">
        <MessageCircleQuestionIcon size={14} className="text-muted-ink" />
        {many ? 'Questions' : 'Question'}
        <span className="type-caption font-normal text-muted-ink">
          · {progress}
        </span>
      </div>
      <ul className="mx-2 mb-2 overflow-hidden rounded-[12px] border border-hairline-soft bg-surface">
        {questions.map((q, i) => (
          <AnsweredRow
            // The questions never change
            key={i}
            question={q}
            answer={given[i]?.trim() || null}
          />
        ))}
      </ul>
    </div>
  );
}

/**
 * One answered question, like a subagent's row: a check (or a quiet cross when skipped), the prompt on one line and
 * the answer on the next. It opens to show the whole question, its details and the whole answer.
 */
function AnsweredRow({
  question: q,
  answer,
}: {
  question: Question;
  answer: string | null;
}) {
  const [open, setOpen] = useState(false);

  return (
    <li className="[&+&]:border-t [&+&]:border-hairline-soft">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(o => !o)}
        className="group flex w-full cursor-pointer items-start gap-2.5 px-3 py-2.5 text-left outline-none transition-[background-color] duration-(--duration-fast) ease-(--ease-out) hover:bg-floor-hover focus-visible:bg-floor-hover"
      >
        <span
          aria-hidden
          className="mt-px inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-ink/10 text-ink"
        >
          {answer ? <CheckIcon size={12} /> : <XIcon size={11} />}
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-px">
          <span className="truncate type-small font-medium text-ink">
            {q.prompt}
          </span>
          <span
            className={cn(
              'truncate type-caption',
              answer ? 'text-muted-ink' : 'text-muted-soft',
            )}
          >
            {answer ? (
              <>
                <span className="sr-only">You answered: </span>
                {answer}
              </>
            ) : (
              'Skipped'
            )}
          </span>
        </span>
        <ChevronRightIcon
          size={14}
          className={cn(
            'mt-[3px] shrink-0 text-muted-ink transition-transform duration-(--duration-fast) group-hover:text-ink',
            open && 'rotate-90',
          )}
        />
      </button>

      {open && (
        // Clear of the row's hover fill above, so the first label doesn't sit against it.
        <div className="flex flex-col gap-3 pt-2 pr-3 pb-3 pl-[42px]">
          <AnsweredSection label="Question">
            <p className="type-small whitespace-pre-wrap wrap-break-word text-muted-ink">
              {q.prompt}
            </p>
          </AnsweredSection>
          {q.details && (
            <AnsweredSection label="Details">
              <div className="type-small text-muted-ink [&_:is(h1,h2,h3,h4)]:mt-3 [&_:is(h1,h2,h3,h4)]:mb-1 [&_:is(h1,h2,h3,h4)]:type-small [&_:is(h1,h2,h3,h4)]:font-semibold [&_li]:my-0.5 [&_ol]:mb-0 [&_p]:mb-2 [&_ul]:mb-0">
                {q.threadPlan ? (
                  <div className="whitespace-pre-wrap wrap-anywhere">
                    {q.details}
                  </div>
                ) : (
                  <Markdown text={keepLineBreaks(q.details)} />
                )}
              </div>
            </AnsweredSection>
          )}
          <AnsweredSection label="Your answer">
            <div className="rounded-[12px] border border-hairline-soft bg-surface-soft/50 px-3 py-2 type-small whitespace-pre-wrap wrap-break-word text-body-strong">
              {answer ?? <span className="text-muted-soft">Skipped</span>}
            </div>
          </AnsweredSection>
        </div>
      )}
    </li>
  );
}

function AnsweredSection({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1">
      <span className="type-caption font-medium text-muted-soft">{label}</span>
      {children}
    </div>
  );
}
