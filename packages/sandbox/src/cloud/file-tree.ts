import {posix} from 'node:path';

import type {CloudProvider} from './provider.ts';

/** A change made by hand to a workspace's files, as from a file tree. Paths are absolute paths on the machine. */
export type FileTreeEdit =
  | {op: 'create'; path: string; kind: 'file' | 'folder'}
  | {op: 'rename'; from: string; to: string}
  | {op: 'duplicate'; path: string}
  | {op: 'delete'; path: string};

/**
 * How an edit went. It isn't made when its `source` isn't there or isn't in the workspace's folders, when its
 * `destination` isn't in them, or when the name it would take `exists`. `copy` is the name a duplicate was given, and
 * empty for any other edit.
 */
export type FileTreeResult =
  | {done: true; copy: string}
  | {done: false; why: 'source' | 'destination' | 'exists'};

/**
 * A copy or a delete of a big folder takes a while; past this the machine is taken to be stuck. It covers the wait for
 * the lock too (see `LOCK_TRIES`), which is far shorter.
 */
const TIMEOUT_MS = 120_000;

/**
 * How many times the program tries for the lock, a tenth of a second apart, before it gives up: about 20 seconds. Long
 * enough for a few changes made at once to take their turns, and no longer, because a program still waiting when its
 * caller is gone makes its change unseen once it gets the lock.
 */
const LOCK_TRIES = 200;

/** What the program exits with when it won't make an edit. */
const REFUSED: Record<number, 'source' | 'destination' | 'exists'> = {
  10: 'source',
  11: 'destination',
  12: 'exists',
};

/** Something else had the lock for as long as the program waits for it. */
const BUSY = 13;

/**
 * The program can't be run here: it wasn't told what to do (the machine didn't pass its environment on), or the
 * machine has nothing to hold a lock with.
 */
const CANT = 14;

/**
 * The program that makes an edit on the machine. It is the same text for every edit: what to change arrives in the
 * environment (`TREE_*`), so a name is never part of what the shell reads as code, whatever is in it. Whether a path is
 * in the workspace is decided here too, by the command that makes the change: it goes into the folder that holds the
 * entry, asks where that really is once links are followed, and only then changes the entry by its own name from
 * there (a move's destination is named by where its folder really is). So a link to somewhere else on the machine,
 * another workspace's folder included, lets nothing be changed there. Plain `sh`, in a subshell so that stopping early
 * neither ends the shell a provider wraps it in nor leaves that shell in another folder.
 *
 * One change is made at a time on a machine: the program first locks the machine's working folder (`TREE_HOME`), and
 * the lock goes when the program and what it started have ended, however that comes about. So nothing another change
 * from a file tree does, from a second device or through another host, can come between a check here and what is
 * done on the strength of it. A machine with neither `flock` (Linux) nor `lockf` (BSD, a Mac) gets no change made, nor
 * does one whose working folder can't be locked. The wait for the lock has an end (`LOCK_TRIES`): a command on the
 * machine can hold it for as long as it likes. Within that wait a program whose caller is gone (a dropped call, a host
 * that ended) is still waiting, and makes its change if the lock comes free: nothing on the machine can tell it.
 *
 * What the lock doesn't hold back is a process on the machine, an agent's command say, changing the same files. It
 * runs as the same user with the whole machine to itself, so it gains nothing here that it couldn't do outright; what
 * is left is an accident, and the program keeps that small. Whatever a change makes (a file, a folder, a copy, the new
 * name of a rename) takes its name in the step that makes it and fails if something has it by then, and a move goes
 * onto the name taken, never through a link given that name since. Still open to such a process: the folder a move
 * goes to is named by its path, and `cp` and `rm` go by path inside a folder, so a folder swapped for a link in the
 * middle of a change can lead it elsewhere; and where `mv` has no `-T` (BSD), a folder's new name is free for a moment.
 */
