/** The row offered as "Resume thread". A merged PR's row has no thread, so it never is, even with nothing to resume. */
export function findResumeUpdate<T extends {thread?: {id: string}}>(
  updates: T[],
  resume: {id: string} | undefined,
): T | undefined {
  return resume && updates.find(item => item.thread?.id === resume.id);
}

// Only group questions with matching wording. Recipients must still be selected individually.
// Each group goes by that wording, which stays the same as its questions are answered one by one.
export function groupQuestions<T extends {question: {prompt: string}}>(
  asks: T[],
): [string, T[]][] {
  const groups = new Map<string, T[]>();

  for (const ask of asks) {
    const key = ask.question.prompt.trim().replace(/\s+/g, ' ').toLowerCase();
    const batch = groups.get(key) ?? [];
    batch.push(ask);
    groups.set(key, batch);
  }

  return [...groups];
}
