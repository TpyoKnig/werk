// Use --now for an on-demand desktop release. Local preparation remains
// available for curated notes, version overrides and combined releases.
import {execFileSync} from 'node:child_process';
import {existsSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs, parseEnv} from 'node:util';

import {prepare} from './prepare-release.mjs';
import {github, legacyRepository, repository} from './release-github.mjs';
import {history, resolveVersion} from './release-version.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

function notesPath() {
  const env = {...process.env};

  for (const file of [
    'apps/desktop/.env.local',
    'apps/desktop/.env',
    '.env.local',
    '.env',
  ]) {
    const path = join(root, file);
    if (!existsSync(path)) continue;
    const local = parseEnv(readFileSync(path, 'utf8'));
    env.WERK_RELEASE_NOTES ??= local.WERK_RELEASE_NOTES;
    env.LOOP_RELEASE_NOTES ??= local.LOOP_RELEASE_NOTES;
  }

  return env.WERK_RELEASE_NOTES || env.LOOP_RELEASE_NOTES;
}

function releaseCloud(values, positionals, desktop, dryRun) {
  if (desktop || values.notes)
    throw new Error('Do not combine desktop options with --cloud-only.');

  if (values.target === 'gke') {
    const args = [
      join(root, 'scripts/release-cloud.mjs'),
      ...positionals,
      '--target=gke',
    ];

    if (dryRun) args.push('--dry-run');
    if (values['no-infra-pr']) args.push('--no-infra-pr');
    execFileSync(process.execPath, args, {stdio: 'inherit'});

    return;
  }

  if (
    positionals.length ||
    values['no-infra-pr'] ||
    (values.target && values.target !== 'cloud-run')
  ) {
    throw new Error(
      'Cloud Run deploys the tested main commit. Use --cloud-only without a version.',
    );
  }

  dispatch('cloud', dryRun);
}

function dispatch(operation, dryRun) {
  const args = [
    'workflow',
    'run',
    'release.yml',
    '--repo',
    repository,
    '--ref',
    'main',
    '-f',
    `operation=${operation}`,
  ];

  if (dryRun) console.log(`Would run gh ${args.join(' ')}`);
  else execFileSync('gh', args, {cwd: root, stdio: 'inherit'});
}

async function main() {
  const {values, positionals, tokens} = parseArgs({
    options: {
      'desktop-only': {type: 'boolean'},
      'mac-only': {type: 'boolean'},
      'cloud-only': {type: 'boolean'},
      now: {type: 'boolean'},
      'dry-run': {type: 'boolean'},
      'no-infra-pr': {type: 'boolean'},
      target: {type: 'string'},
      notes: {type: 'string'},
    },
    allowPositionals: true,
    tokens: true,
  });

  for (const name of ['target', 'notes']) {
    if (values[name] === '' || tokens.filter(t => t.name === name).length > 1) {
      throw new Error(`Pass --${name} once with a nonempty value.`);
    }
  }

  const desktop = values['desktop-only'] || values['mac-only'];
  const dryRun = values['dry-run'];

  if (values.now) {
    if (
      positionals.length ||
      Object.keys(values).some(k => !['now', 'dry-run'].includes(k))
    )
      throw new Error('On-demand releases accept only --dry-run.');

    return dispatch('release', dryRun);
  }

  if (positionals.length > 1 || positionals[0] === '')
    throw new Error('Specify at most one bump or version.');

  if (positionals.length) {
    const pkg = JSON.parse(
      readFileSync(join(root, 'apps/desktop/package.json'), 'utf8'),
    );

    resolveVersion(pkg.version, positionals[0]);
  }

  if (values['cloud-only'])
    return releaseCloud(values, positionals, desktop, dryRun);

  if (values.target || values['no-infra-pr'])
    throw new Error('Cloud flags require --cloud-only.');
  const path = values.notes ?? notesPath();
  if (!path && !dryRun)
    throw new Error('Provide --notes <file> with public Markdown highlights.');
  const notes = path
    ? readFileSync(path, 'utf8')
    : '(provide --notes <file> to prepare)';

  const token =
    process.env.GH_TOKEN ||
    process.env.GITHUB_TOKEN ||
    execFileSync('gh', ['auth', 'token', '--hostname', 'github.com'], {
      encoding: 'utf8',
    }).trim();

  const state = await history(
    github(repository, token),
    github(legacyRepository, token),
  );

  const preview = prepare(root, {
    state,
    bump: positionals[0] ?? 'patch',
    target: desktop ? 'desktop' : 'all',
    notes,
    dryRun,
  });

  console.log(preview);
  if (!dryRun)
    console.log(
      'Review and submit the three files together, then run Release → prepared on main.',
    );
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
