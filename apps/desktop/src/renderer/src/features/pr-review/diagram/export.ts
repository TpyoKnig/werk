import {local} from '@/lib/host';

const SVG_NS = 'http://www.w3.org/2000/svg';

/** The styles a standalone copy needs inlined, since the app's stylesheets and theme variables don't go with it. */
const INLINED = [
  'fill',
  'fill-opacity',
  'stroke',
  'stroke-width',
  'stroke-opacity',
  'stroke-dasharray',
  'stroke-linecap',
  'stroke-linejoin',
  'opacity',
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'text-anchor',
  'dominant-baseline',
  'text-decoration',
  'visibility',
] as const;

const COLORS = new Set(['fill', 'stroke']);

/**
 * A standalone copy of the drawn diagram: the whole of it (not the panned and zoomed view), on the canvas colour,
 * with every colour and font inlined as plain sRGB so it looks the same outside the app. Drops what's marked
 * `data-export="skip"` (the step dot, hit areas).
 *
 * The SVG must carry `data-width` and `data-height` (the layout's size) and wrap the drawing in a `data-viewport` group.
 */
export function diagramSvg(svg: SVGSVGElement): string {
  const width = Number(svg.dataset.width) || svg.clientWidth;
  const height = Number(svg.dataset.height) || svg.clientHeight;
  const copy = svg.cloneNode(true) as SVGSVGElement;

  inline(svg, copy);

  for (const el of copy.querySelectorAll('[data-export="skip"]')) el.remove();

  copy.querySelector('[data-viewport]')?.removeAttribute('transform');

  for (const el of [copy, ...copy.querySelectorAll('*')]) {
    el.removeAttribute('class');
    el.removeAttribute('tabindex');
  }

  copy.setAttribute('xmlns', SVG_NS);
  copy.setAttribute('width', String(Math.ceil(width)));
  copy.setAttribute('height', String(Math.ceil(height)));
  copy.setAttribute('viewBox', `0 0 ${Math.ceil(width)} ${Math.ceil(height)}`);
  copy.removeAttribute('style');

  const bg = document.createElementNS(SVG_NS, 'rect');
  bg.setAttribute('width', '100%');
  bg.setAttribute('height', '100%');
  bg.setAttribute('fill', background(svg));
  copy.insertBefore(bg, copy.firstChild);

  return `<?xml version="1.0" encoding="UTF-8"?>\n${new XMLSerializer().serializeToString(copy)}`;
}

/** Draws an SVG document onto a canvas `scale` times its size and reads it back as a PNG. */
export async function svgToPng(svg: string, scale = 2): Promise<Blob> {
  const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
  const root = doc.documentElement;
  const width = Number.parseFloat(root.getAttribute('width') ?? '') || 800;
  const height = Number.parseFloat(root.getAttribute('height') ?? '') || 600;

  // A data URL, so the canvas isn't tainted and the page's CSP (img-src data:) allows it.
  const img = new Image();
  img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  await img.decode();

  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(width * scale);
  canvas.height = Math.ceil(height * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error("the canvas isn't available");
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

  return new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(
      b => (b ? resolve(b) : reject(new Error("the PNG couldn't be made"))),
      'image/png',
    ),
  );
}

/**
 * Saves an exported diagram the way the app saves images: the desktop asks where (null when the user cancels), a
 * browser window downloads it.
 */
export async function saveDiagramFile(
  name: string,
  blob: Blob,
): Promise<boolean> {
  const api = local();

  if (api)
    return (
      (await api.saveImage(name, new Uint8Array(await blob.arrayBuffer()))) !==
      null
    );

  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);

  return true;
}

/** Copies the computed styles of `from` and its descendants onto the matching elements of its clone `to`. */
function inline(from: Element, to: Element): void {
  const style = getComputedStyle(from);
  const out: string[] = [];

  for (const prop of INLINED) {
    let value = style.getPropertyValue(prop);
    if (!value) continue;
    if (COLORS.has(prop)) value = rgb(value, value);
    out.push(`${prop}:${value}`);
  }

  to.setAttribute('style', out.join(';'));

  const a = from.children;
  const b = to.children;
  for (let i = 0; i < a.length && i < b.length; i++) inline(a[i]!, b[i]!);
}

/** The colour the diagram is drawn on: the first ancestor with a background of its own. */
function background(el: Element): string {
  for (let at: Element | null = el; at; at = at.parentElement) {
    const color = rgb(getComputedStyle(at).backgroundColor, 'none');
    if (color !== 'none') return color;
  }

  return 'white';
}

let probe: CanvasRenderingContext2D | null | undefined;

/**
 * A CSS colour as `rgb()`/`rgba()`, so viewers that don't know `oklch()` or `color-mix()` still draw it. Anything
 * that isn't a plain colour (`none`, `url(#…)`) comes back unchanged; an unreadable one as `fallback`.
 */
function rgb(color: string, fallback: string): string {
  if (!color || color === 'none' || color.startsWith('url(')) return color;
  probe ??= Object.assign(document.createElement('canvas'), {
    width: 1,
    height: 1,
  }).getContext('2d', {willReadFrequently: true});

  if (!probe) return fallback;
  probe.clearRect(0, 0, 1, 1);
  probe.fillStyle = '#000';
  probe.fillStyle = color;
  probe.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = probe.getImageData(0, 0, 1, 1).data;
  if (a === undefined) return fallback;
  if (a === 0) return 'none';

  // Comma syntax: older SVG viewers don't read the space-separated form.
  return a === 255
    ? `rgb(${r}, ${g}, ${b})`
    : `rgba(${r}, ${g}, ${b}, ${(a / 255).toFixed(3)})`;
}
