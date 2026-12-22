import type {ProjectInput} from '@n8n-werk/protocol/host-api/inputs';

/** Compare the normalized save inputs without serializing a large image on every keystroke. */
export function projectChanged(initial: ProjectInput, draft: ProjectInput) {
  const {icon: a, ...before} = initial;
  const {icon: b, ...after} = draft;

  return (
    a?.image !== b?.image ||
    a?.glyph !== b?.glyph ||
    a?.color !== b?.color ||
    a?.background !== b?.background ||
    JSON.stringify(before) !== JSON.stringify(after)
  );
}
