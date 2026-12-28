import { useState } from 'react';
import { defineFunction, Link } from '../../packages/sdk/src/framework.tsx';

function normalizeUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

function LinkView({ initialUrl }: { initialUrl: string }) {
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [urls, setUrls] = useState<string[]>(() => {
    const initial = normalizeUrl(initialUrl);
    return initial ? [initial] : [];
  });

  function addLink(raw: string) {
    const url = normalizeUrl(raw);
    if (!url) return;
    setUrls(prev => [url, ...prev.filter(item => item !== url)]);
    setDraft('');
    setError(null);
  }

  return (
    <div className="function">
      <header className="function-header">
        <strong>LINK</strong>
        <span>Open links in the in-app side-panel browser · ⌘-click opens externally</span>
      </header>
      <main>
        <form
          className="editor"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          onSubmit={e => {
            e.preventDefault();
            addLink(draft);
          }}
        >
          <label>
            URL
            <input
              name="url"
              data-initial-focus
              placeholder="https://example.com"
              value={draft}
              onChange={e => setDraft(e.target.value)}
            />
          </label>
          <div className="actions">
            <button type="submit">Add link</button>
            <span>Click a link to open in the side panel · ⌘-click opens in Chrome</span>
          </div>
        </form>

        {error && <p role="alert" className="error">{error}</p>}

        {urls.length > 0 ? (
          <>
            <h2>Links</h2>
            {urls.map(url => (
              <p key={url} data-nav-item={url}>
                <Link href={url} onError={err => setError(err.message)}>
                  {url}
                </Link>{' '}
                <Link href={url} external onError={err => setError(err.message)} className="muted">
                  (Chrome)
                </Link>
              </p>
            ))}
          </>
        ) : (
          <p className="muted">
            Enter a URL above or launch with a tail such as <code>LINK https://example.com</code>.
          </p>
        )}
      </main>
    </div>
  );
}

export const link = defineFunction({
  mnemonic: 'LINK',
  title: 'In-app browser links',
  prepare({ tail }) {
    return { initialUrl: tail.trim() };
  },
  View: LinkView,
});
