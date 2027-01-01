import { MARKDOWN_EXTS } from './file-utils.js';

const SESSION_ROUTE = '/session/';

/** Extension of a URL's path, ignoring query string and hash. */
export function urlExt(url: string, base?: string): string {
  let path = url;
  try {
    path = new URL(url, base).pathname;
  } catch {
    path = url.split(/[?#]/)[0];
  }
  const last = path.split('/').pop() || '';
  return last.includes('.') ? (last.split('.').pop() || '').toLowerCase() : '';
}

/** Hash route of the standalone page that shows `url` in the URL viewer. */
export function standaloneUrlRoute(url: string): string {
  return `${SESSION_ROUTE}${encodeURIComponent(`url:${url}`)}`;
}

/** Tab/session id of a `/session/<id>` route, or null for any other route. */
export function standaloneRouteId(route: string): string | null {
  if (!route.startsWith(SESSION_ROUTE)) return null;
  const raw = route.slice(SESSION_ROUTE.length);
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw; // a literal `%` in an unencoded id
  }
}

export type MarkdownLink =
  | { kind: 'anchor'; fragment: string }
  | { kind: 'document'; url: string }
  | { kind: 'external'; url: string };

/**
 * Classify a link found in the markdown document served at `docUrl`:
 * - `anchor`: a heading in the same document;
 * - `document`: another markdown file on the same host. The server sends those
 *   as text/plain, so they have to go through the viewer to be rendered;
 * - `external`: everything else, which the browser can open itself.
 */
export function classifyMarkdownLink(href: string, docUrl: string): MarkdownLink {
  if (href.startsWith('#')) return { kind: 'anchor', fragment: href.slice(1) };
  try {
    const doc = new URL(docUrl);
    const target = new URL(href, doc);
    if (target.hash && target.href.split('#')[0] === doc.href.split('#')[0]) {
      return { kind: 'anchor', fragment: target.hash.slice(1) };
    }
    const sameHost = target.origin === doc.origin && /^https?:$/.test(target.protocol);
    return { kind: sameHost && MARKDOWN_EXTS.has(urlExt(target.href)) ? 'document' : 'external', url: target.href };
  } catch {
    return { kind: 'external', url: href };
  }
}

/** Decoded fragment of a URL, '' when it has none. */
export function urlFragment(url: string): string {
  const i = url.indexOf('#');
  return i < 0 ? '' : decodeFragment(url.slice(i + 1));
}

export function decodeFragment(fragment: string): string {
  try {
    return decodeURIComponent(fragment);
  } catch {
    return fragment;
  }
}

/** GitHub-style heading slugs; repeated headings get `-1`, `-2`, … */
export function createHeadingSlugger(): (text: string) => string {
  const used = new Set<string>();
  return (text) => {
    const base = text.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
    let slug = base;
    for (let n = 1; used.has(slug); n++) slug = `${base}-${n}`;
    used.add(slug);
    return slug;
  };
}
