import assert from 'node:assert/strict';

import {github, legacyRepository, repository} from './release-github.mjs';

const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function parts(version) {
  if (typeof version !== 'string' || !stableVersion.test(version)) {
    throw new Error(
      `Expected a release version in x.y.z format, got "${version}".`,
    );
  }

  const numbers = version.split('.').map(Number);

  if (!numbers.every(Number.isSafeInteger)) {
    throw new Error(`Version component out of range in "${version}".`);
  }

  return numbers;
}

export function compareVersions(a, b) {
  const left = parts(a);
  const right = parts(b);

  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}

export function resolveVersion(current, input = 'patch') {
  const [major, minor, patch] = parts(current);
  let version = input;
  if (input === 'major') version = `${major + 1}.0.0`;
  if (input === 'minor') version = `${major}.${minor + 1}.0`;
  if (input === 'patch') version = `${major}.${minor}.${patch + 1}`;

  if (compareVersions(version, current) < 0) {
    throw new Error(
      `Version ${version} is older than the package version ${current}.`,
    );
  }

  return version;
}

export function versionOf(tag) {
  if (
    typeof tag === 'string' &&
    tag.startsWith('v') &&
    stableVersion.test(tag.slice(1))
  ) {
    return tag.slice(1);
  }

  return undefined;
}

async function catalog(api) {
  const [releases, tags] = await Promise.all([
    api.all('/releases'),
    api.all('/tags'),
  ]);

  const stable = releases
    .filter(release => !release.draft && !release.prerelease)
    .map(release => versionOf(release.tag_name))
    .filter(Boolean)
    .sort(compareVersions);

  return {releases, tags, latest: stable.at(-1)};
}

// The package on main can lag behind shipped clients. After the first native
// release, the old feed is no longer a dependency of the release workflow.
export async function history(
  api,
  legacy = github(legacyRepository),
  draftTags,
  env = process.env,
) {
  // The read-only planner gets a separate snapshot from the protected
  // drafts job. Local preparation and publication must see drafts directly.
  // GitHub Actions installation tokens either omit .permissions or report
  // permissions.push: false on GET /repos/{owner}/{repo} even when the job
  // grants contents: write. Release workflow jobs declare contents: write
  // explicitly (verified by scripts/release-plan.test.mjs); local callers
  // still verify push access before trusting the draft catalog.
  if (draftTags === undefined) {
    if (env.GITHUB_ACTIONS !== 'true') {
      const repo = await api.get('');
      assert.equal(
        repo.permissions?.push,
        true,
        'Push access to Werk is required to see all release drafts.',
      );
    }
  } else {
    assert(
      Array.isArray(draftTags) &&
        draftTags.every(tag => typeof tag === 'string'),
      'Invalid draft version list.',
    );
  }

  const native = await catalog(api);
  for (const tag_name of draftTags ?? [])
    native.releases.push({draft: true, tag_name});

  const prior = native.latest ? undefined : await catalog(legacy);
  const previous = native.latest ?? prior.latest;
  assert(
    previous,
    'Could not establish the previous published desktop version.',
  );

  return {
    previous: {
      repository: native.latest ? repository : legacyRepository,
      tag: `v${previous}`,
    },
    native,
    prior,
  };
}

export function assertAvailable(version, state, resumeId) {
  for (const catalog of [state.native, state.prior]) {
    if (!catalog) continue;
    const resume = catalog === state.native && resumeId !== undefined;
    const reserved = [
      ...catalog.releases
        .filter(r => !resume || r.id !== resumeId)
        .map(r => r.tag_name),
      ...catalog.tags
        .filter(t => !resume || t.name !== `v${version}`)
        .map(t => t.name),
    ];

    for (const tag of reserved) {
      const existing = versionOf(tag);

      if (existing && compareVersions(version, existing) <= 0) {
        throw new Error(
          `Cannot publish v${version}. ${tag} already exists. Choose a higher version.`,
        );
      }
    }
  }
}

export function proposedVersion(current, bump, previous) {
  const published = versionOf(previous.tag);
  const floor = compareVersions(current, published) > 0 ? current : published;
  const version = resolveVersion(floor, bump);
  assert(
    compareVersions(version, floor) > 0,
    `Version must be greater than ${floor}.`,
  );

  return version;
}

export function nextVersion(current, bump, state) {
  const version = proposedVersion(current, bump, state.previous);
  assertAvailable(version, state);

  return version;
}
