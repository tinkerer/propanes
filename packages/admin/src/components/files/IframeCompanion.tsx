import { useRef, useState, useEffect, useCallback } from 'preact/hooks';
import { marked } from 'marked';
import { MARKDOWN_EXTS } from '../../lib/file-utils.js';
import { normalizeCompanionUrl } from '../../lib/companion-url.js';
import {
  classifyMarkdownLink, createHeadingSlugger, decodeFragment, standaloneUrlRoute, urlExt, urlFragment,
} from '../../lib/markdown-links.js';

/**
 * Render markdown and resolve relative links/images against the document URL,
 * so a `./foo.png` inside a served .md still points at the right place. Links
 * to sibling markdown files point at the standalone viewer, so they render in
 * a new tab too instead of showing the text/plain source.
 */
function renderMarkdown(source: string, baseUrl: string): string {
  const parsed = marked.parse(source);
  const html = typeof parsed === 'string' ? parsed : '';
  const holder = document.createElement('div');
  holder.innerHTML = html;
  const absolutize = (el: Element, attr: string) => {
    const raw = el.getAttribute(attr);
    if (!raw || /^([a-z]+:|\/\/|#|data:)/i.test(raw)) return;
    try {
      el.setAttribute(attr, new URL(raw, baseUrl).href);
    } catch { /* leave as-is */ }
  };
  holder.querySelectorAll('a[href]').forEach((a) => {
    const link = classifyMarkdownLink(a.getAttribute('href') || '', baseUrl);
    if (link.kind === 'anchor') {
      a.setAttribute('href', `#${link.fragment}`);
      return;
    }
    if (link.kind === 'document') {
      a.setAttribute('href', `${window.location.pathname}#${standaloneUrlRoute(link.url)}`);
      a.setAttribute('data-doc-url', link.url);
    } else {
      absolutize(a, 'href');
    }
    a.setAttribute('target', '_blank');
    a.setAttribute('rel', 'noopener noreferrer');
  });
  holder.querySelectorAll('img[src]').forEach((img) => absolutize(img, 'src'));
  // Not `id`: a heading called "App" must not pick up the admin's own #app.
  const slug = createHeadingSlugger();
  holder.querySelectorAll('h1,h2,h3,h4,h5,h6').forEach((h) => h.setAttribute('data-anchor', slug(h.textContent || '')));
  return holder.innerHTML;
}

/** Scroll a rendered document to a heading (or an explicit id/name anchor). */
function scrollToFragment(root: HTMLElement, fragment: string) {
  const lower = fragment.toLowerCase();
  const target = Array.from(root.querySelectorAll('[data-anchor],[id],a[name]')).find((el) =>
    el.getAttribute('data-anchor') === lower || el.id === fragment || el.getAttribute('name') === fragment);
  if (target) target.scrollIntoView({ block: 'start' });
  else if (!fragment || lower === 'top') root.scrollTop = 0;
}

export function IframeCompanion({ url: initialUrl, label, onNavigate, followDocLinks }: {
  url: string;
  label?: string;
  /** Called when the user edits the address. Return true if the owner re-keyed
   *  the tab (the `url` prop will change); otherwise we navigate locally. */
  onNavigate?: (url: string) => boolean | void;
  /** Follow links between markdown documents in this view rather than in a
   *  new browser tab. For owners whose navigation has a history to go back. */
  followDocLinks?: boolean;
}) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  // The address is editable, so the loaded URL can drift from the prop until
  // (unless) the owner re-keys the tab.
  const [url, setUrl] = useState(initialUrl);
  const [draft, setDraft] = useState(initialUrl);
  useEffect(() => { setUrl(initialUrl); setDraft(initialUrl); }, [initialUrl]);
  const isMarkdown = MARKDOWN_EXTS.has(urlExt(url, window.location.href));

  // Escape abandons the edit. Global shortcut handlers take Escape in the
  // capture phase and stop it before it reaches the input, so listen above
  // them; blurring restores the loaded URL via onBlur.
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !inputRef.current || e.target !== inputRef.current) return;
      e.preventDefault();
      e.stopPropagation();
      inputRef.current.blur();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  const navigate = useCallback((input: string) => {
    const next = normalizeCompanionUrl(input, window.location.origin);
    if (!next) { setDraft(url); return; }
    setDraft(next);
    if (next === url) return;
    setRaw(false);
    if (onNavigate?.(next) === true) return;
    setUrl(next);
  }, [url, onNavigate]);

  // Markdown URLs render in-pane instead of in the iframe (the server serves
  // .md as text/plain, so an iframe just shows the raw source). `raw` flips
  // back to the plain iframe; a fetch failure (cross-origin) does too.
  const [raw, setRaw] = useState(false);
  const [md, setMd] = useState<string | null>(null);
  const [mdError, setMdError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    if (!isMarkdown || raw) return;
    let cancelled = false;
    setMd(null);
    setMdError(null);
    (async () => {
      try {
        const res = await fetch(url, { cache: 'no-store', credentials: 'include' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const text = await res.text();
        if (!cancelled) setMd(renderMarkdown(text, url));
      } catch (err: any) {
        if (!cancelled) setMdError(err?.message || 'Failed to load');
      }
    })();
    return () => { cancelled = true; };
  }, [url, isMarkdown, raw, nonce]);

  const mdRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const fragment = urlFragment(url);
    if (md !== null && fragment && mdRef.current) scrollToFragment(mdRef.current, fragment);
  }, [md]);

  const onMarkdownClick = (e: MouseEvent) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = (e.target as Element | null)?.closest?.('a[href]');
    if (!a) return;
    const href = a.getAttribute('href') || '';
    if (href.startsWith('#')) {
      // The admin routes on location.hash, so the browser must not follow it.
      e.preventDefault();
      if (mdRef.current) scrollToFragment(mdRef.current, decodeFragment(href.slice(1)));
      return;
    }
    const docUrl = a.getAttribute('data-doc-url');
    if (docUrl && followDocLinks) {
      e.preventDefault();
      navigate(docUrl);
    }
  };

  const reload = useCallback(() => {
    if (isMarkdown && !raw) {
      setNonce((n) => n + 1);
      return;
    }
    const iframe = iframeRef.current;
    if (iframe) iframe.src = url;
  }, [url, isMarkdown, raw]);

  const showMarkdown = isMarkdown && !raw && !mdError;

  return (
    <div class="iframe-companion">
      <div class="iframe-companion-toolbar">
        {label ? (
          <span class="iframe-companion-url" title={label}>{label}</span>
        ) : (
          <input
            class="iframe-companion-url iframe-companion-url-input"
            type="text"
            spellcheck={false}
            autocomplete="off"
            ref={inputRef}
            aria-label="URL"
            title="Edit the URL and press Enter to load it"
            value={draft}
            onInput={(e) => setDraft((e.target as HTMLInputElement).value)}
            onFocus={(e) => (e.target as HTMLInputElement).select()}
            onBlur={() => setDraft(url)}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === 'Enter') {
                e.preventDefault();
                navigate((e.target as HTMLInputElement).value);
                (e.target as HTMLInputElement).blur();
              }
            }}
          />
        )}
        {isMarkdown && !mdError && (
          <button
            class="iframe-companion-reload"
            onClick={() => setRaw((r) => !r)}
            title={raw ? 'Render markdown' : 'View raw source'}
          >
            {raw ? '¶' : '‹›'}
          </button>
        )}
        <button
          class="iframe-companion-reload"
          onClick={reload}
          title="Reload"
        >
          {'↻'}
        </button>
        <a
          class="iframe-companion-open"
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          title="Open in new tab"
        >
          {'↗'}
        </a>
      </div>
      {showMarkdown ? (
        md === null
          ? <div class="companion-loading">Loading...</div>
          : <div ref={mdRef} onClick={onMarkdownClick} class="iframe-companion-markdown fv-markdown" dangerouslySetInnerHTML={{ __html: md }} />
      ) : (
        <iframe
          ref={iframeRef}
          src={url}
          class="iframe-companion-frame"
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox"
        />
      )}
    </div>
  );
}
