/**
 * The careers site's stylesheet.
 *
 * One file, no build step, no framework. A candidate opening a job link on a
 * phone on a slow connection should get the page, not a loading spinner over a
 * bundle — and a page with no client code has no API credentials in it to
 * leak. The same reasoning the shared time report already follows.
 *
 * The company's two colours arrive as CSS custom properties and nothing else
 * is customizable by colour, because the palette below is built around them:
 * every surface, border and muted tone is derived so that a company picking an
 * unfortunate blue still gets a readable page. `careersService` has already
 * refused anything that is not a hex literal before it reaches here.
 */

const stylesheet = () => `
:root {
  --font: var(--brand-font, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif);
  --radius: 14px;
  --radius-sm: 9px;
  --maxw: 1080px;
  --shadow: 0 1px 2px rgba(16, 24, 40, .06), 0 8px 24px -12px rgba(16, 24, 40, .18);
}

/* Light is the default and dark is opt-in through the data attribute, so a
   company that chose "light" gets light even on a phone set to dark. */
[data-theme="light"], :root {
  --bg: #f7f8fa;
  --surface: #ffffff;
  --surface-2: #f2f4f7;
  --text: #101828;
  --text-muted: #667085;
  --line: #e4e7ec;
  --line-strong: #d0d5dd;
}

[data-theme="dark"] {
  --bg: #0d1117;
  --surface: #161b22;
  --surface-2: #1c2430;
  --text: #e6edf3;
  --text-muted: #9198a1;
  --line: #262d36;
  --line-strong: #343b45;
}

@media (prefers-color-scheme: dark) {
  [data-theme="auto"] {
    --bg: #0d1117;
    --surface: #161b22;
    --surface-2: #1c2430;
    --text: #e6edf3;
    --text-muted: #9198a1;
    --line: #262d36;
    --line-strong: #343b45;
  }
}

*, *::before, *::after { box-sizing: border-box; }

body {
  margin: 0;
  font-family: var(--font);
  background: var(--bg);
  color: var(--text);
  line-height: 1.6;
  -webkit-font-smoothing: antialiased;
}

/* The page has to work in Arabic as well as English, and the layout is
   logical-property based so that \`dir="rtl"\` is the only change needed. */
[dir="rtl"] body { letter-spacing: 0; }

a { color: var(--brand); text-decoration: none; }
a:hover { text-decoration: underline; }

img { max-width: 100%; display: block; }

.wrap { max-width: var(--maxw); margin: 0 auto; padding: 0 20px; }

/* ── Header ──────────────────────────────────────────────────────────── */

.site-header {
  background: var(--surface);
  border-bottom: 1px solid var(--line);
  position: sticky;
  top: 0;
  z-index: 10;
}
.site-header .wrap {
  display: flex;
  align-items: center;
  gap: 14px;
  min-height: 68px;
}
.brand {
  display: flex;
  align-items: center;
  gap: 12px;
  color: var(--text);
  font-weight: 650;
  font-size: 1.0625rem;
}
.brand:hover { text-decoration: none; }
.brand img { height: 36px; width: auto; border-radius: 8px; }

/* Shown when the logo is missing or stored only in a remote replica. A
   readable monogram beats a broken-image icon. */
.brand .monogram {
  width: 36px; height: 36px;
  border-radius: 9px;
  background: var(--brand);
  color: #fff;
  display: grid; place-items: center;
  font-weight: 700; font-size: 0.9375rem;
  letter-spacing: .02em;
}
.header-link { margin-inline-start: auto; color: var(--text-muted); font-size: .9375rem; }

/* ── Hero ────────────────────────────────────────────────────────────── */

.hero {
  background: var(--surface);
  border-bottom: 1px solid var(--line);
  padding: 56px 0 48px;
}
.hero-cover {
  background-size: cover;
  background-position: center;
  position: relative;
}
/* The overlay is what keeps hero text readable over an arbitrary photo the
   company uploaded — without it, a light cover image makes white text vanish. */
.hero-cover::before {
  content: "";
  position: absolute; inset: 0;
  background: linear-gradient(180deg, rgba(8, 11, 16, .62), rgba(8, 11, 16, .82));
}
.hero-cover .wrap { position: relative; }
.hero-cover h1, .hero-cover .tagline { color: #fff; }

.hero h1 {
  margin: 0 0 10px;
  font-size: clamp(1.9rem, 1.2rem + 2.6vw, 2.85rem);
  line-height: 1.15;
  letter-spacing: -.02em;
  font-weight: 760;
}
.tagline {
  margin: 0;
  font-size: clamp(1rem, .95rem + .35vw, 1.1875rem);
  color: var(--text-muted);
  max-width: 62ch;
}
.hero-meta {
  display: flex; flex-wrap: wrap; gap: 8px;
  margin-top: 22px;
}

/* ── Chips ───────────────────────────────────────────────────────────── */

.chip {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 5px 11px;
  border-radius: 999px;
  background: var(--surface-2);
  border: 1px solid var(--line);
  color: var(--text-muted);
  font-size: .8125rem;
  font-weight: 500;
  white-space: nowrap;
}
.chip.brand-chip {
  background: color-mix(in srgb, var(--brand) 12%, transparent);
  border-color: color-mix(in srgb, var(--brand) 32%, transparent);
  color: var(--brand);
}
.hero-cover .chip {
  background: rgba(255, 255, 255, .14);
  border-color: rgba(255, 255, 255, .26);
  color: #fff;
}

/* ── Sections ────────────────────────────────────────────────────────── */

main { padding: 48px 0 72px; }
section + section { margin-top: 44px; }
section > h2 {
  margin: 0 0 18px;
  font-size: 1.3125rem;
  letter-spacing: -.01em;
  font-weight: 680;
}
.lede { color: var(--text-muted); max-width: 68ch; }
.lede p { margin: 0 0 12px; }

/* ── Job list ────────────────────────────────────────────────────────── */

.jobs { display: grid; gap: 12px; }

.job {
  display: block;
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  padding: 20px 22px;
  color: inherit;
  transition: border-color .15s ease, box-shadow .15s ease, transform .15s ease;
}
.job:hover {
  text-decoration: none;
  border-color: color-mix(in srgb, var(--brand) 45%, var(--line-strong));
  box-shadow: var(--shadow);
  transform: translateY(-1px);
}
.job h3 {
  margin: 0 0 6px;
  font-size: 1.0625rem;
  font-weight: 640;
  letter-spacing: -.005em;
}
.job p { margin: 0 0 14px; color: var(--text-muted); font-size: .9375rem; }
.job .chips { display: flex; flex-wrap: wrap; gap: 7px; }

.empty {
  background: var(--surface);
  border: 1px dashed var(--line-strong);
  border-radius: var(--radius);
  padding: 44px 24px;
  text-align: center;
  color: var(--text-muted);
}

/* ── Perks ───────────────────────────────────────────────────────────── */

.perks {
  list-style: none; margin: 0; padding: 0;
  display: grid; gap: 10px;
  grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));
}
.perks li {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  padding: 13px 15px;
  font-size: .9375rem;
}

/* ── Job detail ──────────────────────────────────────────────────────── */

.back { display: inline-block; margin-bottom: 18px; color: var(--text-muted); font-size: .9375rem; }

.detail { display: grid; gap: 32px; grid-template-columns: minmax(0, 1fr); }
@media (min-width: 900px) {
  .detail { grid-template-columns: minmax(0, 1fr) 340px; align-items: start; }
  .apply-card { position: sticky; top: 92px; }
}

.prose { color: var(--text); }
.prose p { margin: 0 0 14px; }
.prose h3 { margin: 26px 0 10px; font-size: 1.0625rem; font-weight: 650; }
.prose ul { margin: 0 0 18px; padding-inline-start: 20px; }
.prose li { margin-bottom: 7px; }

.apply-card {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  padding: 22px;
  box-shadow: var(--shadow);
}
.apply-card h2 { margin: 0 0 4px; font-size: 1.125rem; font-weight: 680; }
.apply-card .hint { margin: 0 0 18px; color: var(--text-muted); font-size: .875rem; }

/* ── Form ────────────────────────────────────────────────────────────── */

.field { margin-bottom: 15px; }
.field label {
  display: block;
  margin-bottom: 6px;
  font-size: .875rem;
  font-weight: 560;
}
.field .req { color: #d92d20; margin-inline-start: 2px; }
.field .help { display: block; margin-top: 5px; color: var(--text-muted); font-size: .8125rem; }

input[type="text"], input[type="email"], input[type="tel"], input[type="url"],
input[type="number"], input[type="date"], input[type="file"], select, textarea {
  width: 100%;
  padding: 10px 12px;
  font: inherit;
  font-size: .9375rem;
  color: var(--text);
  background: var(--bg);
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm);
}
textarea { min-height: 112px; resize: vertical; }

input:focus-visible, select:focus-visible, textarea:focus-visible, button:focus-visible, a:focus-visible {
  outline: 2px solid var(--brand);
  outline-offset: 2px;
}

/* A 44px target, because most of these forms are filled in on a phone. */
.btn {
  display: inline-flex; align-items: center; justify-content: center;
  width: 100%;
  min-height: 44px;
  padding: 11px 18px;
  font: inherit; font-size: .9375rem; font-weight: 600;
  color: #fff;
  background: var(--brand);
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  cursor: pointer;
}
.btn:hover { filter: brightness(.94); text-decoration: none; }
.btn[disabled] { opacity: .6; cursor: not-allowed; }

.consent { margin-top: 14px; color: var(--text-muted); font-size: .8125rem; }

.notice {
  padding: 13px 15px;
  border-radius: var(--radius-sm);
  font-size: .9375rem;
  margin-bottom: 16px;
}
.notice.ok { background: #ecfdf3; border: 1px solid #abefc6; color: #067647; }
.notice.bad { background: #fef3f2; border: 1px solid #fecdca; color: #b42318; }
[data-theme="dark"] .notice.ok { background: #052e1b; border-color: #085d3a; color: #75e0a7; }
[data-theme="dark"] .notice.bad { background: #3b1211; border-color: #7a271a; color: #fda29b; }

/* ── Status page ─────────────────────────────────────────────────────── */

.status-card {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  padding: 28px;
  max-width: 540px;
  margin: 48px auto;
  box-shadow: var(--shadow);
}
.status-card dl { margin: 20px 0 0; display: grid; gap: 14px; }
.status-card dt { color: var(--text-muted); font-size: .8125rem; margin-bottom: 2px; }
.status-card dd { margin: 0; font-weight: 560; }

/* ── Footer ──────────────────────────────────────────────────────────── */

.site-footer {
  border-top: 1px solid var(--line);
  background: var(--surface);
  padding: 30px 0;
  color: var(--text-muted);
  font-size: .875rem;
}
.site-footer .wrap { display: flex; flex-wrap: wrap; gap: 16px; align-items: center; }
.site-footer .socials { display: flex; gap: 14px; margin-inline-start: auto; }

/* ── Not found ───────────────────────────────────────────────────────── */

.centered {
  min-height: 70vh;
  display: grid; place-items: center;
  text-align: center;
  padding: 24px;
}
.centered h1 { font-size: 1.5rem; margin: 0 0 8px; }
.centered p { color: var(--text-muted); margin: 0; }

@media (prefers-reduced-motion: reduce) {
  * { animation: none !important; transition: none !important; }
}
`;

module.exports = { stylesheet };
