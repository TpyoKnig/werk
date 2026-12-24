import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import type {LanguageModelV4StreamPart} from '@ai-sdk/provider';
import type {Attachment, CoreEvent} from '@n8n-werk/protocol';
import {LocalSandbox} from '@n8n-werk/sandbox';
import {simulateReadableStream} from 'ai';
import {MockLanguageModelV4} from 'ai/test';
import {z} from 'zod';

import {
  defineTool,
  ok,
  toolFromDef,
} from '../../src/control/capabilities/tools/define-tool.ts';
import {type ModelInputs, Session, type Tool} from '../../src/index.ts';
import {callsStep, tempSandbox, textStep} from '../helpers.ts';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const files: Record<string, Uint8Array> = {
  'img.png': PNG,
  'notes.txt': new TextEncoder().encode('remember the milk'),
  'doc.pdf': new Uint8Array([0x25, 0x50, 0x44, 0x46]),
};

const attachment = (
  id: string,
  mediaType: string,
  size = files[id]!.length,
): Attachment => ({
  id,
  name: id,
  mediaType,
  size,
  path: `/home/me/${id}`,
});

function reply() {
  const chunks: LanguageModelV4StreamPart[] = [
    {type: 'text-start', id: 't'},
    {type: 'text-delta', id: 't', delta: 'ok'},
    {type: 'text-end', id: 't'},
    {
      type: 'finish',
      usage: {
        inputTokens: {total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0},
        outputTokens: {total: 1, text: 1, reasoning: 0},
      },
      finishReason: {unified: 'stop', raw: 'end_turn'},
    },
  ];

  return {stream: simulateReadableStream({chunks})};
}

function setup(modelInputs: ModelInputs, turns = 1) {
  const model = new MockLanguageModelV4({
    doStream: Array.from({length: turns}, reply),
  });

  const events: CoreEvent[] = [];
  const session = new Session({
    model,
    sandbox: new LocalSandbox({
      root: mkdtempSync(path.join(tmpdir(), 'loop-test-')),
      isolation: 'none',
    }),
    readAttachment: async id => {
      const bytes = files[id];
      if (!bytes) throw new Error('gone');

      return bytes;
    },
    modelInputs,
    onEvent: e => events.push(e),
  });

  return {model, events, session};
}

const userParts = (model: MockLanguageModelV4, call = 0) => {
  const prompt = model.doStreamCalls[call]?.prompt ?? [];

  return prompt
    .filter(m => m.role === 'user')
    .flatMap(m => (Array.isArray(m.content) ? m.content : []));
};

test('images reach the model as bytes while history keeps only a reference', async () => {
  const {model, events, session} = setup({image: true, pdf: false});
  const img = attachment('img.png', 'image/png');
  await session.handle({
    type: 'session.message',
    text: 'what is this?',
    attachments: [img],
  });

  const parts = userParts(model);
  assert.equal(parts[0]?.type, 'text');
  const file = parts.find(p => p.type === 'file');
  assert.equal(file?.mediaType, 'image/png');
  assert.deepEqual(file?.type === 'file' && file.data, {
    type: 'data',
    data: PNG,
  });

  assert.doesNotMatch(JSON.stringify(session.history), /"0":137/);
  assert.match(JSON.stringify(session.history), /rokura-attachment:img\.png/);
  assert.deepEqual(
    events[0]?.type === 'turn.started' && events[0].attachments,
    [img],
  );
});

test('a turn records that the user typed its message only when the message says so', async () => {
  const {events, session} = setup({image: false, pdf: false}, 2);
  await session.handle({type: 'session.message', text: 'hi', typed: true});
  await session.handle({type: 'session.message', text: 'generated'});
  const started = events.filter(e => e.type === 'turn.started');
  assert.deepEqual(
    started.map(e => e.typed),
    [true, undefined],
  );
});

test("text files are inlined and files the model can't read are named with their path", async () => {
  const {model, session} = setup({image: false, pdf: false});
  await session.handle({
    type: 'session.message',
    text: '',
    attachments: [
      attachment('notes.txt', 'text/plain'),
      attachment('img.png', 'image/png'),
    ],
  });

  const text = JSON.stringify(userParts(model));
  assert.match(
    text,
    /<attachment name=\\"notes.txt\\"[^>]*>\\nremember the milk/,
  );

  assert.match(
    text,
    /attached img\.png \(image\/png, 7 B\) at \/home\/me\/img\.png/,
  );

  assert.equal(
    userParts(model).some(p => p.type === 'file'),
    false,
  );
});

