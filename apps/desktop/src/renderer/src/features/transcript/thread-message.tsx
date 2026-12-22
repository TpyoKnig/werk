import {MessageSquareIcon} from 'lucide-react';
import {type ReactElement, useContext} from 'react';

import {Markdown} from '@/components/markdown';
import {ThreadsContext} from '@/features/threads/threads-context';

import {revealIn, useRevealTarget} from './reveal';

/**
 * A message another of the user's threads sent here, once the user approved it: a line saying which thread, as a
 * bot's brief reads ("From …"), then the message in full, rendered, so the link a child's report ends with opens the
 * child. A click on the thread's name opens it at the card where it sent this, and a click on that card's row comes
 * back here.
 */
export function ThreadMessage({
  threadId,
  title,
  text,
}: {
  /** The thread that sent it. */
  threadId: string;
  title: string;
  text: string;
}): ReactElement {
  const threads = useContext(ThreadsContext);
  const sender = threads.find(t => t.id === threadId);
  const target = useRevealTarget(text);

  return (
    <div ref={target} className="my-1 flex flex-col gap-1.5 rounded-[8px]">
      <div className="flex items-center gap-2 type-small text-muted-soft">
        <MessageSquareIcon size={13} className="shrink-0" />
        <span className="flex min-w-0 items-baseline gap-1">
          <span className="shrink-0">From</span>
          {sender ? (
            <button
              type="button"
              title="Open the thread at this message"
              onClick={e => revealIn(threadId, text, e.currentTarget)}
              className="min-w-0 cursor-pointer truncate text-muted-ink underline-offset-2 hover:text-ink hover:underline"
            >
              {sender.title}
            </button>
          ) : (
            // Archived or deleted since: named, but there's nothing to open.
            <span className="min-w-0 truncate">{title}</span>
          )}
        </span>
        <span className="h-px flex-1 border-t border-hairline" />
      </div>
      <div className="type-small wrap-break-word text-muted-ink">
        <Markdown text={text} />
      </div>
    </div>
  );
}
