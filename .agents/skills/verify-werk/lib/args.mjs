// Argument parsing: positionals plus --flags. A flag takes the next token as its value unless it's a known boolean.

const BOOLEAN = new Set([
  'fresh',
  'show',
  'keep-data',
  'interactive',
  'double',
  'right',
  'gone',
  'append',
  'help',
  'json',
  'all',
  'cancel',
  'check',
]);

export function parseArgs(argv) {
  const positionals = [];
  const flags = {};

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];

    if (a === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }

    if (a.startsWith('--')) {
      const eq = a.indexOf('=');

      if (eq > 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
        continue;
      }

      const name = a.slice(2);

      if (BOOLEAN.has(name) || i + 1 >= argv.length) flags[name] = true;
      else flags[name] = argv[++i];
      continue;
    }

    positionals.push(a);
  }

  const [command, ...rest] = positionals;

  return {command, positionals: rest, flags};
}

/** A number flag, or `fallback` when absent; throws on garbage so typos don't silently become defaults. */
export function numberFlag(flags, name, fallback) {
  if (flags[name] === undefined) return fallback;
  const n = Number(flags[name]);
  if (!Number.isFinite(n)) throw new Error(`--${name} must be a number`);

  return n;
}

/**
 * The label `--shot` gives its screenshot, or undefined without the flag. Throws when it has none: the flag came
 * last, or the flag after it was taken for the label (`--shot --cancel` would drop for real).
 */
export function shotLabel(flags) {
  const {shot} = flags;
  if (shot === undefined) return undefined;

  if (typeof shot !== 'string' || !shot || shot.startsWith('--'))
    throw new Error('--shot takes a label for the screenshot');

  return shot;
}

/** A point given as "x,y", in CSS pixels; null when the value isn't one. */
export function parsePoint(value) {
  const m = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec(
    String(value),
  );

  return m ? {x: Number(m[1]), y: Number(m[2])} : null;
}

const INSET = {
  left: [0.1, 0.5],
  right: [0.9, 0.5],
  top: [0.5, 0.1],
  bottom: [0.5, 0.9],
};

/** Where in a box something is dropped: its middle, or with an edge, a tenth of the way in from it. */
export function pointIn(box, edge) {
  if (edge !== undefined && !Object.hasOwn(INSET, edge))
    throw new Error('--edge takes left, right, top or bottom');
  const [fx, fy] = edge ? INSET[edge] : [0.5, 0.5];

  return {x: box.x + box.width * fx, y: box.y + box.height * fy};
}

/** Matches a name against an exact string or a /regex/flags pattern. */
export function nameMatcher(pattern) {
  const re = /^\/(.*)\/([a-z]*)$/s.exec(pattern);

  if (re) {
    const regex = new RegExp(re[1], re[2]);

    return name => regex.test(name);
  }

  return name => name === pattern;
}
