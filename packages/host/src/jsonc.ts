/**
 * JSON with comments and trailing commas (JSONC), used for reading external config and terminal profile files.
 * What's left out is blanked rather than cut, so an error's line and column are the file's own.
 * In a file of its own with no imports: the desktop's main process reads terminal profiles with it, and must not load
 * the agent runtime that the rest of the import code brings along.
 */
export function parseJsonc(text: string): unknown {
  let out = '';
  let i = 0;

  while (i < text.length) {
    const c = text[i]!;
    const from = i;

    if (c === '"') {
      const start = i++;
      while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
      out += text.slice(start, ++i);
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += ' '.repeat(i - from);
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 2;
      out += text.slice(from, i).replace(/[^\n]/g, ' ');
    } else if (c === '}' || c === ']') {
      // Looked for here, back over the blanks, so a comment between the comma and the bracket doesn't hide it.
      const kept = out.trimEnd();
      if (kept.endsWith(','))
        out = `${kept.slice(0, -1)} ${out.slice(kept.length)}`;
      out += c;
      i++;
    } else {
      out += c;
      i++;
    }
  }

  return JSON.parse(out);
}