const PROGRAM = [
  '(',
  // Sets `real` to where a folder is once links are followed. The dot keeps a name's own last line break.
  'real_dir() {',
  '  real=$(cd -P -- "$1" 2>/dev/null && pwd -P && printf .) || return 1',
  '  real=${real%??}',
  '}',
  // Whether a folder, given as `real_dir` gives it, is one of the workspace's folders or inside one. Changes `real`.
  'in_workspace() {',
  '  while IFS= read -r root; do',
  '    [ -n "$root" ] && real_dir "$root" || continue',
  '    case "${1%/}/" in "${real%/}"/*) return 0 ;; esac',
  '  done <<ROOTS',
  '$TREE_ROOTS',
  'ROOTS',
  '  return 1',
  '}',
  // Goes into the folder holding a path, when that is in the workspace, and leaves the entry's own name in `name`.
  'enter() {',
  '  name=${1##*/}',
  '  holder=${1%/*}',
  '  cd -P -- "${holder:-/}" 2>/dev/null && real_dir . && here=$real && in_workspace "$real"',
  '}',
  // A link counts as there even when what it points to is gone.
  'there() { [ -e "$1" ] || [ -L "$1" ]; }',
  // Whether a path is a full one that names each folder outright. Through dots it would name a folder by another
  // route, which can't be followed while a folder before them is still to be made, and an empty name is no entry.
  'plain() {',
  '  case "$1/" in */./* | */../* | *//*) return 1 ;; /*) return 0 ;; esac',
  '  return 1',
  '}',
  'plain "${TREE_FROM-/-}" || exit 10',
  'plain "${TREE_TO-/-}" || exit 11',
  // The lock is on the folder itself, so no file is made for it, and it is the kernel's to let go: nothing is left
  // locked by a program that was stopped. Both programs take the same kind of lock.
  `[ -n "\${TREE_HOME-}" ] || exit ${CANT}`,
  'exec 9<"$TREE_HOME" || exit 1',
  // One try for it. `held` is what a try ends with, and without a word, when something else has it; anything else
  // it ends with or says means this folder can't be locked. BusyBox's `flock` can't be told how long to wait.
  'if command -v flock >/dev/null 2>&1; then',
  '  held=1',
  '  try() { flock -n 9 2>&1; }',
  'elif command -v lockf >/dev/null 2>&1; then',
  '  held=75',
  '  try() { lockf -s -t 0 9 2>&1; }',
  `else exit ${CANT}; fi`,
  'tries=0',
  'until said=$(try); do',
  `  [ $? = $held ] && [ -z "$said" ] || exit ${CANT}`,
  `  [ $tries -lt ${LOCK_TRIES} ] || exit ${BUSY}`,
  // POSIX has `sleep` take whole seconds only.
  '  if sleep 0.1 2>/dev/null; then tries=$((tries + 1)); else sleep 1; tries=$((tries + 10)); fi',
  'done',
  'case "${TREE_OP-}" in',
  'create)',
  // Folders still to be made can't be followed yet, so it starts in the deepest one that's there. Each one after it
  // is made and gone into one at a time, and where that really is is asked again each time: `mkdir -p` would make
  // them all through a link that took a folder's name in the meantime.
  '  into=${TREE_TO%/*}',
  '  into=${into:-/}',
  '  made=$into',
  '  until [ -d "$made" ]; do made=${made%/*}; made=${made:-/}; done',
  '  cd -P -- "$made" 2>/dev/null && real_dir . && in_workspace "$real" || exit 11',
  // The names between slashes, as they are: no pattern in one is matched against the files here.
  '  set -f',
  '  ifs=$IFS',
  '  IFS=/',
  '  set -- ${into#"$made"}',
  '  IFS=$ifs',
  '  set +f',
  '  for part do',
  '    [ -n "$part" ] || continue',
  '    mkdir -- "./$part" || [ -d "./$part" ] || exit 1',
  '    cd -P -- "./$part" 2>/dev/null && real_dir . && in_workspace "$real" || exit 11',
  '  done',
  '  name=${TREE_TO##*/}',
  '  there "./$name" && exit 12',
  // `set -C` makes the file only if nothing has that name, so one made meanwhile isn't emptied.
  '  if [ "$TREE_KIND" = folder ]; then mkdir -- "./$name"; else (set -C; : >"./$name"); fi || exit 1',
  '  ;;',
  'rename)',
  '  enter "$TREE_FROM" && there "./$name" || exit 10',
  '  holder=${TREE_TO%/*}',
  '  real_dir "${holder:-/}" || exit 11',
  // A new name in the folder it is in already is given from here, where no path is followed a second time.
  '  if [ "$real" = "$here" ]; then to=./${TREE_TO##*/}; else to=${real%/}/${TREE_TO##*/}; fi',
  '  in_workspace "$real" || exit 11',
  '  there "$to" && exit 12',
  // The new name is taken in one step, as a copy's is, and the entry is then moved onto what took it. A file made
  // there by a process on the machine between the check and the move is then refused rather than replaced.
  '  if [ -d "./$name" ] && [ ! -L "./$name" ]; then',
  '    folder=1',
  '    mkdir -- "$to" || { there "$to" && exit 12; exit 1; }',
  '  else',
  '    folder=',
  '    (set -C; : >"$to") || { there "$to" && exit 12; exit 1; }',
  '  fi',
  '  untake() { if [ -n "$folder" ]; then rmdir -- "$to"; else rm -f -- "$to"; fi 2>/dev/null; }',
  // -T moves onto the name taken: not into it where that is a folder, and not to where it leads should it be a link
  // to a folder by now.
  '  err=$(mv -fT -- "./$name" "$to" 2>&1)',
  '  case $? in',
  '  0) ;;',
  // A BSD `mv` has no -T, and says so with 64. Its -h keeps it from going through a link, but it would still move
  // into a folder, so a folder's name is given back first.
  '  64) { [ -z "$folder" ] || rmdir -- "$to"; } && mv -fh -- "./$name" "$to" || { untake; exit 1; } ;;',
  '  *)',
  '    untake',
  '    printf "%s\\n" "$err" >&2',
  '    exit 1',
  '    ;;',
  '  esac',
  '  ;;',
  'duplicate)',
  '  enter "$TREE_FROM" && there "./$name" || exit 10',
  // A folder's copy is named whole; a file's keeps its extension last.
  '  if [ -d "./$name" ]; then kind=folder; stem=$name; ext=; else kind=file; stem=$TREE_STEM; ext=$TREE_EXT; fi',
  // A link is copied as a link, not as what it points to; the dot keeps a target's own last line break.
  '  if [ -L "./$name" ]; then',
  '    is=link',
  '    target=$(readlink -- "./$name" && printf .) || exit 1',
  '    target=${target%??}',
  '  elif [ -d "./$name" ]; then is=folder',
  '  elif [ -f "./$name" ]; then is=file',
  // A pipe, a socket or a device: this computer's file tree doesn't copy one either, and `cp` would make the copy
  // without taking its name first.
  '  else',
  `    printf '%s is not a file, a folder or a link.\\n' "$name" >&2`,
  '    exit 1',
  '  fi',
  // Each of these makes the copy's name only if nothing has it, in one step. So of two copies made at once each gets
  // a name of its own, and neither lands on the other or inside it. -n keeps `ln` from going through a link to a
  // folder that has the name by now, and making the copy in that folder.
  '  take() {',
  '    case $is in',
  '    link) ln -sn -- "$target" "./$copy" ;;',
  '    folder) mkdir -- "./$copy" ;;',
  '    file) (set -C; : >"./$copy") ;;',
  '    esac',
  '  }',
  '  n=1',
  '  copy="$stem copy$ext"',
  '  until ! there "./$copy" && take; do',
  // Not taken, and still it couldn't be made: the reason is in what was just printed.
  '    there "./$copy" || exit 1',
  '    n=$((n + 1))',
  '    copy="$stem copy $n$ext"',
  '  done',
  // A copy that fails half way doesn't stay behind: what goes is the name this made above, which nothing had before.
  '  case $is in',
  '  folder) cp -RP -- "./$name/." "./$copy/" ;;',
  '  file) cp -p -- "./$name" "./$copy" ;;',
  '  esac || { rm -rf -- "./$copy"; exit 1; }',
  '  echo "$kind $n"',
  '  ;;',
  'delete)',
  '  enter "$TREE_FROM" && there "./$name" || exit 10',
  '  rm -rf -- "./$name" || exit 1',
  '  ;;',
  `*) exit ${CANT} ;;`,
  'esac',
  ')',
].join('\n');

