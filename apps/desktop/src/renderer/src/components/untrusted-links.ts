/**
 * What a link or image in someone else's text (a PR description, say) may be. Only an absolute web address opens, in
 * the browser, and only it can be shown as an image, on a click; anything else (a path, a relative or `file:` link, a
 * thread's `loop://` link, `javascript:`) is shown as its text and does nothing in the app.
 */
export function untrustedWebUrl(
  href: string | null | undefined,
): string | null {
  if (!href) return null;

  try {
    const url = new URL(href.trim());

    return url.protocol === 'http:' || url.protocol === 'https:'
      ? url.href
      : null;
  } catch {
    // Relative: it would resolve against the app or the checkout.
    return null;
  }
}
