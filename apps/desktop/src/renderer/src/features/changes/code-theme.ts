import {
  reducedMotion,
  subscribeAccessibility,
  screenReaderEnabled,
} from '@/lib/accessibility';
// Monaco's look, built from the same theme tokens as the transcript's code blocks (syntax.css) and the terminal,
// so a file reads the same wherever it's shown.
import {codeFont, cssColor} from '@/lib/code-style';
import {getColorMode, subscribeTheme} from '@/lib/theme';

import {monaco} from './monaco';

const CODE_THEME = 'n8n-werk-code';
let defined = false;
/** The theme last given to Monaco, to tell whether it changed. */
let lastTheme = '';

/**
 * Gives Monaco the code theme from the current tokens. Redefining it retokenizes and repaints every editor (on the
 * Changes page, half a second with many diffs open), and the app re-applies its theme on every window focus, so an
 * unchanged theme is skipped. Returns whether it changed.
 */
function defineCodeTheme(): boolean {
  const c = (name: string) => cssColor(name);
  // Token rules take the hex without its "#".
  const fg = (name: string) => c(name).slice(1, 7);
  const clear = '#00000000';
  const theme: monaco.editor.IStandaloneThemeData = {
    base: getColorMode() === 'dark' ? 'vs-dark' : 'vs',
    inherit: true,
    // Mirrors the Prism mapping in syntax.css.
    rules: [
      {token: '', foreground: fg('--color-body-strong')},
      {
        token: 'comment',
        foreground: fg('--syntax-comment'),
        fontStyle: 'italic',
      },
      {token: 'keyword', foreground: fg('--syntax-keyword')},
      {token: 'string', foreground: fg('--syntax-string')},
      {token: 'regexp', foreground: fg('--syntax-string')},
      {token: 'attribute.value', foreground: fg('--syntax-string')},
      {token: 'number', foreground: fg('--syntax-number')},
      {token: 'constant', foreground: fg('--syntax-number')},
      {token: 'type', foreground: fg('--syntax-function')},
      {token: 'type.identifier', foreground: fg('--syntax-function')},
      {token: 'tag', foreground: fg('--syntax-property')},
      {token: 'attribute.name', foreground: fg('--syntax-property')},
      {token: 'variable', foreground: fg('--syntax-property')},
      {token: 'delimiter', foreground: fg('--syntax-punctuation')},
      {token: 'operator', foreground: fg('--syntax-punctuation')},
      {token: 'identifier', foreground: fg('--color-body-strong')},
    ],
    colors: {
      'editor.background': c('--color-code-bg'),
      'editor.foreground': c('--color-body-strong'),
      'editorLineNumber.foreground': c('--color-code-gutter'),
      'editorLineNumber.activeForeground': c('--color-code-gutter'),
      'editorGutter.background': c('--color-code-bg'),
      'editor.lineHighlightBackground': clear,
      'editor.lineHighlightBorder': clear,
      'editor.selectionBackground': c('--color-selection'),
      'editor.inactiveSelectionBackground': c('--color-selection'),
      'editorIndentGuide.background1': clear,
      'editorIndentGuide.activeBackground1': clear,
      'editorCursor.foreground': c('--color-ink'),
      'diffEditor.insertedLineBackground': c('--color-diff-insert-line'),
      'diffEditor.removedLineBackground': c('--color-diff-delete-line'),
      // Monaco marks wholly new or removed lines as changed words too, so these are translucent enough to stack.
      'diffEditor.insertedTextBackground': c('--color-diff-insert-word'),
      'diffEditor.removedTextBackground': c('--color-diff-delete-word'),
      // The unified view paints its two number columns as one block, which put a red edge on added lines.
      'diffEditorGutter.insertedLineBackground': clear,
      'diffEditorGutter.removedLineBackground': clear,
      'diffEditor.border': c('--color-hairline'),
      'diffEditor.diagonalFill': clear,
      'diffEditor.unchangedRegionBackground': c('--color-code-hunk'),
      'diffEditor.unchangedRegionForeground': c('--color-muted'),
      'diffEditor.unchangedCodeBackground': clear,
    },
  };

  const key = JSON.stringify(theme);
  if (key === lastTheme) return false;
  lastTheme = key;
  monaco.editor.defineTheme(CODE_THEME, theme);

  return true;
}

/** The theme and type every Monaco editor in the app uses. */
export function codeEditorOptions(): Pick<
  monaco.editor.IStandaloneEditorConstructionOptions,
  | 'theme'
  | 'fontFamily'
  | 'fontSize'
  | 'lineHeight'
  | 'cursorBlinking'
  | 'accessibilitySupport'
> {
  if (!defined) {
    defineCodeTheme();
    defined = true;
    subscribeAccessibility(() => {
      if (defineCodeTheme()) monaco.editor.setTheme(CODE_THEME);

      for (const editor of monaco.editor.getEditors()) {
        editor.updateOptions({
          accessibilitySupport: screenReaderEnabled() ? 'on' : 'auto',
          cursorBlinking: reducedMotion() ? 'solid' : 'blink',
        });
      }
    });

    subscribeTheme(() => {
      if (defineCodeTheme()) monaco.editor.setTheme(CODE_THEME);
    });
  }

  const font = codeFont();

  return {
    theme: CODE_THEME,
    accessibilitySupport: screenReaderEnabled() ? 'on' : 'auto',
    cursorBlinking: reducedMotion() ? 'solid' : 'blink',
    fontFamily: font.family,
    fontSize: font.size,
    lineHeight: font.lineHeight,
  };
}
