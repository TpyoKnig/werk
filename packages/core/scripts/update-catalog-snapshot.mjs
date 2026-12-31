// Refreshes src/intelligence/models/catalog-snapshot.json from https://models.dev/api.json.
// Only the providers that ship as presets are kept, trimmed to the fields the parser reads.
import {writeFileSync} from 'node:fs';

const PRESETS = [
  'anthropic',
  'openai',
  'google',
  'google-vertex',
  'amazon-bedrock',
  'openrouter',
];

const res = await fetch('https://models.dev/api.json');
if (!res.ok) throw new Error(`models.dev responded ${res.status}`);
const all = await res.json();

const out = {};

for (const id of PRESETS) {
  const p = all[id];
  out[id] = {
    id: p.id,
    name: p.name,
    npm: p.npm,
    api: p.api,
    env: p.env,
    doc: p.doc,
    models: Object.fromEntries(
      Object.entries(p.models).map(([mid, m]) => [
        mid,
        {
          id: m.id,
          name: m.name,
          reasoning: m.reasoning,
          reasoning_options: m.reasoning_options,
          tool_call: m.tool_call,
          status: m.status,
          release_date: m.release_date,
          modalities: {
            input: m.modalities?.input,
            output: m.modalities?.output,
          },
          limit: {context: m.limit?.context, output: m.limit?.output},
          // Every price, so costs are right offline: cache, thinking and long-context rates included.
          cost: m.cost,
          ...(m.experimental?.modes
            ? {experimental: {modes: m.experimental.modes}}
            : {}),
        },
      ]),
    ),
  };
}

writeFileSync(
  new URL('../src/intelligence/models/catalog-snapshot.json', import.meta.url),
  `${JSON.stringify(out, null, 1)}\n`,
);

console.log('wrote snapshot for', PRESETS.join(', '));