/** A file's name split where " copy" goes: before its extension. */
function stemAndExt(path: string): [stem: string, ext: string] {
  const ext = posix.extname(path);

  return [posix.basename(path, ext), ext];
}

/** What the program is told through its environment. */
function asked(edit: FileTreeEdit): Record<string, string> {
  switch (edit.op) {
    case 'create':
      return {TREE_TO: edit.path, TREE_KIND: edit.kind};
    case 'rename':
      return {TREE_FROM: edit.from, TREE_TO: edit.to};

    case 'duplicate': {
      const [stem, ext] = stemAndExt(edit.path);

      return {TREE_FROM: edit.path, TREE_STEM: stem, TREE_EXT: ext};
    }

    case 'delete':
      return {TREE_FROM: edit.path};
  }
}

/**
 * Makes one edit in a box, with `roots` (absolute folders in it) as all it may touch. It is one command on the machine
 * (see `PROGRAM`), built on `exec` and its environment, which every provider has, so none needs a call of its own.
 */
export async function editFileTree(
  provider: CloudProvider,
  id: string,
  roots: readonly string[],
  edit: FileTreeEdit,
): Promise<FileTreeResult> {
  const env = {
    TREE_OP: edit.op,
    TREE_HOME: provider.workdir,
    TREE_ROOTS: roots.join('\n'),
    ...asked(edit),
  };

  // The program reads one folder to a line, and an environment can't hold a null character: a machine that cut a
  // name short there would change another entry than the one named.
  if (
    roots.some(r => r.includes('\n')) ||
    Object.values(env).some(v => v.includes('\0'))
  )
    throw new Error("That name can't be used on this machine.");

  // No `onChunk` or `signal`: streamed commands may be sent with their environment written into the command.
  const res = await provider.exec(id, PROGRAM, {env, timeoutMs: TIMEOUT_MS});
  // The wait for the lock ends long before this, so the change was being made. Not every machine ends all of a command
  // that runs out of time.
  if (res.timedOut)
    throw new Error(
      'Changing the files took too long. The change may be done, part done or still going on: look at the files before you try again.',
    );

  const why = REFUSED[res.exitCode];
  if (why) return {done: false, why};
  if (res.exitCode === BUSY)
    throw new Error(
      'Something else is changing files on this machine, so nothing was changed. Try again in a moment.',
    );
  if (res.exitCode === CANT)
    throw new Error("This machine can't change files from the file tree.");
  if (res.exitCode !== 0)
    throw new Error(
      res.stderr.trim() || `Couldn't change the files (${res.exitCode}).`,
    );
  if (edit.op !== 'duplicate') return {done: true, copy: ''};

  const said = /(file|folder) (\d+)\s*$/.exec(res.stdout);
  if (!said) throw new Error("The machine didn't say what it named the copy.");
  const [stem, ext] =
    said[1] === 'folder'
      ? [posix.basename(edit.path), '']
      : stemAndExt(edit.path);

  return {
    done: true,
    copy: `${stem} copy${said[2] === '1' ? '' : ` ${said[2]}`}${ext}`,
  };
}
