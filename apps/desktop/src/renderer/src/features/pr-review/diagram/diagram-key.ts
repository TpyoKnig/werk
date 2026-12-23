import type {PrDiagram} from '@n8n-werk/protocol/host-api/pr-diagram';

/** A diagram's identity: its head SHA and its content. */
export function diagramKey(sha: string, diagram: PrDiagram): string {
  return `${sha}:${hash(JSON.stringify(diagram))}`;
}

/** FNV-1a: a short identity for a diagram's content. */
function hash(s: string): string {
  let h = 0x811c9dc5;

  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }

  return (h >>> 0).toString(36);
}