test("PDFs go to models that read them, and a missing file doesn't break later turns", async () => {
  const {model, session} = setup({image: true, pdf: true}, 2);
  await session.handle({
    type: 'session.message',
    text: 'summarize',
    attachments: [
      attachment('doc.pdf', 'application/pdf'),
      attachment('gone.png', 'image/png', 3),
    ],
  });

  const parts = userParts(model);
  assert.equal(
    parts.find(p => p.type === 'file' && p.mediaType === 'application/pdf')
      ?.type,
    'file',
  );

  assert.match(JSON.stringify(parts), /no longer available/);

  await session.handle({type: 'session.message', text: 'and again'});
  assert.equal(model.doStreamCalls.length, 2);
});

const snap: Tool = toolFromDef(
  defineTool({
    description: 'snap',
    schema: z.object({}),
    run: async () => ({
      ...ok('snapped', 'snap'),
      images: [{data: PNG, mediaType: 'image/png'}],
    }),
  }),
);

function toolImageSession(modelInputs: ModelInputs, tool: Tool = snap) {
  const stored = new Map<string, Uint8Array>();
  const model = new MockLanguageModelV4({
    doStream: [callsStep(['snap', {}, 'c1']), textStep('ok')],
  });

  const session = new Session({
    model,
    sandbox: tempSandbox().sandbox,
    loadTools: async () => ({tools: {snap: tool}}),
    memory: false,
    readAttachment: async id => stored.get(id)!,
    saveImage: async ({data, mediaType}) => {
      stored.set('shot.png', data);

      return {id: 'shot.png', mediaType};
    },
    modelInputs,
    onEvent: () => {},
  });

  const toolOutput = (call: number) =>
    model.doStreamCalls[call]?.prompt
      .filter(m => m.role === 'tool')
      .flatMap(m => m.content)
      .find(p => p.type === 'tool-result')?.output;

  return {session, stored, toolOutput};
}

test("a tool's image reaches the model as bytes while history keeps only a reference", async () => {
  const {session, stored, toolOutput} = toolImageSession({
    image: true,
    pdf: false,
  });

  await session.handle({type: 'session.message', text: 'look'});

  const out = toolOutput(1);
  assert.equal(out?.type, 'content');
  const [text, image] = out?.type === 'content' ? out.value : [];
  assert.deepEqual(text, {type: 'text', text: 'snapped'});
  assert.equal(image?.type === 'file' && image.mediaType, 'image/png');
  assert.deepEqual(image?.type === 'file' && image.data, {
    type: 'data',
    data: PNG,
  });

  assert.equal(stored.size, 1);
  assert.match(JSON.stringify(session.history), /rokura-attachment:shot\.png/);
  assert.doesNotMatch(JSON.stringify(session.history), /"0":137/);
});

test('a model prefix survives spilling a large result alongside an image', async () => {
  const largeSnap = toolFromDef(
    defineTool({
      description: 'large screenshot report',
      schema: z.object({}),
      run: async () => ({
        ...ok('x'.repeat(100_000), 'snap'),
        modelPrefix: 'Follow-up: c1\n',
        images: [{data: PNG, mediaType: 'image/png'}],
      }),
    }),
  );

  const {session, toolOutput} = toolImageSession(
    {image: true, pdf: false},
    largeSnap,
  );

  await session.handle({type: 'session.message', text: 'look'});

  const out = toolOutput(1);
  assert.equal(out?.type, 'content');
  const [text, image] = out.value;
  assert.equal(text?.type, 'text');
  assert.match(text.text, /^Follow-up: c1\nx+.*saved at /s);
  assert.equal(image?.type, 'file');
  assert.match(JSON.stringify(session.history), /Follow-up: c1/);
});

test("a tool's image reaches a model without image input as a note", async () => {
  const {session, stored, toolOutput} = toolImageSession({
    image: false,
    pdf: false,
  });

  await session.handle({type: 'session.message', text: 'look'});

  const out = toolOutput(1);
  assert.equal(out?.type, 'text');
  assert.match(
    out?.type === 'text' ? out.value : '',
    /^snapped\n\n\[An image left out: this model doesn't take images\.\]/,
  );

  assert.equal(stored.size, 0);
});

test('a session without a reader refuses attachments', async () => {
  const model = new MockLanguageModelV4({doStream: [reply()]});
  const session = new Session({
    model,
    sandbox: new LocalSandbox({
      root: mkdtempSync(path.join(tmpdir(), 'loop-test-')),
      isolation: 'none',
    }),
    onEvent: () => {},
  });

  await assert.rejects(
    session.handle({
      type: 'session.message',
      text: 'x',
      attachments: [attachment('img.png', 'image/png')],
    }),
    /can't receive attachments/,
  );
});
