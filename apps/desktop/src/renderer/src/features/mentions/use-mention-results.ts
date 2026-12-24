import {useEffect, useMemo, useState} from 'react';

import {host} from '@/lib/host';

import {useMentionDirectory} from './mention-directory';
import {mentionSections, type MentionScope} from './mention-search';

const NO_PATHS: string[] = [];

/**
 * The picker's sections for the `@query` being typed, or none while nothing is. In a project's chat the project's files
 * are searched on the host, a moment after typing pauses, as quick open does.
 */
export function useMentionResults(
  scope: MentionScope | undefined,
  query: string | null,
) {
  const dir = useMentionDirectory();
  const term = query?.trim() ?? '';
  const wantsFiles = scope?.chat === 'project' && term !== '';
  const mentionOpen = scope?.chat === 'project' && query !== null;
  const [found, setFound] = useState<{term: string; paths: string[]}>();

  // Warm the filename index as soon as the user types `@` in a project chat.
  useEffect(() => {
    if (!mentionOpen) return;
    void host.warmFileSearch('').catch(() => {});
  }, [mentionOpen]);

  useEffect(() => {
    if (!wantsFiles) return;
    let live = true;
    const timer = setTimeout(() => {
      host.searchFiles('', term).then(
        paths => live && setFound({term, paths}),
        () => live && setFound({term, paths: []}),
      );
    }, 35);

    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [wantsFiles, term]);

  // Until this query's files come, the last query's stay, so the list doesn't flicker empty while typing.
  const paths = wantsFiles ? (found?.paths ?? NO_PATHS) : NO_PATHS;
  const sections = useMemo(
    () =>
      scope && query !== null ? mentionSections(dir, scope, query, paths) : [],
    [dir, scope, query, paths],
  );

  return {sections, searching: wantsFiles && found?.term !== term};
}
