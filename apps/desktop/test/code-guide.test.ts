import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  ARTIFACT_TOOLS,
  artifactKind,
} from '@n8n-werk/protocol/host-api/artifacts';
import {
  CodeGuideSnapshot as CodeGuideSnapshotSchema,
  type CodeGuideSnapshot,
  guideDiagramFile,
  SHOW_CODE_GUIDE,
} from '@n8n-werk/protocol/host-api/code-guide';

import {
  activeGuideReference,
  guideExcerpt,
} from '../src/renderer/src/features/artifacts/code-guide-model.ts';
import {
  collectArtifacts,
  versionAt,
} from '../src/renderer/src/features/artifacts/model.ts';
import {groupItems} from '../src/renderer/src/features/transcript/group-items.ts';
import type {Item} from '../src/renderer/src/features/transcript/transcript-reducer.ts';

const input = {
  title: 'Harness',
  group: 'harness',
  references: [
    {
      path: 'src/agent.ts',
      title: 'Run the loop',
      startLine: 3,
      endLine: 4,
      comment: 'Rokura controls the loop.',
    },
  ],
};

const item = (id: string, status: 'ok' | 'error' | 'running' = 'ok'): Item => ({
  kind: 'tool',
  id,
  tool: SHOW_CODE_GUIDE,
  input,
  output: '',
  status,
});

const snapshot: CodeGuideSnapshot = {
  title: 'Harness',
  capturedAt: 1,
  files: [
    {
      path: 'project/src/agent.ts',
      text: 'one\ntwo\nthree\nfour\nfive\nsix\nseven\n',
    },
  ],
  references: [
    {
      file: 0,
      title: 'Run the loop',
      startLine: 3,
      endLine: 4,
      comment: 'A comment.',
    },
  ],
};

test('successful code-guide calls are versioned artifacts with no HTML pages', () => {
  assert.ok(ARTIFACT_TOOLS.has(SHOW_CODE_GUIDE));
  assert.equal(artifactKind(SHOW_CODE_GUIDE), 'code-guide');
  const artifacts = collectArtifacts([
    item('a'),
    item('failed', 'error'),
    item('running', 'running'),
    item('b'),
  ]);

  const guide = artifacts.byGroup.get('harness')!;
  assert.equal(guide.versions.length, 2);
  assert.equal(versionAt(guide, null).callId, 'b');
  assert.equal(versionAt(guide, 1).callId, 'a');
  const v = guide.versions[0]!;
  assert.equal(v.kind, 'code-guide');
  assert.deepEqual(v.pages, []);
  assert.ok(v.kind === 'code-guide');
  assert.deepEqual(v.guide.references, input.references);
  assert.equal(artifacts.groupOf.has('failed'), false);
});

test('old malformed guide input is skipped rather than breaking transcript rendering', () => {
  const bad = {...item('bad'), input: {title: 'Missing references'}};
  assert.equal(collectArtifacts([bad]).byGroup.size, 0);
});

test('a guide defaults its group to its title', () => {
  const withoutGroup = {...item('a'), input: {...input, group: undefined}};
  assert.equal(
    collectArtifacts([withoutGroup]).byGroup.get('Harness')?.versions.length,
    1,
  );
});

test('excerpts use saved text, absolute line numbers and two lines of context', () => {
  const excerpt = guideExcerpt(snapshot, 0)!;
  assert.equal(excerpt.firstLine, 1);
  assert.equal(excerpt.code, 'one\ntwo\nthree\nfour\nfive\nsix');
  assert.equal(excerpt.file.path, 'project/src/agent.ts');
  const deeper = {
    ...snapshot,
    references: [{...snapshot.references[0]!, startLine: 5, endLine: 6}],
  };

  assert.equal(guideExcerpt(deeper, 0)?.firstLine, 3);
  assert.equal(guideExcerpt(snapshot, 1), null);
});

test('a step diagram stays in the snapshot and names its saved page by step number', () => {
  const diagram = {
    type: 'sequence' as const,
    actors: ['UI', 'Host'],
    messages: [{from: 'UI', to: 'Host', label: 'getCodeGuide'}],
  };

  const withDiagram = {
    ...snapshot,
    references: [{...snapshot.references[0]!, diagram}],
  };

  assert.deepEqual(
    CodeGuideSnapshotSchema.parse(withDiagram).references[0]?.diagram,
    diagram,
  );

  // Guides saved before diagrams existed still load.
  assert.equal(
    CodeGuideSnapshotSchema.parse(snapshot).references[0]?.diagram,
    undefined,
  );

  assert.equal(guideDiagramFile(0), 'step-1.html');
  assert.equal(guideExcerpt(withDiagram, 0)?.reference.diagram, diagram);
});

test('scroll tracking follows the last reference to pass the reading line in either direction', () => {
  assert.equal(activeGuideReference([100, 500, 900], 90), 0);
  assert.equal(activeGuideReference([-300, 100, 500], 190), 1);
  assert.equal(activeGuideReference([-900, -500, -100], 90), 2);
  assert.equal(activeGuideReference([-100, 300, 700], 90), 0);
});

test('guide cards stay outside the folded work block', () => {
  const result = groupItems([
    item('a'),
    {kind: 'turn-end', id: 'end', steps: [], durationMs: 10},
  ]);

  assert.ok(
    result.some(group => group.kind === 'preview' && group.call.id === 'a'),
  );
});
