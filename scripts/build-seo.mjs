#!/usr/bin/env node
/**
 * Post-build SEO pass over dist/index.html.
 *
 * The app is client-rendered, so a crawler that does not execute JavaScript sees
 * an empty <div id="root"> — no titles, no platforms, no dates. Google can run
 * JS but does it slowly and unreliably, and the crawlers behind WhatsApp,
 * Telegram, Slack, X and Bing largely do not run it at all. For a site whose
 * entire value is its content, shipping none of it in the HTML is the single
 * biggest thing holding search back, and no domain name compensates for it.
 *
 * So this injects, from the feed that is already on disk at build time:
 *   - a title and description naming the actual week, not just the brand
 *   - the week's releases as real markup inside #root, which React replaces on
 *     mount, so JS and non-JS readers get the same content
 *   - JSON-LD describing the site and the week as an ItemList
 *   - a canonical URL and an OG image
 *
 * Usage: runs automatically as part of `npm run build`.
 *        SITE_URL=https://example.com npm run build   to pin the canonical host.
 */

import { execSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BRAND, HEADLINE, INSTAGRAM_URL } from './brand.mjs';

/** Kept beside the app's own wording in App.tsx — one sentence, two places,
 *  and they have to agree. */
const TAGLINE_LONG =
  "Everything releasing this week — tap any title to see where it's streaming and open it there. Nothing plays on this page.";
import { slugify } from './slug.mjs';
import { inRegion, loadRegistry } from './platform-registry.mjs';
import { onlyGuessed, suppliers, stated } from '../src/lib/platform-claim.mjs';
import { INDIAN_LANGUAGES, estimateCopy, estimateFor, gapPairs, weeksLabel, windowStats } from '../src/lib/ott-estimate.mjs';
import { byDay, dayLabel, phrase } from '../src/lib/changes.mjs';
import { ANALYTICS_TOKEN } from './config.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HTML = resolve(ROOT, 'dist/index.html');
const FEED = resolve(ROOT, 'dist/data/releases.json');
/* The shipped copy, not the source, and for the same reason as the feed: the
   slugs decided below are stamped into it and the app reads them back. */
const CATALOGUE = resolve(ROOT, 'dist/data/catalogue.json');

/**
 * The canonical home of the site.
 *
 * This is now a domain we own, so it is stated rather than derived from the
 * Worker's name and account subdomain. Every canonical, sitemap entry and OG
 * tag points here, and the hosts that used to serve the same content beside it
 * have been switched off rather than left to canonical their way out of
 * trouble: the workers.dev production and preview URLs, a GitHub Pages copy on
 * a personal domain, and www, which now 301s here. Two hosts serving identical
 * content is how a site competes against itself, and a canonical tag is a hint
 * rather than a guarantee.
 *
 * SITE_URL in the environment still wins, for previews and branch deploys.
 */
const SITE_URL = (process.env.SITE_URL ?? 'https://newonott.in').replace(/\/$/, '');

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const esc = (s) =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function formatRange(weekId) {
  const a = new Date(`${weekId}T00:00:00Z`);
  const b = new Date(a.getTime() + 6 * 86_400_000);
  const left = a.getUTCMonth() === b.getUTCMonth()
    ? String(a.getUTCDate())
    : `${a.getUTCDate()} ${MONTHS[a.getUTCMonth()]}`;
  return `${left}–${b.getUTCDate()} ${MONTHS[b.getUTCMonth()]} ${b.getUTCFullYear()}`;
}

/** One date, spelled out. Title tags and descriptions are read by people, and
 *  "2026-09-18" in a search result reads like a database row. */
function formatDate(iso) {
  const d = new Date(`${iso}T00:00:00Z`);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/**
 * Every page below is this file with a different head and body, so anything
 * done to it here reaches all 129 of them.
 *
 * The one edit: Vite stamps `crossorigin` on the stylesheet and the module it
 * emits. Both are same-origin, where the attribute changes nothing — the CORS
 * check does not apply to a request that never leaves the origin. It changes
 * something only when a middlebox puts itself in the path and answers a
 * sub-resource from somewhere else: an inspection proxy that redirects an asset
 * to its own notification host turns a plain request into a cross-origin one,
 * and `crossorigin` is what makes the browser refuse the result rather than
 * follow it. That fails the stylesheet and the bundle together while leaving
 * the page itself alone, which is the shape of the failure reported from a
 * corporate laptop — the prerendered text, unstyled, on white.
 *
 * This is a hypothesis, not a diagnosis: it cannot be reproduced from here, and
 * public/diag.html tests it directly on the machine that has the problem.
 * Dropping the attribute is worth doing either way, because on this site it
 * buys nothing. It exists so a browser can report full error detail for
 * cross-origin scripts and so SRI can be checked; there is no SRI here and no
 * cross-origin script.
 */
const html = (await readFile(HTML, 'utf8')).replace(
  /(<(?:script|link)\b[^>]*?)\s+crossorigin(?:="[^"]*")?/g,
  '$1',
);
/*
 * The template has to be Vite's output, not this script's.
 *
 * Every page below is `html` with its own head and its own body swapped into
 * an empty `<div id="root"></div>` — and dist/index.html is both the template
 * this reads and the home page it writes. Run twice without a rebuild in
 * between and the second run finds a root that is already full, the body swap
 * silently matches nothing, and 269 title pages go out wearing the right head
 * over the home page's content. Nothing fails; the pages just quietly stop
 * being about their film, which cost an hour of debugging a page that was
 * fine in CI. Rebuild first.
 */
if (!html.includes('<div id="root"></div>')) {
  console.error('dist/index.html has already been through this script. Run `npm run build`.');
  process.exit(1);
}

const feed = JSON.parse(await readFile(FEED, 'utf8'));

/**
 * Human names, not ids. "Netflix" and "Hindi" are what people actually search
 * for; "netflix" and "hi" are internal keys and carry no search value at all.
 * Both tables are read from the app's own source so they cannot drift.
 */
const registry = await readFile(resolve(ROOT, 'src/data/platforms.ts'), 'utf8');
const platformName = new Map(
  [...registry.matchAll(/\{\s*id:\s*'([^']+)',\s*name:\s*'([^']+)'/g)].map(([, id, name]) => [id, name]),
);
const languageName = new Map(
  [...(registry.match(/LANGUAGES[^{]*\{([\s\S]*?)\n\};/) ?? ['', ''])[1].matchAll(/(\w+):\s*'([^']+)'/g)].map(
    ([, code, name]) => [code, name],
  ),
);
/** The full rows, not just names: the per-platform pages need to know which
 *  regions a platform serves so an India page never links to a US-only one. */
const PLATFORM_REGISTRY = await loadRegistry();
const PLATFORM_ROWS = [
  ...registry.matchAll(/\{\s*id:\s*'([^']+)',\s*name:\s*'([^']+)'[\s\S]*?regions:\s*\[([^\]]*)\]/g),
].map(([, id, name, regions]) => ({
  id,
  name,
  regions: regions.split(',').map((x) => x.trim().replace(/'/g, '')).filter(Boolean),
}));

/**
 * Where a platform actually is, for the WatchAction target.
 *
 * A watch action pointing at this site would be a circular claim — "watch it
 * here" about a page that only tells you where to watch it. It has to name the
 * service's own destination or say nothing, so a platform without a homeUrl
 * (cinemas, which is not a service) simply contributes no action.
 */
const PLATFORM_HOME = new Map(
  [...registry.matchAll(/\{\s*id:\s*'([^']+)'[\s\S]*?homeUrl:\s*'([^']+)'/g)].map(
    ([, id, url]) => [id, url],
  ),
);
const platformHome = (id) => PLATFORM_HOME.get(id);

/**
 * Language collections (src/data/collections.ts) — groups people search for as
 * one thing. Parsed rather than duplicated so adding a row there is the whole
 * job of adding a page.
 */
const collectionSrc = await readFile(resolve(ROOT, 'src/data/collections.ts'), 'utf8');

/**
 * Read one field out of a collection literal.
 *
 * String scanning rather than a composed RegExp: the first attempt built
 * patterns with new RegExp and the escaping did not survive, which failed the
 * build loudly — the right outcome, and avoidable. Fields are found at their
 * own indentation so a word inside the comment above one cannot be mistaken
 * for the field itself.
 */
const fieldAt = (block, name) => {
  const i = block.indexOf(`\n    ${name}:`);
  return i === -1 ? -1 : i + name.length + 6;
};
const strField = (block, name) => {
  const i = fieldAt(block, name);
  if (i === -1) return undefined;
  const q = block.indexOf("'", i);
  if (q === -1) return undefined;
  let out = '';
  for (let j = q + 1; j < block.length; j++) {
    if (block[j] === '\\') { out += block[++j]; continue; }
    if (block[j] === "'") break;
    out += block[j];
  }
  return out;
};
const arrayField = (block, name) => {
  const i = fieldAt(block, name);
  if (i === -1) return undefined;
  const open = block.indexOf('[', i);
  const close = block.indexOf(']', open);
  if (open === -1 || close === -1) return undefined;
  return block.slice(open + 1, close).split(',').map((x) => x.trim().replace(/'/g, '')).filter(Boolean);
};

const COLLECTIONS = collectionSrc
  .split(/\n  \{\n/)
  .slice(1)
  .map((block) => '\n' + block.split(/\n  \},/)[0])
  .filter((block) => block.includes('slug:'))
  .map((block) => ({
    slug: strField(block, 'slug'),
    label: strField(block, 'label'),
    chip: strField(block, 'chip'),
    title: strField(block, 'title'),
    description: strField(block, 'description'),
    languages: arrayField(block, 'languages'),
    kinds: arrayField(block, 'kinds'),
    genres: arrayField(block, 'genres'),
  }));

if (!COLLECTIONS.length) throw new Error('No collections parsed from src/data/collections.ts');
for (const c of COLLECTIONS) {
  if (!c.slug || !c.label || !c.chip || !c.title || !c.description) {
    throw new Error(`Collection "${c.slug ?? '(unnamed)'}" is missing a field its page needs.`);
  }
  if (!c.languages && !c.kinds && !c.genres) {
    throw new Error(`Collection "${c.slug}" selects nothing — it would list the entire feed.`);
  }
}

/** Membership, mirroring inCollection() in src/data/collections.ts: every
 *  dimension that is set must match, any value within one. */
const inCollection = (c, r) => {
  if (c.languages && !(r.languages ?? []).some((l) => c.languages.includes(l))) return false;
  if (c.kinds && !c.kinds.includes(r.kind)) return false;
  if (c.genres && !(r.genres ?? []).some((g) => c.genres.includes(g))) return false;
  return true;
};

const KIND = { film: 'Film', series: 'Series', documentary: 'Documentary', reality: 'Reality', anime: 'Anime', special: 'Special' };
const pname = (id) => platformName.get(id) ?? id;
const lname = (code) => languageName.get(code) ?? code.toUpperCase();

// The week a visitor actually lands on: today's if stocked, else the nearest.
const DAY = 86_400_000;
const now = new Date();
const base = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
const currentWeek = new Date(base.getTime() - ((base.getUTCDay() + 2) % 7) * DAY)
  .toISOString()
  .slice(0, 10);

const stocked = feed.weeks.filter((w) => w.releases.length);
const week =
  stocked.find((w) => w.id === currentWeek) ??
  stocked.reduce(
    (best, w) =>
      Math.abs(Date.parse(w.id) - Date.parse(currentWeek)) <
      Math.abs(Date.parse(best.id) - Date.parse(currentWeek))
        ? w
        : best,
    stocked[0],
  );

if (!week) {
  console.log('No stocked week in the feed — leaving the HTML unchanged.');
  process.exit(0);
}

const range = formatRange(week.id);
const rows = week.releases.filter((r) => r.regions.includes('IN'));
const platforms = [...new Set(rows.flatMap((r) => r.platforms))];

// The brand is now the search term, so it leads instead of trailing: "New on
// OTT this week" is the query people type, and repeating "OTT" to append the
// brand — as the old "… — OTT & theatres | New on OTT" did — spends characters
// Google truncates on a word already in the sentence.
const title = `${BRAND} this week (${range}) — every platform, plus cinemas`;
/* Services only. `theatres` is a platform in the registry and reads as one in
   a list, so this printed "…on Netflix, Prime Video, In cinemas and more, plus
   cinemas" — cinemas named twice in one sentence. */
const topPlatforms = [...new Set(rows.flatMap((r) => r.platforms))]
  .filter((id) => id !== 'theatres')
  .map(pname)
  .slice(0, 5);
/**
 * Says where to watch, not just what is out.
 *
 * This described "N releases across M platforms" and stopped there, which
 * reads as a place that carries the releases. A reader wrote in unsure
 * whether she could watch things here — and this line is what shows in a
 * Google result, so it is where the misunderstanding starts for anyone who
 * arrives from search.
 */
/*
 * Trimmed to what a result actually shows.
 *
 * This ran to 248 characters. Google displays around 155 and cuts the rest,
 * so a third of it — "See which platform each one is on and open it there.
 * Updated twice a week. No login." — was written for a reader who never saw
 * it, and the sentence that answered "can I watch things here" was in the
 * half that got cut. What survives now leads with the week, names the
 * platforms, and says what the site does, inside the budget.
 */
const description =
  `${BRAND}: every new film, series and show out this week in India — ${range}. ` +
  `${rows.length} releases on ${topPlatforms.slice(0, 3).join(', ')} and more, plus cinemas.`;

// --- what every page is built from ------------------------------------------

/**
 * Rows grouped into <section>s, which is the whole of the crawlable content.
 *
 * The homepage and the week pages group by platform ("what is on Netflix this
 * week"); the platform and language pages group by week ("what has Netflix had
 * lately"). Same rows, different question, which is the point — pages that
 * merely reshuffle the same list are the thin programmatic content Google
 * demotes, and each of these answers something the others do not.
 */
function sectionsBy(rows, key) {
  const groups = new Map();
  for (const r of rows) {
    for (const g of key(r)) {
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(r);
    }
  }
  return groups;
}

const rowMarkup = (r) =>
  `<li>${r.slug ? `<a href="/ott-release-date/${r.slug}">${esc(r.title)}</a>` : esc(r.title)}` +
  ` — ${esc(KIND[r.kind] ?? r.kind)}` +
  `${r.languages?.length ? ` · ${esc(r.languages.map(lname).join(', '))}` : ''}` +
  `${r.genres?.length ? ` · ${esc(r.genres.slice(0, 2).join(', '))}` : ''}</li>`;

const sectionMarkup = (groups, heading) =>
  [...groups.entries()]
    .map(([g, list]) => `<section><h2>${esc(heading(g))}</h2><ul>${list.map(rowMarkup).join('')}</ul></section>`)
    .join('');

/**
 * The same links the app renders (components/BrowseLinks.tsx), with the same
 * labels.
 *
 * A page nothing links to is invisible to a crawler no matter what the sitemap
 * claims, and these are the only route between them. Present before React
 * mounts, and carrying *identical* text — markup shown to a crawler that a
 * person never sees is cloaking, and an early version of this drifted: the
 * prerender said "In cinemas" where the component said "New on In Theatres".
 */
const SITE_PAGES = [
  ['/news', 'OTT news'],
  ['/about', 'About'],
  ['/editorial-policy', 'Editorial policy'],
  ['/contact', 'Contact'],
];

function browseMarkup(pages) {
  const row = (label, list) =>
    `<div><h2>${esc(label)}</h2><div>` +
    list.map((pg) => `<a href="/${pg.path}">${esc(pg.linkText)}</a>`).join(' ') +
    `</div></div>`;
  return (
    `<nav class="browse">` +
    (mostSearched.length
      ? `<div><h2>Most searched OTT release dates</h2><div>` +
        mostSearched.map((t) => `<a href="/ott-release-date/${esc(t.slug)}">${esc(t.title)}</a>`).join(' ') +
        `</div></div>`
      : '') +
    /*
     * The lens row, which was missing and took /streaming with it.
     *
     * Found while fixing the orphaned title pages: /streaming was unreachable
     * from anywhere on the site by a followable link, for the same reason and
     * with less excuse. Every other group has a row here; `lens` never got
     * one, so the page holding the entire back catalogue — 664 titles, the
     * second-largest thing the site publishes — was in the sitemap and
     * nowhere else. Its sibling /upcoming only escaped because it is filed
     * under `month` and rides the Months row.
     *
     * First, because it is a destination rather than a filter.
     */
    row('Browse', pages.filter((p) => p.group === 'lens')) +
    row('Collections', pages.filter((p) => p.group === 'collection')) +
    row('Platforms', pages.filter((p) => p.group === 'platform')) +
    row('Languages', pages.filter((p) => p.group === 'language')) +
    row('Months', pages.filter((p) => p.group === 'month')) +
    row('Weeks', pages.filter((p) => p.group === 'week')) +
    /* The standalone pages (scripts/build-static.mjs): news, and who runs the
       site. Linked from every page — a publisher nobody can find from the
       pages it publishes is the trust problem those pages exist to fix. */
    `<div><h2>${esc(BRAND)}</h2><div>` +
    SITE_PAGES.map(([href, label]) => `<a href="${href}">${esc(label)}</a>`).join(' ') +
    `</div></div>` +
    `</nav>`
  );
}

const buildSha =
  process.env.WORKERS_CI_COMMIT_SHA ??
  process.env.CF_PAGES_COMMIT_SHA ??
  process.env.GITHUB_SHA ??
  (() => {
    try {
      return execSync('git rev-parse HEAD', { stdio: ['ignore', 'pipe', 'ignore'] })
        .toString()
        .trim();
    } catch {
      return 'unknown';
    }
  })();

const buildMeta =
  `    <meta name="build-commit" content="${esc(buildSha.slice(0, 12))}" />\n` +
  `    <meta name="build-time" content="${new Date().toISOString()}" />\n`;

/**
 * Cloudflare Web Analytics, when a token is configured. Injected at build time
 * rather than by the app so it keeps its `defer` and does not wait on React —
 * a beacon that only fires after hydration misses the visitors who bounce,
 * which are exactly the ones worth counting.
 */
const analytics = ANALYTICS_TOKEN
  ? `    <script defer src="https://static.cloudflareinsights.com/beacon.min.js" data-cf-beacon='{"token":"${ANALYTICS_TOKEN}"}'></script>\n`
  : '';

/**
 * Enough styling that the pre-hydration paint reads as the page loading.
 *
 * The background and the font are here for a narrower reason than the rest: if
 * the stylesheet is the thing that failed, this is all there is. Grey text at
 * #8d94a4 was written against the app's near-black background, and on the white
 * a bare document defaults to it is close to unreadable — the state reported
 * from a locked-down laptop, where it read as a broken site rather than a
 * blocked one.
 *
 * It goes on `html`, not `body`, on purpose. This block sits after the
 * stylesheet in the head, so a `body` rule here would win over app.css and
 * paint over the real background on every normal load. A background on `html`
 * shows only where `body` has none — which is precisely the case where the
 * stylesheet never arrived.
 */
const FALLBACK_CSS = `    <style>
      html { background: #06070a; }
      .seo-fallback { max-width: 1180px; margin: 0 auto; padding: 32px 20px; color: #8d94a4;
        font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif; }
      .seo-fallback h1 { color: #f2f4f9; font-size: 28px; margin: 0 0 4px; }
      .seo-fallback h2 { color: #b6bdcc; font-size: 15px; margin: 24px 0 6px; }
      .seo-fallback ul { margin: 0; padding-left: 18px; line-height: 1.7; }
      /* Reported slow: /streaming carries 2,500+ links here, and a mid-range
         phone spent ~0.8s laying them out before the app could start — for a
         list the app replaces a moment later. Off-screen sections are skipped
         by layout until scrolled to; the text stays in the page for crawlers. */
      .seo-fallback > section, .seo-fallback .browse { content-visibility: auto; contain-intrinsic-size: auto 600px; }
      .seo-fallback a { color: #b6bdcc; text-decoration: none; }
      .crumbs { font-size: 12px; color: #6a7080; margin-bottom: 10px; }
      .crumbs a { color: #6a7080; }
      /* Scoped to the fallback. Written as bare .browse, these also matched the
         app's own browse links (same class) and out-ranked its stylesheet: the
         pills lost their centring, the labels their column. Reported from an
         iPad as "formatting looks off". */
      .seo-fallback .browse { margin-top: 28px; padding-top: 20px; border-top: 1px solid #ffffff14; }
      .seo-fallback .browse > div { display: flex; align-items: baseline; gap: 14px; margin-bottom: 12px; flex-wrap: wrap; }
      .seo-fallback .browse h2 { flex: none; width: 78px; margin: 0; font-size: 10.5px; letter-spacing: .12em; text-transform: uppercase; }
      .seo-fallback .browse a { display: inline-block; padding: 4px 11px; margin: 0 2px 4px 0; border: 1px solid #ffffff14; border-radius: 999px; font-size: 12px; }
    </style>
`;

/**
 * Turn one page definition into a file.
 *
 * Every page is the same built bundle with a different head and a different
 * prerendered body — no router, no server. Cloudflare serves /netflix from
 * dist/netflix/index.html, and the app reads the path on mount (lib/route.ts)
 * so what renders matches what the page promised.
 */
/**
 * One title, as the thing it is, for a crawler.
 *
 * Search Console showed the whole site's demand arriving as "which OTT is
 * <film> on", and a page answering that is far more useful to Google when the
 * film is a named entity with a cast, a runtime and a place to watch it than
 * when it is a description string inside a list. Every field here is one the
 * page already prints, so the markup and the visible page cannot disagree —
 * which is both the honest arrangement and the one Google's guidelines ask for.
 *
 * `potentialAction` is the part that matters for the query. It says, in the
 * vocabulary Google reads for watch intent, that this title can be watched on
 * this service in India — the machine-readable form of the sentence the page
 * leads with.
 */
/**
 * The score, but only where the page itself will vouch for it.
 *
 * This is the field that puts stars in a search result, and stars are worth
 * more than a position: a page that moves from tenth to ninth gains little
 * where a page that gains a rating gains clicks. So it is worth having, and
 * worth being careful with, because the two easy ways to add it are both
 * dishonest.
 *
 * The first is presenting it as ours. It is not ours — it is TMDB's crowd, and
 * the page says so in its own tooltip, "because a number with no provenance
 * invites the reader to assume the wrong one". So the markup names the source
 * too. Google's guidelines ask for the same thing for the same reason.
 *
 * The second is emitting it for every title. The site already decided which
 * scores it believes: below fifty votes a score renders grey, because "TMDB's
 * crowd is small enough that a handful of votes is noise", and above 9.5
 * nothing renders at all, because no film sits above the best-reviewed film
 * ever made. A machine-readable claim that ignores both would have this page
 * asserting as fact the very number it is visually hedging — which breaks the
 * rule the node above is built on, that the markup and the visible page cannot
 * disagree. Worse, it would be arguing with itself in the one place a reader
 * cannot see and a crawler can.
 *
 * The thresholds are restated rather than imported because src/lib/score.ts is
 * TypeScript and this is a build script; the eval gate asserts they still
 * match, so a drift fails rather than quietly re-enabling the greyed scores.
 */
const TMDB_MIN_VOTES = 50;
const MAX_CREDIBLE = 9.5;

/**
 * The score a title page prints, by the app's rule (src/lib/score.ts): IMDb
 * where it has 1,000+ votes, else TMDB where it has 50+, else nothing. This
 * line printed TMDB's raw average whatever stood behind it, so Ramayana's
 * page said "Rating: 6.6" off eight votes in its opening week.
 */
function shownScore(r) {
  if (r.imdbRating != null && r.imdbVotes != null && r.imdbVotes >= 1000 && r.imdbRating <= MAX_CREDIBLE) {
    return `${r.imdbRating.toFixed(1)} on IMDb`;
  }
  if (r.rating == null || r.rating > MAX_CREDIBLE) return null;
  if (r.votes != null && r.votes < TMDB_MIN_VOTES) return null;
  return `${r.rating.toFixed(1)} on TMDB`;
}

function aggregateRatingFor(r) {
  if (r.rating == null || r.votes == null) return {};
  if (r.votes < TMDB_MIN_VOTES || r.rating > MAX_CREDIBLE) return {};
  return {
    aggregateRating: {
      '@type': 'AggregateRating',
      ratingValue: r.rating,
      ratingCount: r.votes,
      bestRating: 10,
      worstRating: 0,
      author: { '@type': 'Organization', name: 'The Movie Database' },
    },
  };
}

/**
 * Which board a title page hangs under.
 *
 * Decided once because it was decided twice. The JSON-LD trail was fixed when
 * streaming-only titles got pages — it had hardcoded /theatres, "which was
 * right while every title page was a cinema listing and became a claim the
 * page does not keep" — and the crumb trail a reader actually sees kept the
 * hardcoded version. Gajab Raat, a Netflix film, was rendered as "New on OTT ›
 * In cinemas › Gajab Raat" above a sentence saying it was streaming on
 * Netflix, and the structured data on the same page said Streaming. One rule,
 * two copies, one of them fixed: the shape of fault this file keeps repeating.
 */
const titleLens = (page) => {
  const platforms = page.rows?.[0]?.platforms ?? [];
  if (platforms.includes('theatres')) return { name: 'In cinemas', href: '/theatres' };
  /* The service, not the word "streaming", because this trail is rendered
     twice: once here for the crawler and the first paint, and again by
     components/ReleaseDatePage when React mounts over it. That one links the
     platform page, so anything else here is a crumb that changes under the
     reader a second after they arrive. */
  /* Only a platform that has a page. Tata Play carries fewer titles than
     MIN_PAGE_ROWS, so /tataplay is not published, and linking it put a dead
     internal link on every Tata Play title — caught by the grader on the
     first build after this changed, which is the gate earning its keep. */
  const service = platforms.find(
    (p) => p !== 'theatres' && platformsPresent.some((x) => x.id === p),
  );
  return service
    ? { name: pname(service), href: `/${service}` }
    : { name: 'Streaming', href: '/streaming' };
};

function movieNode(r, canonical) {
  /* A WatchAction says "you can watch this here, now". A row dated in the
     future cannot support that, whatever its platform list says — so the
     offer waits for the date, the same way the lede does. The prose states
     the tense; the structured data used to ignore it. */
  const streamingOn =
    r.releaseDate > TODAY ? [] : (r.platforms ?? []).filter((p) => p !== 'theatres');
  return {
    '@type': r.kind === 'series' || r.kind === 'anime' ? 'TVSeries' : 'Movie',
    '@id': `${canonical}#title`,
    name: r.title,
    url: canonical,
    datePublished: r.releaseDate,
    /* Google's Movie fields name dateCreated as recommended; the release date
       is the closest truthful value this site has. */
    dateCreated: r.releaseDate,
    ...(r.synopsis ? { description: r.synopsis } : {}),
    ...(r.posterUrl ? { image: r.posterUrl } : {}),
    ...(r.genres?.length ? { genre: r.genres } : {}),
    ...(r.languages?.length ? { inLanguage: r.languages } : {}),
    ...(r.certification ? { contentRating: r.certification } : {}),
    // ISO 8601, which is the only duration format schema.org accepts.
    ...(r.runtimeMinutes ? { duration: `PT${r.runtimeMinutes}M` } : {}),
    ...(r.cast?.length
      ? { actor: r.cast.map((name) => ({ '@type': 'Person', name })) }
      : {}),
    ...(r.director ? { director: { '@type': 'Person', name: r.director } } : {}),
    ...aggregateRatingFor(r),
    /* No `trailer` VideoObject. Google validates any VideoObject against its
       video rules — thumbnailUrl and uploadDate required — and this site has
       no truthful upload date for a YouTube trailer. A half-filled one only
       earns "has issues" in URL Inspection (13 Nov); the trailer stays on
       the page, linked, where a reader uses it. */
    ...(streamingOn.length
      ? {
          potentialAction: streamingOn.filter(platformHome).map((id) => ({
            '@type': 'WatchAction',
            target: platformHome(id),
            expectsAcceptanceOf: {
              '@type': 'Offer',
              category: 'subscription',
              availableDeliveryMethod: 'http://schema.org/OnDemand',
              eligibleRegion: { '@type': 'Country', name: 'IN' },
            },
          })),
        }
      : {}),
  };
}

/**
 * The brand, on every title and every description.
 *
 * Asked for directly, and the audit backed it: the name was in 3 of 355 title
 * tags and 0 of 355 descriptions. "New on OTT" is the site's own name and the
 * query someone types when they are looking for it by name — a result that
 * never says it cannot win that search, and a reader who saw the site last
 * week has nothing to recognise in the listing.
 *
 * Applied here rather than in the eight places titles are written, because the
 * ninth page type will be added by someone who does not know this rule exists.
 * scripts/eval.mjs now fails a build where any page is missing it.
 *
 * Only where it is not already there, and never twice: the homepage leads with
 * the brand and "New on OTT this week … | New on OTT" would spend the budget
 * saying it again. `/theatres` already ends with it.
 */
const withBrand = (s) => (s.includes(BRAND) ? s : `${s} | ${BRAND}`);

/**
 * The same for a description, where the budget is real and the limit is
 * different from the title's.
 *
 * Google shows about 155 characters and drops the rest, so a sentence past
 * that is written for nobody. Where the brand will not fit, the description is
 * already long enough to have said something — the title carries the name and
 * this leaves the prose alone rather than truncating a sentence mid-word to
 * make room. Nothing here is padded to reach a length; short is fine.
 */
const DESC_BUDGET = 158;
const brandDescription = (s) => {
  if (s.includes(BRAND)) return s;
  /* Just the name. The first version appended "— New on OTT, updated every
     Friday", which on the collection pages produced "…updated daily. —
     New on OTT, updated daily." A description that repeats its own
     clause reads as generated, which is the one impression a snippet cannot
     afford. */
  const suffix = ` | ${BRAND}`;
  if (s.length + suffix.length <= DESC_BUDGET) return s + suffix;

  /*
   * Over budget: make room, rather than drop the name.
   *
   * This used to return the description unchanged, which meant the brand went
   * on "where it fits" — while the gate next door asserted it was always
   * there. Two rules that cannot both hold, waiting for a description to grow
   * past the line. On 22 September /upcoming did: its text ends with the next
   * title to arrive, a longer film name pushed it over, the suffix was
   * silently dropped, and the gate failed the whole publish over it. A perfect
   * calendar went unpublished for a day because of a seven-character overrun.
   *
   * A generator that sometimes obeys a rule is worse than one that never does,
   * because only the first kind fails at random and only on the days the data
   * happens to be long. This one always obeys: the sentence is cut back to
   * leave room and the name goes on. The description is the thing with slack
   * in it; the invariant is not.
   */
  /* Less one for the full stop this puts back. */
  const room = DESC_BUDGET - suffix.length - 1;
  const cut = s.slice(0, room);
  /* Prefer a clean break — a description ending mid-clause reads as broken in
     a way a slightly shorter one does not — but only where that still leaves
     most of the text, rather than amputating it to four words for a suffix. */
  const stop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf(' — '), cut.lastIndexOf(', '));
  const body = stop > room * 0.6 ? cut.slice(0, stop) : cut.replace(/\s+\S*$/, '');
  return `${body.replace(/[\s.,—|]+$/, '')}.${suffix}`;
};

async function renderPage(page, pages) {
  const canonical = `${SITE_URL}/${page.path}`;
  const title = withBrand(page.title);
  const description = brandDescription(page.description);

  const jsonLd = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'WebSite',
        name: BRAND,
        url: `${SITE_URL}/`,
        description: 'Every new release, every platform, one page.',
        sameAs: [INSTAGRAM_URL],
        /**
         * The site's own search, described.
         *
         * One caveat worth recording rather than discovering later: this does
         * not put a search box in a Google result any more. Google retired the
         * sitelinks searchbox in 2024 and ignores the markup for that purpose.
         * It stays because it is true, because it is part of how the site
         * describes itself to anything reading the graph, and because Bing and
         * other consumers still read it — not because it will draw a box.
         *
         * The target is a URL that works. /search is not a route this site
         * defines, but every unrouted path falls through to the app and the
         * query is read from ?q= whatever the path is, so /search?q=mirzapur
         * lands on the results for Mirzapur. Verified in a browser, and
         * scripts/eval.mjs now asserts it, because a structured-data promise
         * pointing at a dead URL is worse than no promise.
         */
        potentialAction: {
          '@type': 'SearchAction',
          target: {
            '@type': 'EntryPoint',
            urlTemplate: `${SITE_URL}/search?q={search_term_string}`,
          },
          'query-input': 'required name=search_term_string',
        },
      },
      // Breadcrumbs on the child pages only. A crumb trail on the homepage is
      // a trail of one, which tells a crawler nothing it did not have.
      ...(page.path
        ? [
            {
              '@type': 'BreadcrumbList',
              /**
               * The same trail the page renders. A title page goes through
               * /theatres because that is the link it shows; structured data
               * describing a route the reader cannot take is a claim the page
               * does not keep.
               */
              itemListElement: [
                { '@type': 'ListItem', position: 1, name: BRAND, item: `${SITE_URL}/` },
                ...(page.group === 'title'
                  ? [
                      /* The trail the page actually renders. It hardcoded
                         /theatres, which was right while every title page was a
                         cinema listing and became a claim the page does not keep
                         the day streaming-only titles got pages. */
                      {
                        '@type': 'ListItem',
                        position: 2,
                        name: titleLens(page).name,
                        item: `${SITE_URL}${titleLens(page).href}`,
                      },
                    ]
                  : []),
                {
                  '@type': 'ListItem',
                  position: page.group === 'title' ? 3 : 2,
                  name: page.crumb,
                  item: canonical,
                },
              ],
            },
          ]
        : []),
      /**
       * A page about one film describes the film, not a list containing it.
       *
       * Every page emitted an ItemList, which is right for /theatres and the
       * week pages and wrong for a title page: the entity a crawler should come
       * away with is the Movie, and burying it one level inside a list of one
       * asks Google to guess that. So a title page emits the work itself, with
       * everything the page already knows about it.
       *
       * Deliberately absent: aggregateRating. The data carries a TMDB score and
       * it would render stars in the result, which is exactly why it is
       * tempting — and Google's review-snippet policy requires ratings a site
       * collected itself. Publishing somebody else's score as this site's
       * aggregate is the kind of thing that earns a manual action, and a manual
       * action costs more than the stars are worth. The rating stays visible on
       * the page, where it is attributed, and out of the markup, where it would
       * not be.
       */
      ...(page.group === 'title' && page.rows[0]
        ? [movieNode(page.rows[0], canonical)]
        : []),
      /*
       * The list, in Google's "summary page" shape: each entry is a position
       * and the URL of the title's own page, which carries the full Movie
       * markup itself. It used to inline a Movie per entry with no URL —
       * the all-in-one shape, which Google's carousel guide asks to carry a
       * url on every item — and it rode on title pages too, as a one-item
       * list repeating the Movie node above it. URL Inspection flagged
       * enhancement issues on /ott-release-date/jailer-2 (13 Nov).
       *
       * Title pages have no list now; list pages link only titles that have
       * a page, so no entry points nowhere.
       */
      ...(() => {
        if (page.group === 'title') return [];
        const linked = page.rows.filter((r) => r.slug).slice(0, 50);
        if (!linked.length) return [];
        return [
          {
            '@type': 'ItemList',
            name: page.h1,
            numberOfItems: linked.length,
            itemListElement: linked.map((r, i) => ({
              '@type': 'ListItem',
              position: i + 1,
              url: `${SITE_URL}/ott-release-date/${r.slug}`,
            })),
          },
        ];
      })(),
    ],
  };

  /*
   * The data the app fetches on this page, asked for by the HTML itself.
   *
   * Reported: "Now streaming page is taking lot of time to load". The app
   * asked for its data only once its own script had downloaded and run, so on
   * a phone the files queued one behind another: script, then feed, then the
   * 750 KB catalogue — about a second of grey placeholders on every tab tap.
   * A preload starts each download alongside the script instead. The URLs and
   * CORS mode match the app's own fetch() calls exactly, or the browser would
   * download everything twice. The catalogue only on the page that shows it.
   */
  const preload = (href) => `    <link rel="preload" href="/data/${href}" as="fetch" crossorigin="anonymous" />\n`;
  const head =
    preload('releases.json') +
    preload('logos.json') +
    (page.path === 'streaming' ? preload('browse.json') : '') +
    `    <link rel="canonical" href="${canonical}" />\n` +
    /* The feed has existed at /changes.xml the whole time and nothing pointed
       at it, so no reader, aggregator or crawler could find it except by
       guessing the filename. One line makes it discoverable from every page,
       which is the whole job of this link type. */
    `    <link rel="alternate" type="application/rss+xml" title="${esc(BRAND)} — what changed" href="${SITE_URL}/changes.xml" />\n` +
    `    <meta property="og:url" content="${canonical}" />\n` +
    `    <meta property="og:site_name" content="${esc(BRAND)}" />\n` +
    `    <meta property="og:image" content="${SITE_URL}/og.png" />\n` +
    `    <meta property="og:image:width" content="1200" />\n` +
    `    <meta property="og:image:height" content="630" />\n` +
    `    <meta name="twitter:image" content="${SITE_URL}/og.png" />\n` +
    FALLBACK_CSS +
    `    <script type="application/ld+json">${JSON.stringify(jsonLd)}</script>\n` +
    /**
     * The title's own row, carried in the page.
     *
     * A title page outlives the eight-week feed the app loads, so once its week
     * rolls off, the app looks the slug up, finds nothing and renders "we don't
     * have that title any more" — under prerendered markup that has the whole
     * film on it. A crawler would see the page and a visitor would see the
     * apology.
     *
     * Embedding beats fetching an archive file: no second request, no waterfall
     * before the page can render, and it stays one small object per page however
     * large the archive grows. `<` is escaped so a synopsis containing "</script>"
     * cannot close this tag early.
     */
    (page.embed
      ? `    <script type="application/json" id="title-data">${JSON.stringify(page.embed).replace(/</g, '\\u003c')}</script>\n`
      : '') +
    buildMeta +
    analytics;

  /**
   * React replaces this on mount, but on a slow connection it is on screen for
   * a moment first — so it gets enough styling to read as the page loading
   * rather than a broken one. Deliberately visible, not hidden: text a crawler
   * can see and a visitor cannot is cloaking, and the honest version is what
   * ranks.
   */
  /** The crumb trail, rendered before React mounts and matching what the app
   *  shows. Also the home link every sub-page was missing: the wordmark was a
   *  <span>, so 80 of 81 pages had no way back at all. */
  const crumbs = page.path
    ? `<nav class="crumbs"><a href="/">${esc(BRAND)}</a> › ` +
      (page.group === 'title'
        ? `<a href="${titleLens(page).href}">${esc(titleLens(page).name)}</a> › `
        : '') +
      `<span>${esc(page.crumb)}</span></nav>`
    : '';

  const prerendered =
    `<main class="seo-fallback">${crumbs}<h1>${esc(page.h1)}</h1>` +
    `<p>${esc(page.lede)}</p>` +
    /* The same sentence the app shows under the week bar, so the
       pre-hydration paint and a crawler both get it. */
    (page.path ? '' : `<p>${esc(TAGLINE_LONG)}</p>`) +
    (page.facts ?? '') +
    page.body +
    browseMarkup(pages) +
    `</main>`;

  const out = html
    .replace(/<title>[\s\S]*?<\/title>/, `<title>${esc(title)}</title>`)
    .replace(/<meta\s+name="description"[\s\S]*?\/>/, `<meta name="description" content="${esc(description)}" />`)
    .replace(/<meta\s+property="og:title"[\s\S]*?\/>/, `<meta property="og:title" content="${esc(title)}" />`)
    .replace(/<meta\s+property="og:description"[\s\S]*?\/>/, `<meta property="og:description" content="${esc(description)}" />`)
    /* A page the build keeps for readers but does not offer to Google. `follow`
       so the links on it still count for the pages it points at. */
    .replace(/<meta\s+name="robots"[\s\S]*?\/>/, page.index === false
      ? '<meta name="robots" content="noindex, follow" />'
      : (m) => m)
    .replace('</head>', `${head}  </head>`)
    .replace('<div id="root"></div>', `<div id="root">${prerendered}</div>`);

  const dir = page.path ? resolve(ROOT, 'dist', page.path) : resolve(ROOT, 'dist');
  await mkdir(dir, { recursive: true });
  await writeFile(resolve(dir, 'index.html'), out);
}

/**
 * The facts a page leads with, in the prerendered copy too.
 *
 * The component renders these for a reader (components/PageIntro.tsx); a
 * crawler has to see them as well, or the twenty-four documents it compares
 * differ only by which rows they list — which is the thin-page problem the
 * pages were built to escape.
 */
const STRONG_VOTES = 50;

function factsMarkup({ rows, thisWeek, cross, cross2 }) {
  const parts = [];

  const biggest = [...(thisWeek.length ? thisWeek : rows)]
    .sort((a, b) => (b.heat ?? 0) - (a.heat ?? 0))
    .slice(0, 3);
  if (biggest.length) {
    parts.push(
      `<p><strong>${thisWeek.length ? 'Biggest this week' : 'Biggest right now'}:</strong> ` +
        biggest.map((r) => esc(r.title)).join(', ') +
        `</p>`,
    );
  }

  for (const c of [cross, cross2]) {
    if (!c || !c.items.length) continue;
    parts.push(
      `<p><strong>${esc(c.label)}:</strong> ` +
        c.items.map((i) => `${esc(i.text)} (${i.n})`).join(', ') +
        `</p>`,
    );
  }

  const best = [...rows]
    .filter((r) => r.rating != null && (r.votes == null || r.votes >= STRONG_VOTES))
    .sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0))[0];
  if (best) {
    parts.push(`<p><strong>Best rated:</strong> ${esc(best.title)} — ${best.rating.toFixed(1)}</p>`);
  }

  return parts.join('');
}

const tally = (rows, pick) => {
  const counts = new Map();
  for (const r of rows) for (const k of pick(r)) counts.set(k, (counts.get(k) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1]);
};

// --- the page set -----------------------------------------------------------

const REGION = 'IN';

/** Read from the app rather than repeated, so the links it renders and the
 *  pages this writes cannot disagree. See lib/route.ts for why it exists. */
const routeSrc = await readFile(resolve(ROOT, 'src/lib/route.ts'), 'utf8');
const MAX_PAGE_SHARE = Number(
  (routeSrc.match(/export const MAX_PAGE_SHARE\s*=\s*([\d.]+)/) ?? [])[1] ??
    (() => {
      throw new Error('src/lib/route.ts no longer exports MAX_PAGE_SHARE.');
    })(),
);
const MIN_PAGE_ROWS = Number(
  (routeSrc.match(/export const MIN_PAGE_ROWS\s*=\s*(\d+)/) ?? [])[1] ??
    (() => {
      throw new Error('src/lib/route.ts no longer exports MIN_PAGE_ROWS.');
    })(),
);
/**
 * The month slugs, read out of the app's own route table rather than kept here.
 *
 * The path the build writes and the path the app resolves have to be spelled
 * identically or a chip lands on the SPA fallback, and two hand-kept lists of
 * twelve month names is exactly the kind of pair that drifts silently.
 */
const MONTH_SLUGS = (() => {
  const block = routeSrc.match(/export const MONTH_SLUGS\s*=\s*\[([\s\S]*?)\]/);
  if (!block) throw new Error('src/lib/route.ts no longer exports MONTH_SLUGS.');
  const names = [...block[1].matchAll(/'([a-z]+)'/g)].map((m) => m[1]);
  if (names.length !== 12) throw new Error(`MONTH_SLUGS has ${names.length} entries, expected 12.`);
  return names;
})();

/**
 * Every row, carrying only the services a reader in this region could open.
 *
 * A row's `platforms` is the union across every region it was found in, which
 * is correct data and a wrong page. 41 India title pages were telling readers
 * a film was on HBO Max, Hulu or Paramount+ — none of which sell a
 * subscription in India — on a page whose entire job is to answer "where can
 * I watch this". That is the Prime-badge-on-a-cinema-film mistake once more:
 * a true field rendered where it is not true.
 *
 * Applied once, here, where rows enter the build, rather than at the twenty
 * downstream places that read `platforms`. The comment on PLATFORM_ROWS above
 * already said an India page must never link to a US-only service, and that
 * rule had been implemented for the platform pages alone — one surface, by
 * hand, while every other surface went on naming them.
 *
 * Rows left with nothing keep their page. Dropping them would retire 41 URLs
 * that are already indexed, and an honest page that gives the date, the cast
 * and no platform is worth more than a soft 404 — see dist/_redirects for
 * what abandoning a published URL costs.
 */
const inThisRegion = (r) => inRegion(r, REGION, PLATFORM_REGISTRY);

const stockedWeeks = feed.weeks.filter((w) => w.releases.some((r) => r.regions.includes(REGION)));
/** Stamped with their week on the way out: a release row carries no week id of
 *  its own, and the platform and language pages group by week. */
const everything = stockedWeeks.flatMap((w) =>
  w.releases.filter((r) => r.regions.includes(REGION)).map((r) => ({ ...inThisRegion(r), weekId: w.id })),
);

const TODAY = new Date().toISOString().slice(0, 10);
/** How long after release a title page stays in the index. See the title pages. */
const INDEX_DAYS = 180;

/** The id suffix a streaming-date row carries, so it is a separate calendar
 *  entry from the same film's cinema listing. See fetch-releases.mjs. */
const DIGITAL_SUFFIX = 'ott';

/**
 * Every title the feed has ever carried, not just the ones in it today.
 *
 * The feed is a rolling eight-week window, so generating title pages from it
 * meant every page had a three-week fuse: the film's week fell off the back,
 * the page stopped being written, and the URL died. A page that deletes itself
 * never gets to be the page that ranks — and search rewards a URL that has been
 * answering the same question for a year.
 *
 * scripts/archive.mjs keeps the permanent record and this reads it. Missing
 * file means it has never run, which is not a reason to fail a build: the
 * window still covers the current weeks, so the site is correct, just not yet
 * accumulating.
 *
 * Deliberately only the title pages. Every other page here — platform,
 * language, collection, week, month — is also rendered by the app from the
 * live feed, and widening those to the archive would have the prerendered
 * /netflix list three hundred titles while the app showed thirty-seven. A
 * title page has no such problem: it is one title, and the build embeds that
 * title's own data into the page.
 */
const archived = await readFile(resolve(ROOT, 'data/archive.json'), 'utf8')
  .then((s) => JSON.parse(s).titles)
  .catch(() => []);

/**
 * How long Indian films take to go from cinemas to OTT, measured from every
 * film the archive saw on both sides — see src/lib/ott-estimate.mjs. A title
 * page with no streaming date answers with this window instead of a bare
 * "not announced", and `estimateById` carries each film's estimate into the
 * shipped feed so the app says the same thing once it hydrates.
 */
const OTT_WINDOWS = windowStats(gapPairs(archived));
const estimateById = new Map();

/**
 * The back catalogue, read here rather than where its own page is built,
 * because it is now also a source of title pages.
 */
const catalogueFile = await readFile(CATALOGUE, 'utf8')
  .then((raw) => JSON.parse(raw))
  .catch(() => null);
const catalogue = (catalogueFile?.titles ?? []).map(inThisRegion);

const liveIds = new Set(everything.map((r) => r.id));
/** Live rows win: they came from this refresh and the archive may be a run
 *  behind on a platform that has just picked a film up. */
const titleCandidates = [
  ...everything,
  ...archived.filter((r) => !liveIds.has(r.id) && (r.regions ?? []).includes(REGION)).map(inThisRegion),
].filter(firstOfItsId());

/**
 * One title page per row id, however many weeks list that id.
 *
 * The feed can carry the same id in two weeks. The fetch collapses repeat
 * cinema listings to their opening week, but only rows that are cinema-only,
 * and a film that has since reached streaming has two platforms on every one
 * of its rows. 418 did exactly that on 22 November: listed in cinemas on 16
 * and 23 October, picked up by Netflix, so both rows gained a platform and
 * neither collapsed. The slug loop then gave the second copy a year suffix and
 * overwrote the first copy's slug with it, both copies built a page at
 * /ott-release-date/418-2026, the duplicate-path check threw, and every daily
 * refresh failed from then on because the refresh only commits a build that
 * passes.
 *
 * Weeks are in chronological order, so the first copy is the film's opening
 * week, which is the row the page should describe.
 */
function firstOfItsId() {
  const seen = new Set();
  return (r) => {
    const id = String(r.id);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  };
}

/**
 * And the back catalogue, which has been sitting here unpublished.
 *
 * 658 titles the site already knows the Indian streaming service for, every
 * one of them rendered in search and on the board, and not one of them with a
 * page. They were left out because title pages grew out of the release
 * calendar and the catalogue arrived later by a different route, not because
 * anybody decided they should not have one.
 *
 * Which was a straightforward loss. "Where can I watch X in India" is the
 * query this site is built to answer and very nearly the only way anybody
 * arrives at a site like this; nobody searches "new on OTT this week". A page
 * per title is how the competitors in this space get found, and the objection
 * that matters — that a few hundred thousand auto-generated pages carrying
 * nothing but proxied metadata is what Google's scaled-content policy was
 * written for — does not apply to a title whose Indian availability the site
 * genuinely knows. That is a real answer to a real question.
 *
 * The bar is the same `substantial` one the calendar pages clear, unchanged
 * and not relaxed for the occasion: 643 of the 650 pass it and the other
 * seven stay off until TMDB fills in a longer synopsis.
 */
const publishedIds = new Set([...liveIds, ...archived.map((r) => r.id)]);
const catalogueCandidates = catalogue.filter(
  (r) => !publishedIds.has(r.id) && (r.regions ?? [REGION]).includes(REGION),
);

/**
 * Every theatrical film with enough on it to fill a page — before it opens as
 * well as after.
 *
 * This used to require `releaseDate <= TODAY`, on the reasoning that a film
 * which is not out yet has no "when does it stream" question worth answering.
 * That reasoning was sound about the OTT question and wrong about the page:
 * the pre-release window is where the search volume actually is. People look
 * up a film's release date, cast and runtime in the weeks *before* it opens,
 * far more than after, and the gate was withholding a page from 41 titles
 * that already had a synopsis and a cast sitting in the feed.
 *
 * It also argued against the note directly above it. A page indexed and
 * ageing before demand arrives is the difference between ranking and watching
 * someone else rank — which is an argument for publishing earlier, not for
 * waiting until the film opens.
 *
 * So the page now has three states and says something true in each: what the
 * release date is before it opens, that streaming is unannounced after it
 * opens, and which platform has it once one does. The URL never changes, so a
 * page earns its age through all three.
 *
 * The other two conditions still hold, and both are about not shipping thin
 * pages: without a synopsis and a cast there is nothing on the document but a
 * date, and those two fields are what make 88 pages 88 documents rather than
 * one template repeated.
 */
/**
 * Which titles get a page of their own.
 *
 * This required a cinema listing, and that was the largest self-inflicted gap
 * on the site. Search Console for 4–14 September: every query with real volume
 * is "which OTT is <film> on" or "<film> ott release date" — kuttakkar movie
 * ott at 46 impressions, the yellow elephant (2026) ott at 16, mahendragiri
 * varahi ott platform at 14 — and 151 of the 330 Indian titles in the data are
 * streaming-only, so not one of them could have a page to rank with. A title
 * already on Netflix is the *easiest* version of that question to answer, and
 * it was the one version excluded by rule.
 *
 * The medium was never what made a page worth publishing; the content is. So
 * the gate is substance instead, and deliberately not lower than before:
 *
 *   - a poster, because the card and the share image both need one;
 *   - a synopsis, since it is the page's only real body text;
 *   - and enough of it — twelve words alongside a cast list, twenty-five
 *     without one, because a page carrying five words of plot and no names is
 *     a thin page, and a few hundred of those cost more in Google's eyes than
 *     they can possibly earn.
 *
 * That trades 27 of the thinnest rows for 137 new streaming pages: 142 to 268.
 * The Yellow Elephant is one of the 27 and it is one of the searched titles —
 * a five-word synopsis and no cast is simply not a page yet, and it becomes
 * one the day TMDB fills either field in.
 */
const wordsIn = (s) => (s ?? '').trim().split(/\s+/).filter(Boolean).length;
const substantial = (r) =>
  r.synopsis &&
  r.posterUrl &&
  (r.cast?.length ? wordsIn(r.synopsis) >= 12 : wordsIn(r.synopsis) >= 25);

/**
 * One film, one page — even though one film can be two rows.
 *
 * A title that opens in cinemas and later streams is deliberately two calendar
 * entries, `m-123` and `m-123~ott`. Both can now clear the bar above, and two
 * pages about one film competing for one query is the textbook way to rank for
 * neither: Google picks one, splits the signals, and the slug resolver quietly
 * names the loser something like `the-last-first-winter-k2-2026`.
 *
 * It did not happen on this build, and only by luck — the streaming row of the
 * one affected film happened to fall short on content. Luck is not a rule, so
 * the cinema row wins and the streaming row stands down. A `~ott` row still
 * gets the page when it is the film's only row, which is most of them:
 * Ghamasaan exists on ZEE5 and nowhere else, and it has earned a page.
 */
const eligible = titleCandidates.filter(substantial);
const eligibleIds = new Set(eligible.map((r) => String(r.id)));
const titlePages = eligible
  .filter((r) => {
    const id = String(r.id);
    if (!id.endsWith('~ott')) return true;
    return !eligibleIds.has(id.replace(/~ott$/, ''));
  })
  // Newest first, so the sitemap leads with what people are searching now.
  .sort((a, b) => b.releaseDate.localeCompare(a.releaseDate));

/**
 * The catalogue's pages, and deliberately behind the calendar's in this list.
 *
 * Order is not cosmetic here: the slug loop below is first-come, and a
 * catalogue title with a newer release date would otherwise take the bare slug
 * from a calendar page that already holds it and is already indexed. Moving a
 * live URL to publish a new one is a strictly worse trade than the new one
 * taking a suffix, so everything that has a URL today keeps it, and the
 * catalogue fills in around them.
 */
const cataloguePages = catalogueCandidates
  .filter(substantial)
  .sort((a, b) => (b.releaseDate ?? '').localeCompare(a.releaseDate ?? ''));

/** Every page with a title behind it, in the order they get to claim a URL. */
const allTitlePages = [...titlePages, ...cataloguePages];

/*
 * One URL per film, even when two films share a name.
 *
 * Two titles slugified to "spark" and the build threw — correctly, since a page
 * that two rows both claim is a page one of them silently loses. It only threw
 * on 12 September because that is the day TMDB happened to hand us the second
 * one, which means every refresh from then on would have failed until somebody
 * looked. A calendar that stops updating because two films share a word is not
 * a calendar.
 *
 * So a collision is resolved rather than fatal. The first title to claim a slug
 * keeps the bare one — titlePages is sorted newest-first, so that is the more
 * recent film and the one people are more likely to be searching — and the next
 * takes its year, then a counter if even that repeats. No existing URL moves,
 * because the winner is unchanged; the loser gains a suffix instead of an
 * exception.
 */
const slugById = new Map();
const claimed = new Set();
/**
 * The rows that had to take a suffixed slug, so their <title> can say so too.
 *
 * Resolving the URL collision was only half of it. Two different films called
 * Mayday got /mayday and /mayday-2026 — and then both pages went out under
 * the identical tag "Watch Mayday (English movie) online", because the tag is
 * built from the title and the title is genuinely the same. Five pairs were
 * shipping that way.
 *
 * Distinct URLs carrying identical titles and descriptions is the shape
 * Google reads as duplicate content: it picks one, drops the other, and the
 * dropped one is a page this site spent its crawl budget on. With paid
 * traffic pointing at the site that is worse than wasted — it is two pages
 * competing to be the answer to the same query.
 *
 * The year disambiguates, exactly as it already does in the slug, and only
 * for the rows that collided. Every other tag on the site is untouched.
 */
const collidedIds = new Set();
const collisions = [];
for (const r of allTitlePages) {
  const base = slugify(r.title);
  if (!base) continue;
  let slug = base;
  if (claimed.has(slug)) {
    const year = (r.releaseDate ?? '').slice(0, 4);
    slug = year ? `${base}-${year}` : base;
    for (let n = 2; claimed.has(slug); n++) slug = `${base}-${year || 'x'}-${n}`;
    collisions.push(`${r.title} -> /${slug}`);
  }
  claimed.add(slug);
  slugById.set(r.id, slug);
  if (slug !== base) collidedIds.add(r.id);
}
if (collisions.length) {
  console.log(`     ${collisions.length} title(s) shared a slug and were given their own: ${collisions.join(', ')}`);
}

/**
 * Stamped onto the feed's own rows, before any page markup is built.
 *
 * Every prerendered list — the homepage, each week, /theatres, each collection
 * — links a title that has a page, and those links are the only route a
 * crawler has to the 47 title pages. A sitemap entry for a page nothing links
 * to is a page that does not get crawled.
 */
/**
 * A streaming-date row carries its own id and the same film's page.
 *
 * `m-1408162~ott` is Vishwanath & Sons reaching OTT — a separate calendar
 * entry, deliberately, but not a separate film. Looked up by the bare id so
 * the "Coming soon" card links to the page that answers the question it
 * raises, instead of being the one card in the row that goes nowhere.
 */
const slugFor = (id) => slugById.get(id) ?? slugById.get(String(id).replace(/~[a-z]+$/, ''));

for (const w of feed.weeks) {
  for (const r of w.releases) {
    const slug = slugFor(r.id);
    if (slug) r.slug = slug;
  }
}
/* And the catalogue's own rows, which now have pages of their own. Without
   this the /streaming list below prints them as plain text and 643 pages sit
   in the sitemap with nothing linking to them — which is a page that does not
   get crawled. */
for (const r of catalogue) {
  const slug = slugFor(r.id);
  if (slug) r.slug = slug;
}
/*
 * Every candidate, not just the ones still in the window.
 *
 * This stamped `everything` — the rolling eight-week feed — so an archive-only
 * row reached a list page carrying no slug and was printed as plain text. It
 * did not matter while only the window built lists. The month pages read the
 * archive now, and a month page that names a film without linking to the page
 * it has is the orphan problem with extra steps.
 */
for (const r of titleCandidates) {
  const slug = slugFor(r.id);
  if (slug) r.slug = slug;
  /*
   * And cleared when there is no page, which matters more than setting it.
   *
   * `slug` is stamped back onto the archive file at the end of every build, so
   * it outlives the page it named. Four rows carried one from a build where
   * they still cleared the content bar — Sapan Verma: Lower Back Pain has a
   * six-word synopsis now — and the moment the month pages started reading the
   * archive, all four became links into a 404. They had been wrong in the file
   * for weeks; nothing had read them.
   *
   * So the field means one thing: this row has a page, and it is there. A
   * stale yes is worse than a no.
   */
  else delete r.slug;
}

const weekRangeOf = (id) => formatRange(id);
/*
 * Which hubs exist, decided over everything published rather than over the
 * eight-week window.
 *
 * The same mistake as the hub *contents*, one level up: these read
 * `everything`, which is the feed, so a language or platform only got a page
 * if this fortnight happened to carry five of it.
 *
 * It showed the moment the catalogue widened. 172 Japanese titles arrived,
 * every one of them with a page, and there was still no /japanese — because
 * the feed had four. Anime is among the largest streaming categories in
 * India and the site had 172 pages of it and nowhere to say so.
 *
 * MIN_PAGE_ROWS is unchanged and still doing its job; it is only counting
 * the right set now — every title with a page, which is what a hub links to.
 */
const publishable = [...everything, ...allTitlePages];
const platformsPresent = PLATFORM_ROWS.filter(
  (p) =>
    p.regions.includes(REGION) &&
    publishable.filter((r) => (r.platforms ?? []).includes(p.id)).length >= MIN_PAGE_ROWS,
);
const languagesPresent = [...languageName].filter(
  ([code]) => publishable.filter((r) => (r.languages ?? []).includes(code)).length >= MIN_PAGE_ROWS,
);

/**
 * The titles people are still searching for, linked from every page.
 *
 * On 22 Oct Toxic, Jeevan Bheema Yojana and Silo rolled out of the eight-week
 * feed. Their pages lived on through the archive, but the homepage, /upcoming
 * and the language hubs stopped linking them — and four days later the
 * site's search impressions fell from ~1,500 a day to ~25. Those three pages
 * had carried over 15,000 of them. A page Google sees its own site stop
 * linking is a page the site has told Google it no longer cares about.
 *
 * So the films with the most attention right now are linked from every page,
 * whether or not they are still in the feed: recent Indian titles (opened in
 * the last four months or opening within a month), ranked by TMDB attention.
 * The same list ships as data/most-searched.json so the app renders the same
 * links once it hydrates — the crawler and the reader see one set.
 */
const MOST_SEARCHED_N = 16;
const mostSearched = (() => {
  const from = new Date(Date.parse(`${TODAY}T00:00:00Z`) - 120 * 86_400_000).toISOString().slice(0, 10);
  const to = new Date(Date.parse(`${TODAY}T00:00:00Z`) + 30 * 86_400_000).toISOString().slice(0, 10);
  const local = (r) => (r.origin?.length ? r.origin.includes('IN') : INDIAN_LANGUAGES.has(r.languages?.[0] ?? ''));
  const seen = new Set();
  return titleCandidates
    .filter((r) => r.slug && local(r) && r.releaseDate >= from && r.releaseDate <= to)
    .sort((a, b) => (b.heat ?? 0) - (a.heat ?? 0))
    .filter((r) => !seen.has(r.slug) && seen.add(r.slug))
    .slice(0, MOST_SEARCHED_N)
    .map((r) => ({ title: r.title, slug: r.slug, language: r.languages?.[0] ?? '' }));
})();

const pages = [];

/** The homepage: this week, grouped by platform. Unchanged in substance. */
pages.push({
  path: '',
  group: 'root',
  crumb: BRAND,
  rows,
  title,
  description,
  h1: `New releases this week — ${range}`,
  lede: `${rows.length} releases across ${platforms.length} platforms.`,
  body: sectionMarkup(sectionsBy(rows, (r) => r.platforms), pname),
});

/**
 * The rest of the shelf, for the pages that were only ever showing a fortnight.
 *
 * Platform, language and collection pages are built from `everything`, which
 * is the eight-week feed. That was right when the feed was all the site had.
 * It stopped being right when the back catalogue arrived, and nothing noticed:
 * /netflix linked 58 titles while the catalogue alone holds 202 on Netflix,
 * /hindi linked 39 against 196 Hindi titles, /korean linked 6.
 *
 * Two separate costs, and they compound.
 *
 * The hubs are weaker than the data supports. "New on Netflix India" showing a
 * quarter of what this site knows is on Netflix is a worse answer than it has
 * to give, on exactly the query a platform page exists to win.
 *
 * And the leaves have no parent worth the name. 754 of 997 title pages had
 * exactly one inbound link, 651 of them from /streaming — a single page with
 * 651 links out, which passes almost nothing to each and is the shape a
 * crawler goes shallow on. That is the entire long tail, the "where to watch
 * X" pages this site is built to win, hanging off the weakest possible hook.
 *
 * So each hub gains a second section: the dated weeks it always had, then
 * everything else it covers. Same shape as the genre browse and as /streaming
 * — what is new first, because that is what the page promises, then the rest.
 *
 * Only titles that actually have a page, since the job is to link them.
 */
const inWindow = new Set(everything.map((r) => String(r.id)));
const backCatalogue = allTitlePages.filter((r) => r.slug && !inWindow.has(String(r.id)));

/** Best first: a hub's overflow section is a recommendation, not a calendar,
 *  so date order would bury the reason to click. */
const byRating = (a, b) => (b.rating ?? 0) - (a.rating ?? 0);

/**
 * The overflow section for one hub.
 *
 * Capped, because a page is a set of links and a hub that lists everything
 * dilutes every one of them — the /streaming problem repeated. A hundred is
 * generous next to the fifty-odd these pages carried and still leaves each
 * link meaningful, and nothing is stranded by the cap: /streaming continues
 * to link the whole catalogue.
 */
const restMarkup = (rows, heading) => {
  const rest = rows.filter((r) => !inWindow.has(String(r.id))).sort(byRating).slice(0, 100);
  if (rest.length < MIN_PAGE_ROWS) return '';
  return sectionMarkup(new Map([[heading, rest]]), (h) => h);
};

for (const p of platformsPresent) {
  const list = everything.filter((r) => r.platforms.includes(p.id));
  const theatres = p.id === 'theatres';
  /*
   * "New on Netflix this week" is how the question is asked, so the title
   * says it, with the dates, and the description names what actually landed.
   *
   * Only when something did: a platform with nothing in the current week keeps
   * the evergreen title, because a "this week" promise the page cannot keep is
   * exactly the clickbait the site refuses. The titles named come from this
   * week's section of the same page, so the snippet and the page agree.
   */
  const weekRows = list.filter((r) => r.weekId === week.id);
  const named = weekRows.slice(0, 3).map((r) => r.title);
  const namedLine = named.length
    ? `${weekRows.length} new this week: ${named.join(', ')}${weekRows.length > named.length ? ' and more' : ''}. `
    : '';
  pages.push({
    path: p.id,
    group: 'platform',
    crumb: p.name,
    linkText: theatres ? 'In cinemas' : p.name,
    rows: list,
    title: theatres
      ? `New movies in cinemas this week in India — ${BRAND}`
      : weekRows.length
        ? `New on ${p.name} this week (${range}) — India, updated daily`
        : `New on ${p.name} India — every new release, updated daily`,
    description: theatres
      ? `Every film opening in Indian cinemas this week and the weeks around it. ${list.length} titles, updated daily. No login.`
      : `${namedLine}Everything new on ${p.name} in India, with dates, updated daily. No app, no login.`,
    h1: theatres ? 'New in cinemas' : `New on ${p.name}`,
    lede: `${list.length} releases across ${stockedWeeks.length} weeks, updated daily.`,
    facts: factsMarkup({
      rows: list,
      thisWeek: list.filter((r) => r.weekId === week.id),
      cross: {
        label: 'Mostly in',
        items: tally(list, (r) => r.languages ?? [])
          .slice(0, 4)
          .map(([c, n]) => ({ text: lname(c), n })),
      },
    }),
    body:
      sectionMarkup(sectionsBy(list, (r) => [r.weekId]), weekRangeOf) +
      restMarkup(
        backCatalogue.filter((r) => (r.platforms ?? []).includes(p.id)),
        theatres ? 'Also played in cinemas' : `Everything else on ${p.name}`,
      ),
  });
}

for (const c of COLLECTIONS) {
  const list = everything.filter((r) => inCollection(c, r));
  /**
   * Two guards, both read from the app so the chips and the pages agree:
   * enough rows to be worth a page, and not so many that the page is really
   * the homepage again — /movies would have been 143 of 183 rows.
   */
  if (list.length < MIN_PAGE_ROWS || list.length > everything.length * MAX_PAGE_SHARE) continue;

  /** A language collection's interesting cut is which of its own languages
   *  turned up; a genre or kind collection's is which platforms carry it. */
  const languageCut = {
    label: 'Languages',
    items: tally(list, (r) => (r.languages ?? []).filter((l) => !c.languages || c.languages.includes(l)))
      .slice(0, c.languages ? c.languages.length : 4)
      .map(([code, n]) => ({ text: lname(code), n })),
  };
  const platformCut = {
    label: 'Mostly on',
    items: tally(list, (r) => r.platforms).slice(0, 4).map(([id, n]) => ({ text: pname(id), n })),
  };

  /*
   * The hubs get the treatment the platform pages got: say "this week", with
   * the dates, and name what actually landed. /web-series is the site's best
   * page in Search Console (most clicks, position about 10 for "new web
   * series" and "web series this week"), and a dated, specific title is what
   * earns the click at that position. The evergreen title stays for a week the
   * hub has nothing in, so the page never promises a week it cannot show. The
   * part after the dash keeps each hub's own words (the four South languages,
   * "every OTT platform in India"), so no hub loses the terms it ranks for.
   */
  const hubWeek = list.filter((r) => r.weekId === week.id);
  const hubTail = c.title.includes(' — ') ? c.title.split(' — ').slice(1).join(' — ') : 'OTT in India';
  const hubNamed = hubWeek.slice(0, 3).map((r) => r.title);
  /*
   * The total has to survive the length budget.
   *
   * brandDescription cuts anything past DESC_BUDGET back to the last clean
   * break, and on a week whose first titles have long names that break is the
   * end of the "new this week" line: /action on 9 December came out as
   * "8 new this week: Maatrubhumi: May War Rest in Peace, Jagun Jagun 2 (War of
   * Warriors), Scene and more." and nothing else, so the page stopped saying
   * how many action titles it holds and the live audit failed it three days
   * running. Naming fewer titles is the slack: drop names from the end until
   * the whole description, total and brand included, fits.
   */
  const hubTotal = c.description.replace('{n}', String(list.length));
  const hubLine = (k) =>
    !hubWeek.length
      ? ''
      : k
        ? `${hubWeek.length} new this week: ${hubNamed.slice(0, k).join(', ')}${hubWeek.length > k ? ' and more' : ''}. `
        : `${hubWeek.length} new this week. `;
  let hubKeep = hubNamed.length;
  while (hubKeep > 0 && `${hubLine(hubKeep)}${hubTotal} | ${BRAND}`.length > DESC_BUDGET) hubKeep--;
  pages.push({
    path: c.slug,
    group: 'collection',
    crumb: c.label,
    linkText: c.chip,
    rows: list,
    title: hubWeek.length ? `${c.label} this week (${range}) — ${hubTail}` : c.title,
    description: hubLine(hubKeep) + hubTotal,
    h1: c.label,
    lede: `${list.length} titles across ${stockedWeeks.length} weeks, updated daily.`,
    facts: factsMarkup({
      rows: list,
      thisWeek: list.filter((r) => r.weekId === week.id),
      cross: c.languages ? languageCut : platformCut,
      cross2: c.languages ? platformCut : languageCut,
    }),
    body:
      sectionMarkup(sectionsBy(list, (r) => [r.weekId]), weekRangeOf) +
      restMarkup(backCatalogue.filter((r) => inCollection(c, r)), `More ${c.chip.toLowerCase()}`),
  });
}

for (const [code, name] of languagesPresent) {
  const list = everything.filter((r) => (r.languages ?? []).includes(code));
  /** Same "this week" title as the platform and collection hubs, for the same reason. */
  const langWeek = list.filter((r) => r.weekId === week.id);
  const langNamed = langWeek.slice(0, 3).map((r) => r.title);
  pages.push({
    path: name.toLowerCase(),
    group: 'language',
    crumb: name,
    linkText: name,
    rows: list,
    title: langWeek.length
      ? `New ${name} movies and series this week (${range}) — every OTT platform`
      : `New ${name} movies and series — every OTT platform, updated daily`,
    description:
      (langNamed.length
        ? `${langWeek.length} new this week: ${langNamed.join(', ')}${langWeek.length > langNamed.length ? ' and more' : ''}. `
        : '') +
      `Every new ${name} film, series and show across streaming platforms and cinemas — ${list.length} titles, updated daily. No app, no login.`,
    h1: `New ${name} releases`,
    lede: `${list.length} ${name} titles across every platform and cinemas, updated daily.`,
    facts: factsMarkup({
      rows: list,
      thisWeek: list.filter((r) => r.weekId === week.id),
      cross: {
        label: 'Mostly on',
        items: tally(list, (r) => r.platforms)
          .slice(0, 4)
          .map(([id, n]) => ({ text: pname(id), n })),
      },
    }),
    body:
      sectionMarkup(sectionsBy(list, (r) => [r.weekId]), weekRangeOf) +
      restMarkup(
        backCatalogue.filter((r) => (r.languages ?? []).includes(code)),
        `More ${name} titles streaming now`,
      ),
  });
}

/**
 * The back catalogue, as a page.
 *
 * A reader asked for it: a release calendar can only answer "what is new", and
 * plenty of evenings the question is "what is worth watching". This is the
 * other lens on the same board — a different set of titles rather than a filter
 * over the week, which is why it reads its own file.
 *
 * Grouped by language, never ranked across them. TMDB vote counts are wildly
 * uneven between languages, so one merged "best of" ordering would put a
 * 40,000-vote English title above an 80-vote Malayalam one and present the
 * result as a judgement about the films. Within a language the comparison is
 * fair, so that is the only comparison offered.
 */
/*
 * Built from the titles that actually have pages, not from catalogue.json.
 *
 * This page is the guaranteed parent for the whole back catalogue — the one
 * link every one of those titles is certain to get. It was reading the fetch
 * file, which stopped being the same set the moment the archive started
 * keeping titles the fetch had dropped: those keep their page, lose their
 * place here, and if they also miss a hub's top hundred they are orphaned.
 *
 * Two were, on the first run after the languages widened. The reachability
 * gate caught it before anything was committed, which is the whole reason
 * that gate counts links between built pages rather than trusting the
 * sitemap.
 *
 * Same discriminator as the month pages: a back-catalogue title has no
 * weekId, because it never came through the weekly calendar.
 */
const shelf = allTitlePages.filter((r) => r.slug && !r.weekId);
if (shelf.length >= MIN_PAGE_ROWS) {
  const byLang = new Map();
  for (const r of shelf) {
    const code = r.languages?.[0];
    if (!code) continue;
    if (!byLang.has(code)) byLang.set(code, []);
    byLang.get(code).push(r);
  }
  /** Only languages with enough to be worth a heading, biggest first. */
  const groups = [...byLang.entries()]
    .filter(([, rows]) => rows.length >= MIN_PAGE_ROWS)
    .sort((a, b) => b[1].length - a[1].length);

  const platformCount = new Set(shelf.flatMap((r) => r.platforms ?? [])).size;
  /*
   * Every title, and every one of them a link.
   *
   * This listed the best twelve per language as plain text, which was right
   * while the catalogue had no pages: there was nowhere for a link to go. Now
   * there are 643 of them, and a sitemap entry that nothing links to is a page
   * Google does not crawl — so this page is the route in, and it has to name
   * all of them rather than a shortlist.
   *
   * It stays honest about what the app shows, which was the reason the other
   * prerendered lists were never widened past the eight-week window: /streaming
   * *is* the catalogue lens (route.ts sets catalogue: true for this path) and
   * the app loads all 658 rows here. Crawler and reader see the same list.
   *
   * Still grouped by language and still rating-ordered inside each group, so
   * the top of every section is the part worth reading and the tail is the
   * part worth crawling.
   */
  const body = groups
    .map(([code, rows]) => {
      const ranked = [...rows].sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0));
      return (
        `<section><h2>Best ${esc(lname(code))} on streaming</h2><ul>` +
        ranked
          .map((r) => {
            const label =
              `${esc(r.title)}${r.year ? ` (${esc(r.year)})` : ''} — ` +
              `${esc(r.rating?.toFixed(1) ?? '')} · ${esc((r.platforms ?? []).map(pname).join(', '))}`;
            return `<li>${r.slug ? `<a href="/ott-release-date/${esc(r.slug)}">${label}</a>` : label}</li>`;
          })
          .join('') +
        `</ul></section>`
      );
    })
    .join('');

  pages.push({
    path: 'streaming',
    group: 'lens',
    crumb: 'Now streaming',
    linkText: 'Now streaming',
    rows: shelf,
    title: 'Best movies and shows streaming in India right now — every platform',
    description:
      `${shelf.length} well-rated films and series streaming in India right now, ` +
      `across ${platformCount} services — grouped by language, all included with a subscription.`,
    h1: 'Good things streaming right now',
    lede:
      `${shelf.length} titles across ${platformCount} platforms, ranked within each language ` +
      `because a Tamil film and an English one do not get compared on vote counts here.`,
    facts: '',
    body,
  });
}

/**
 * Everything still to come.
 *
 * Overlaps the month pages by construction — it is their future half — and
 * that is the point rather than an oversight: "what is releasing in October"
 * and "what is coming next" are different questions from different people, and
 * this one re-sorts by how soon rather than by when in the month. It is also
 * the only page here whose contents change without a rebuild, since the app
 * recomputes the cutoff on load.
 */
const upcomingRows = everything.filter((r) => r.releaseDate > TODAY);
if (upcomingRows.length >= MIN_PAGE_ROWS) {
  const cinema = upcomingRows.filter((r) => r.platforms.includes('theatres')).length;
  const soonest = [...upcomingRows].sort((a, b) => a.releaseDate.localeCompare(b.releaseDate))[0];
  pages.push({
    path: 'upcoming',
    group: 'month',
    crumb: 'Coming soon',
    linkText: 'Coming soon',
    rows: upcomingRows,
    title: 'Upcoming OTT and movie releases in India — what’s coming next',
    description:
      `${upcomingRows.length} films, series and shows still to come in India — ${cinema} opening in cinemas, ` +
      `the rest landing on streaming. Next up: ${soonest.title} on ${formatDate(soonest.releaseDate)}.`,
    h1: 'Coming soon',
    lede: `${upcomingRows.length} releases still to come — next up is ${soonest.title} on ${formatDate(soonest.releaseDate)}.`,
    facts: factsMarkup({
      rows: upcomingRows,
      thisWeek: [],
      cross: {
        label: 'Mostly on',
        items: tally(upcomingRows, (r) => r.platforms)
          .slice(0, 4)
          .map(([id, n]) => ({ text: pname(id), n })),
      },
    }),
    body: sectionMarkup(sectionsBy(upcomingRows, (r) => [r.weekId]), weekRangeOf),
  });
}

/**
 * The change log, prerendered.
 *
 * Its sentences come from src/lib/changes.mjs, the same module the React page
 * imports — which is the only reason this page is safe to write twice. Every
 * other page on this site is rendered once here and once in a component, and
 * that duplication is where the drift lives: the gate spent a Friday failing
 * because this file learned to say "Streaming on Netflix from 18 Sep" while a
 * check next door still looked for "Streaming from". One module, one sentence.
 *
 * Published even when empty. A page that exists only on the days something
 * happened is a URL that 404s at random, and the empty state says something
 * true — nothing has been announced — which is itself the answer to "has
 * anything been announced".
 */
const changeLog = await readFile(resolve(ROOT, 'public/data/changes.json'), 'utf8')
  .then((s) => JSON.parse(s).events ?? [])
  .catch(() => []);

{
  const days = byDay(changeLog, 30);
  const total = changeLog.length;
  const slugOfEvent = (e) => slugFor(e.id);

  pages.push({
    path: 'changes',
    group: 'lens',
    crumb: 'What changed',
    linkText: 'What changed',
    /*
     * Kept out of the sitemap while it has nothing to show.
     *
     * The log has been empty for its whole ninety-day window, so this page
     * currently offers a crawler a heading and no content — and it was being
     * submitted in the sitemap alongside 2,238 pages that do have something on
     * them. On a site where Google has declined to crawl 341 URLs already, an
     * empty page is the worst possible use of the little attention it is
     * spending: it is the one page guaranteed to teach it that the sitemap is
     * not worth following.
     *
     * The page itself stays, linked and reachable, because it is right the day
     * something changes. It simply stops being advertised until then, and
     * starts again by itself when the log has events.
     */
    sitemap: changeLog.length > 0,
    /* No rows: this page is not a list of titles and must not be counted as
       one. It takes the feed's date for its lastmod, which is right — the log
       is regenerated by the same run that rebuilds the feed. */
    rows: [],
    title: `What changed today — new OTT dates and release moves in India`,
    description:
      `Every streaming date announced, every release pushed or pulled forward, every title added ` +
      `to the Indian release calendar. Re-checked daily.`,
    h1: 'What changed today',
    lede: total
      ? `${total} changes in the last 90 days — new streaming dates, moved releases and titles added to the calendar.`
      : `Nothing has been announced yet. This page fills itself as dates are confirmed.`,
    body:
      days
        .map(
          (day) =>
            `<section><h2>${esc(dayLabel(day.at))}</h2><ul>` +
            day.events
              .map((e) => {
                const slug = slugOfEvent(e);
                const name = slug
                  ? `<a href="/ott-release-date/${esc(slug)}">${esc(e.title)}</a>`
                  : esc(e.title);
                return `<li>${name} — ${esc(phrase(e, pname))}</li>`;
              })
              .join('') +
            `</ul></section>`,
        )
        .join('') ||
      `<section><h2>Nothing yet</h2><p>No dates announced and no titles added since this log began. It updates every day.</p></section>`,
  });

  /*
   * RSS, which is the point of the page as much as the page is.
   *
   * A changelog nobody subscribes to is a page nobody revisits, and this site
   * has no audience to email. A feed costs one file and gets syndicated by
   * aggregators without anyone signing up for anything — distribution that
   * does not depend on owning a list.
   *
   * One item per day rather than per event: a reader who follows this wants to
   * know the calendar moved, not to receive eleven notifications about one
   * morning.
   */
  const rssItems = days
    .slice(0, 30)
    .map((day) => {
      const lines = day.events
        .map((e) => `${e.title} — ${phrase(e, pname)}`)
        .map((t) => `&lt;li&gt;${esc(t)}&lt;/li&gt;`)
        .join('');
      return (
        `<item>` +
        `<title>${esc(`${day.events.length} change${day.events.length > 1 ? 's' : ''} — ${dayLabel(day.at)}`)}</title>` +
        `<link>${SITE_URL}/changes</link>` +
        `<guid isPermaLink="false">${SITE_URL}/changes#${day.at}</guid>` +
        `<pubDate>${new Date(`${day.at}T06:00:00Z`).toUTCString()}</pubDate>` +
        `<description>&lt;ul&gt;${lines}&lt;/ul&gt;</description>` +
        `</item>`
      );
    })
    .join('');

  await writeFile(
    resolve(ROOT, 'dist/changes.xml'),
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">\n<channel>\n` +
      `<title>${esc(BRAND)} — what changed</title>\n` +
      `<link>${SITE_URL}/changes</link>\n` +
      `<atom:link href="${SITE_URL}/changes.xml" rel="self" type="application/rss+xml" />\n` +
      `<description>New OTT dates, moved releases and titles added to the Indian release calendar.</description>\n` +
      `<language>en-IN</language>\n` +
      `<lastBuildDate>${new Date().toUTCString()}</lastBuildDate>\n` +
      `${rssItems}\n</channel>\n</rss>\n`,
  );
}

/**
 * Everything still playing in cinemas.
 *
 * The homepage rail names its own total — "In cinemas · 89 titles" — and shows
 * twenty. The other sixty-nine were reachable only by already knowing a title
 * and searching for it, which is how a film five weeks into a healthy run reads
 * as absent from a site whose whole claim is that it knows what is on.
 *
 * Six weeks back, matching lib/rails.ts. Both count every film playing rather
 * than every film with artwork — the rail gates its *cards* on having a poster,
 * as a poster row must, and for a while reported that filtered number as its
 * total: the heading said 89 and the page it linked to said 93. Ordered newest-first by week like the
 * month pages, because a reader who has arrived here has already been shown the
 * big three and is now after the long tail.
 *
 * Worth a page of its own rather than a filter on a week: "movies in cinemas
 * now" is a question with no good answer anywhere else in India, and it is the
 * one this site can answer that a streaming-only competitor structurally
 * cannot.
 */
const CINEMA_WINDOW_DAYS = 42;
const cinemaFrom = new Date(Date.parse(`${TODAY}T00:00:00Z`) - (CINEMA_WINDOW_DAYS - 1) * 86_400_000)
  .toISOString()
  .slice(0, 10);
/* Still only in a cinema — the same rule as the rail, and for the same reason:
   a film you can stream tonight is not an answer to "what is on near me".
   See `showing` in src/lib/rails.ts. */
const inCinemasRows = everything.filter(
  (r) =>
    r.platforms.includes('theatres') &&
    !r.platforms.some((p) => p !== 'theatres') &&
    r.releaseDate >= cinemaFrom &&
    r.releaseDate <= TODAY,
);
if (inCinemasRows.length >= MIN_PAGE_ROWS) {
  const langs = tally(inCinemasRows, (r) => r.languages).length;
  pages.push({
    path: 'in-cinemas',
    group: 'month',
    crumb: 'In cinemas',
    linkText: 'In cinemas now',
    rows: inCinemasRows,
    title: 'Movies in cinemas now in India — every film currently running',
    description:
      `All ${inCinemasRows.length} films playing in Indian cinemas right now, across ${langs} languages — ` +
      `release dates, runtimes, cast and where to book.`,
    h1: 'Playing in cinemas now',
    lede:
      `${inCinemasRows.length} films are currently running in Indian cinemas, from this Friday's ` +
      `openings back through the last six weeks.`,
    facts: factsMarkup({
      rows: inCinemasRows,
      thisWeek: [],
      cross: {
        label: 'Mostly in',
        items: tally(inCinemasRows, (r) => r.languages)
          .slice(0, 4)
          .map(([code, n]) => ({ text: lname(code), n })),
      },
    }),
    body: sectionMarkup(sectionsBy(inCinemasRows, (r) => [r.weekId]), weekRangeOf),
  });
}

/**
 * One page per calendar month, plus everything not out yet.
 *
 * A month is how people ask this question outside the industry. Nobody types
 * "releases for the week of 4 September" — they type "movies releasing in
 * September" and "upcoming OTT releases", both of which are large, recurring
 * and permanently seasonal. The week pages are the archive; these are the two
 * shapes the demand actually arrives in.
 *
 * A month spans weeks, which is why it needed the span route rather than a
 * filter: the board on these pages reads across the feed and the week stepper
 * above it is hidden, because a control that steps a week nothing renders from
 * is a control that does nothing.
 *
 * MIN_PAGE_ROWS applies, so a month clipped at the edge of the eight-week
 * window does not get a page holding two stray titles. MAX_PAGE_SHARE does
 * not: it exists to stop a page becoming a second copy of the homepage, and
 * the homepage is one week — a month is a different question with a different
 * answer even when it is most of the feed.
 */
/*
 * Read from the archive, which is what makes these pages a home rather than a
 * second copy of the window.
 *
 * Measured on 21 September: 63 of 309 title pages had no inbound link from
 * anywhere on the site — unreachable from the homepage at any depth, present
 * only in the sitemap. Every one was a title that had rolled off the
 * eight-week feed. The archive keeps generating their pages, which was the
 * whole point of building it, while every list page was built from the live
 * window — so the moment a film aged out, its page carried on existing with
 * nothing pointing at it.
 *
 * That number only goes one way. About thirty titles age out every week, so
 * the share was 20% and climbing; by December most title pages would have been
 * orphans. Google crawls an unlinked page rarely and passes it no internal
 * weight, which would have made the long-tail pages — the ones this site is
 * built to win — quietly its weakest.
 *
 * The month is the right parent for that. It is stable (a film's month never
 * changes), it is finite, and "what came out in September 2026" is a real
 * question rather than a container invented to hold links. So every title now
 * has a permanent path home: title → its month → the homepage.
 */
/*
 * The calendar's own months, not every month a film was ever made in.
 *
 * A month page is a container for titles this calendar carried — "what came
 * out in September 2026" — and it earns its place by being the permanent
 * parent of pages that would otherwise be orphans.
 *
 * The back catalogue broke that assumption the moment it was archived: 570 of
 * its 650 titles pre-date 2025, so the build started writing
 * /releases/september-2013 and /releases/january-2014, each holding whichever
 * five old films happen to be streaming here now. Nobody searches that, it is
 * not a fact about anything, and a shelf of them is the thin programmatic
 * content this site refuses to publish elsewhere — twenty-six of them
 * appeared in one build.
 *
 * The catalogue titles are not orphaned by this. They have a parent already,
 * and a better one: /streaming links all 651 of them, which is what that page
 * is for.
 *
 * weekId is the discriminator because it is the honest one — it records that
 * the row came through the weekly calendar at all. A back-catalogue title has
 * never been in a week, which is exactly why it has no month page to be in.
 */
const calendarRows = titleCandidates.filter((r) => r.weekId);
const monthsPresent = [...new Set(calendarRows.map((r) => r.releaseDate.slice(0, 7)))]
  .sort()
  .map((ym) => ({ ym, list: calendarRows.filter((r) => r.releaseDate.startsWith(ym)) }))
  .filter(({ list }) => list.length >= MIN_PAGE_ROWS);

for (const { ym, list } of monthsPresent) {
  const [year, month] = ym.split('-');
  /**
   * The full month name, matching what BrowseLinks renders.
   *
   * This said "Aug 2026" while the component said "August 2026" — the same
   * prerender-versus-app drift that made the platform row say "In cinemas" to
   * a crawler and "New on In Theatres" to a reader. A crawler being shown
   * different link text than a person is the cloaking problem these chips
   * exist to avoid, even when the difference is three letters.
   */
  const full = new Date(`${ym}-01T00:00:00Z`).toLocaleDateString('en-GB', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
  const cinema = list.filter((r) => r.platforms.includes('theatres')).length;
  pages.push({
    path: `releases/${MONTH_SLUGS[Number(month) - 1]}-${year}`,
    group: 'month',
    crumb: full,
    linkText: full,
    rows: list,
    title: `${full} OTT and movie releases in India — every platform, plus cinemas`,
    description:
      `Everything releasing in ${full}: ${list.length} films, series and shows across ` +
      `${new Set(list.flatMap((r) => r.platforms)).size} streaming platforms and Indian cinemas. Updated daily.`,
    h1: `Releases in ${full}`,
    lede:
      `${list.length} releases in ${full} — ${cinema} in cinemas, ${list.length - cinema} straight to streaming.`,
    facts: factsMarkup({
      rows: list,
      thisWeek: list.filter((r) => r.weekId === week.id),
      cross: {
        label: 'Mostly on',
        items: tally(list, (r) => r.platforms)
          .slice(0, 4)
          .map(([id, n]) => ({ text: pname(id), n })),
      },
    }),
    body: sectionMarkup(sectionsBy(list, (r) => [r.weekId]), weekRangeOf),
  });
}

/**
 * One page per week, newest first.
 *
 * These are the entries that compound. The homepage churns — every Friday its
 * content is replaced and the previous week is gone — so nothing the site
 * publishes accumulates. An archive page keeps it: a permanent URL for "what
 * came out the week of X", one more of them every Friday, forever.
 */
for (const w of [...stockedWeeks].sort((a, b) => b.id.localeCompare(a.id))) {
  const list = w.releases.filter((r) => r.regions.includes(REGION));
  const wRange = formatRange(w.id);
  pages.push({
    path: `w/${w.id}`,
    group: 'week',
    crumb: wRange,
    linkText: wRange,
    rows: list,
    title: `New OTT releases ${wRange} — every platform, plus cinemas`,
    description: `Everything released ${wRange}: ${list.length} films, series and shows across ${new Set(list.flatMap((r) => r.platforms)).size} platforms and Indian cinemas.`,
    h1: `New releases — ${wRange}`,
    lede: `${list.length} releases across ${new Set(list.flatMap((r) => r.platforms)).size} platforms.`,
    facts: factsMarkup({ rows: list, thisWeek: [], cross: null }),
    body: sectionMarkup(sectionsBy(list, (r) => r.platforms), pname),
  });
}

/**
 * A page per theatrical film: "when is <title> coming to OTT?"
 *
 * The highest-volume recurring pattern in Indian entertainment search, and the
 * one this site can answer better than anyone: it already knows what opened in
 * cinemas and it re-checks streaming providers every day, so the page flips
 * from "not announced" to the answer within days of the actual drop.
 *
 * Published the week the film opens, not the week it streams. A page indexed
 * and ageing before the demand arrives is the difference between ranking for
 * the query and watching someone else rank for it.
 *
 * Three conditions, and all three are about not shipping thin pages:
 *
 *   already opened   a film that is not out yet has no "when does it stream"
 *                    question worth a page, and the honest answer would be a
 *                    shrug on an empty document
 *   has a synopsis   without one there is nothing on the page but a date
 *   has a cast       same, and together they are what makes 116 pages 116
 *                    documents rather than one template repeated
 *
 * The slug is computed here and stamped into the shipped feed, so the app
 * resolves the path by reading a field rather than re-deriving it — one
 * implementation of the rule, and no way for the two to disagree.
 */
/**
 * Who each title page links to, when it has no week to share.
 *
 * The long tail was hanging off /streaming again. 499 of the 539 single-linked
 * title pages had that one page as their only inbound link — the exact shape
 * eval's own reachability note warns about, and the exact problem an earlier
 * fix had already solved once. Adding 581 back-catalogue titles put them all
 * back on the weakest hook, because the only sibling section a title page has
 * is "also landing that week" and a back-catalogue title has no week.
 *
 * So a ring. Titles are grouped by language, sorted by rating, and each one
 * links its three neighbours either side. The ring is the point: a page that
 * linked the six best-rated titles in its language would hand every one of
 * 2,172 pages the same six, which concentrates signal instead of spreading it.
 * Neighbours give every title in a group the same six out and the same six in,
 * so inbound degree is uniform by construction rather than by luck.
 *
 * Grouped by language because that is how this audience browses — somebody who
 * just watched a Malayalam thriller wants another one, not the globally
 * best-rated thing on the site — and sorted by rating so the neighbours are
 * genuinely comparable rather than merely adjacent in an id.
 */
const RING_NEIGHBOURS = 3;
const ring = new Map();
/** Titles whose neighbours are not in their language, so the section above them
 *  must not claim they are. */
const ringedByKind = new Set();
{
  const byLanguage = new Map();
  for (const r of allTitlePages) {
    if (!slugById.has(r.id)) continue;
    /* The first language is the original one, which is the one a reader means
       when they say a film is Malayalam. */
    const key = (r.languages ?? [])[0] ?? 'und';
    if (!byLanguage.has(key)) byLanguage.set(key, []);
    byLanguage.get(key).push(r);
  }

  /*
   * A title alone in its language has no sibling in it, and skipping it would
   * leave exactly the page this whole section exists to prevent — the first
   * build left one, The Secret Woman, hanging off a single month page. So the
   * singletons are pooled and ringed by kind instead. A worse grouping than
   * language, and much better than the fallback it replaces, which was one
   * link from a page listing a hundred others.
   */
  const pool = [];
  for (const [key, group] of byLanguage) {
    if (group.length < 2) {
      pool.push(...group);
      byLanguage.delete(key);
    }
  }
  for (const r of pool) {
    const key = `kind:${r.kind}`;
    if (!byLanguage.has(key)) byLanguage.set(key, []);
    byLanguage.get(key).push(r);
    ringedByKind.add(r.id);
  }

  for (const group of byLanguage.values()) {
    /* Sorted by rating, then id, so a build is reproducible: two titles on the
       same score must not swap places between runs and churn every link. */
    group.sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0) || String(a.id).localeCompare(String(b.id)));
    const n = group.length;
    if (n < 2) continue;
    for (let i = 0; i < n; i += 1) {
      const picks = [];
      /* Outward from the title in both directions, so a small group is covered
         once rather than listing the same neighbour twice. */
      for (let step = 1; step <= RING_NEIGHBOURS && picks.length < 2 * RING_NEIGHBOURS; step += 1) {
        for (const j of [i - step, i + step]) {
          const at = group[((j % n) + n) % n];
          if (at.id !== group[i].id && !picks.some((p) => p.id === at.id)) picks.push(at);
        }
      }
      ring.set(group[i].id, picks.slice(0, 2 * RING_NEIGHBOURS));
    }
  }
}

/** A sibling as a link, not as a word. The "also that week" list rendered its
 *  titles as bare <li> text, so a section that looks like navigation passed no
 *  crawl signal at all and the pages it names got no credit for being named. */
const siblingMarkup = (rows) =>
  rows
    .map((x) => {
      const to = slugById.get(x.id);
      const label = esc(x.title);
      return to ? `<li><a href="/ott-release-date/${to}">${label}</a></li>` : `<li>${label}</li>`;
    })
    .join('');

for (const r of allTitlePages) {
  const slug = slugById.get(r.id);
  if (!slug) continue;

  /**
   * The film's own streaming row, which lives under a different id.
   *
   * Looked up here rather than further down because the page's whole state
   * depends on it — see the long note below for why a title with an announced
   * digital date is two rows in this feed and not one.
   */
  const datedRow = titleCandidates.find((x) => x.id === `${r.id}~${DIGITAL_SUFFIX}`);

  /**
   * And once that date has passed, the film is simply streaming.
   *
   * This was the half of the two-row problem that stayed broken. The fix for
   * it only admitted a sibling dated `>= TODAY`, so a page was right up to the
   * morning the film arrived and wrong from then on: the date fell out of the
   * future, the sibling stopped counting, and the page went back to saying
   * "Not announced yet — no streaming date has been confirmed" on the exact
   * day people start searching for where to watch it. Seventeen pages were in
   * that state when this was found, including Toxic: A Fairy Tale for
   * Grown-ups, on ZEE5 for a week while its page said nothing had been
   * announced — the same film a reader had already written in about, with the
   * error pointing the other way.
   *
   * So an arrived sibling contributes its platforms to this page, which is
   * what makes every downstream state — the tag, the lede, the description,
   * the structured data — say "streaming on" instead of "not announced". They
   * all read `streaming`, which is why this belongs here and not in any one
   * of them.
   */
  const arrived =
    datedRow?.platforms?.length && datedRow.releaseDate <= TODAY ? datedRow : null;

  const streaming = [
    ...new Set([
      ...(r.platforms ?? []),
      ...(arrived?.platforms ?? []),
    ]),
  ].filter((p) => p !== 'theatres');
  /** Three states, one URL. The page is written for whichever is true today
   *  and rewrites itself on the next build as the film moves through them. */
  const upcoming = r.releaseDate > TODAY;
  const opensOn = formatDate(r.releaseDate);
  /**
   * Whether this site can vouch for the date as a streaming date.
   *
   * The prerendered facts said "Streaming since: 20 January 2008" about
   * Breaking Bad. That is the day it first aired on AMC — Netflix did not
   * launch in India until 2016, and nothing here records when the show
   * reached it. A back-catalogue row carries the title's own release date,
   * never a platform's, and 402 of the 658 catalogue titles are pre-2020.
   *
   * Inside the window the refresh actually watched, a streaming date is one
   * it saw land. Outside it, the honest word is that the title came out
   * then. Ninety days, matching VOUCHED_DAYS in components/ReleaseDatePage —
   * these two render the same row to the crawler and to the reader, and they
   * have drifted apart once before, so scripts/eval.mjs now checks that the
   * wording they choose agrees.
   */
  const ageDays = Math.floor((Date.parse(`${TODAY}T00:00:00Z`) - Date.parse(`${r.releaseDate}T00:00:00Z`)) / 86_400_000);
  const withinMemory = ageDays <= 90;
  /**
   * How long since this title was last news, for the index window below.
   *
   * The later of the film's own date and its streaming row's date. An older
   * film that reaches OTT now is searched now ("<film> OTT release date"), but
   * measured from its cinema date alone its page aged out of the index on the
   * day people started looking: Obsession opened in May and reached streaming
   * on 30 October, and its page carried noindex. A streaming date still ahead
   * counts too, because the search for it starts when it is announced.
   */
  const newsDate = [r.releaseDate, datedRow?.releaseDate].filter(Boolean).sort().at(-1);
  const newsAgeDays = Math.floor((Date.parse(`${TODAY}T00:00:00Z`) - Date.parse(`${newsDate}T00:00:00Z`)) / 86_400_000);

  /**
   * The film's own streaming date, which lives on a different row.
   *
   * A title with an announced digital date is two rows in this feed, not one:
   * the cinema listing in the week it opened, and a second row in the week it
   * reaches OTT. The page is built from the first, so it was answering "when
   * is this coming to OTT" with "not announced" while the feed three weeks
   * along held the date. Three films on 11 September — Vishwanath & Sons,
   * The End of Oak Street, Thudakkam — and that is the one question this page
   * exists to answer.
   *
   * The suffix is an id namespace, not a platform — the row it finds names a
   * real service, because a streaming date that cannot say where is no longer
   * written at all. So this answers with both halves, where it used to be able
   * to give only the date.
   */
  const dated = datedRow;
  /* Both halves or neither: an archive row predating the rule could still
     carry a date with no service, and half an answer is the thing this page
     refuses to print. */
  const streamsOn =
    dated?.platforms?.length && dated.releaseDate >= TODAY ? dated.releaseDate : null;
  /* The digital half of a cinema listing, named and dated. Held in variables
     because the lede, the title tag and the description all have to agree
     about it — the lede alone knew, so a film whose OTT date had just been
     announced still went to Google under "where to watch online", under a
     snippet promising to post the date the day it was announced. */
  const landsOn = streamsOn ? dated.platforms.map(pname).join(', ') : '';
  const landsDate = streamsOn ? formatDate(streamsOn) : '';

  /* Nothing announced: the measured window for films like this one, labelled
     as an estimate everywhere it appears. Never when a service or a date is
     already known — those are better answers than any pattern. */
  const ottEstimate = !streaming.length && !streamsOn ? estimateFor(r, OTT_WINDOWS) : null;
  const est = estimateCopy(ottEstimate, TODAY, { languageLabel: lname, formatDate });
  if (ottEstimate) estimateById.set(r.id, ottEstimate);

  /* Upcoming first, for the reason given at the title tag below: a streaming
     row dated in the future is not available, and "Streaming now" about it is
     the one sentence on this page that would be a lie. */
  /**
   * "Expected on", when the service came from a release note rather than a
   * watch provider.
   *
   * Reported as a question about the site: "did nothing release on Jio,
   * Prime, SonyLIV, ZEE5?" Three Indian titles had, and chasing where they
   * went turned up the opposite fault from the one expected. `namedBy` marks
   * a platform taken from free text — a release note, a production company,
   * a broadcaster — and this file never read it once. Ten published pages
   * were saying "Streaming now on SonyLIV", "Streaming now on Prime Video"
   * on nothing but a contributor's note.
   *
   * That is precisely the Toxic report, still live. It was fixed in
   * DetailSheet, which has said "Expected on ZEE5" rather than "Watch on
   * ZEE5" ever since — and DetailSheet is the sheet inside the app, while
   * this is the prerendered page Google indexes and a search visitor lands
   * on. The fix went to the surface with the fewest readers.
   *
   * One word, and it is the difference between telling somebody where to
   * watch a film and telling them where it is expected to turn up.
   */
  /* Both rows, because `streaming` is the union of the cinema row and its
     arrived `~ott` sibling and either can be the one carrying the guess.
     Checking only `r` left Aasha saying "Streaming now on ZEE5" — its
     platform comes from the sibling — which is the same bug one row along,
     and the reason this is computed from the rows that actually supplied a
     platform rather than from whichever happened to be in hand.

     Any confirmed provider among them is enough to say "streaming now": one
     real provider is evidence, and a second, weaker source beside it does
     not take that away. */
  const guessedPlatform = onlyGuessed([r, arrived]);
  /**
   * A guess about next month and a guess about this morning are not the same
   * claim, and the first version of this treated them as one.
   *
   * The rule itself is `stated` in src/lib/platform-claim.mjs, with the
   * reasoning and the measurement behind it; what is decided here is which of
   * this page's five states it applies to.
   *
   * Whichever it is, every surface has to say the same thing. This page spent
   * a day hedging in its answer sentence while its own title tag read "Watch
   * Gajab Raat on Netflix" and the facts beneath it read "Watch on: Netflix" —
   * one rule applied to one of four places that state it. `hedged` is that
   * decision, made once here and read by the tag, the description and the
   * facts list below; scripts/eval.mjs fails the build if they disagree.
   */
  /* An arrived guess states the platform and names its source in the same
     breath, which is neither a denial nor a bare claim. Every supplying row
     has to have come due, not just one: a page carrying a confirmed row and a
     note about next month is still hedging about the note. */
  const sourced = Boolean(
    streaming.length && guessedPlatform && suppliers([r, arrived]).every((x) => stated(x, TODAY)),
  );
  const hedged = Boolean(
    (streaming.length && guessedPlatform && !sourced) ||
      (!streaming.length && streamsOn && onlyGuessed([dated])),
  );

  const answer = streaming.length && upcoming
    ? hedged
      ? `Expected on ${streaming.map(pname).join(', ')} from ${opensOn} — announced, not yet confirmed by the platform. This page updates automatically when it is.`
      : `Streaming on ${streaming.map(pname).join(', ')} from ${opensOn}.`
    : streaming.length
    ? sourced
      ? `Streaming now on ${streaming.map(pname).join(', ')}, per the title's own release announcement — the platform's listing is re-checked every day.`
      : `Streaming now on ${streaming.map(pname).join(', ')}.`
    : streamsOn
      ? hedged
        ? `Expected on ${landsOn} from ${landsDate} — announced, not yet confirmed by the platform. This page updates automatically when it is.`
        : `Streaming on ${landsOn} from ${landsDate}.`
      : upcoming
        ? est
          ? `In cinemas from ${opensOn}. ${est.headline}. ${est.detail}`
          : `In cinemas from ${opensOn}. No streaming date yet — a film is normally picked up by a platform after its theatrical run, and this page updates automatically when one announces.`
        : est
          ? `${est.headline}. ${est.detail}`
          : `Not announced yet — no streaming date has been confirmed. This page updates automatically; every platform is re-checked every day.`;

  const langs = (r.languages ?? []).map(lname);
  /* "Aasha (Malayalam)" — written once because all five description states
     open with it, and repeating the ternary five times is where a difference
     creeps in that nobody meant. */
  /* The year rides along when another film shares this name, for the same
     reason the tag and the slug carry it: two pages opening with the
     identical sentence is the duplicate-content signal, and the description
     is the half a reader sees in the result. */
  const namedParts = [collidedIds.has(r.id) ? (r.releaseDate ?? '').slice(0, 4) : '', ...langs].filter(Boolean);
  const named = `${r.title}${namedParts.length ? ` (${namedParts.join(', ')})` : ''}`;

  /**
   * How a person would name this thing out loud: "Telugu movie", "Hindi series".
   *
   * The title tags carried neither word. A page about a Telugu film never said
   * "Telugu" anywhere in its tag, which drops the term people most often pair
   * with a title they half-remember — and the established sites in this space
   * put it first ("Thakavi Tamil Movie Streaming Online Watch on Amazon").
   * Ugly, and it matches the query.
   *
   * The kind word is dropped when the title already contains it, so
   * "Mirzapur: The Movie" does not become "Mirzapur: The Movie Hindi movie".
   */
  const KIND_WORD = {
    film: 'movie',
    series: 'series',
    documentary: 'documentary',
    reality: 'show',
    anime: 'anime',
    special: 'special',
  };
  const kindWord = KIND_WORD[r.kind] ?? 'title';
  const descriptor = [
    langs[0],
    r.title.toLowerCase().includes(kindWord) ? '' : kindWord,
  ]
    .filter(Boolean)
    .join(' ');

  /**
   * The descriptor rides in brackets after the title rather than inline.
   *
   * Inline, it had to be a noun phrase for the sentence around it to work, and
   * it is not always one: "Mirzapur: The Movie" already contains "movie", so
   * the kind word is dropped, the descriptor collapses to "Hindi", and the tag
   * read "where to watch the Hindi online". Bracketed, both "(Telugu movie)"
   * and "(Hindi)" are grammatical, and no template downstream has to care which
   * it got.
   */
  /* The year joins the bracket when another film shares this name — see
     collidedIds. "Mayday (2026 English movie)" against "Mayday (English
     movie)": two pages, two tags, one of them no longer arguing with the
     other for the same query. */
  const year = (r.releaseDate ?? '').slice(0, 4);
  const inBrackets = [collidedIds.has(r.id) ? year : '', descriptor].filter(Boolean).join(' ');
  const qualified = inBrackets ? `${r.title} (${inBrackets})` : r.title;
  const on = streaming.length ? streaming.map(pname).join(', ') : '';
  /* For the title tag, where every character is spent against a truncation
     point. `on` names them all and stays right for the description and the
     page, which have the room. */
  const lead = streaming.length ? pname(streaming[0]) : '';
  const alsoOn = streaming.length > 1 ? ` +${streaming.length - 1}` : '';
  /* The bracket moves behind the platform rather than being dropped: it
     disambiguates two films sharing a name, which is a job it can still do
     from the tail of a tag. */
  const suffix = inBrackets ? ` — ${inBrackets}` : '';
  // From the archive too, so a page whose week has rolled out of the window
  // keeps its context instead of quietly losing a section as it ages.
  /* Same medium as the page it sits on: cinema listings beside a cinema
     release, streaming beside a streaming one. The old rule was theatres-only,
     which on a Netflix page would have offered six unrelated cinema tickets. */
  const inCinemas = r.platforms.includes('theatres');
  const alsoThatWeek = titleCandidates
    .filter(
      (x) =>
        x.weekId === r.weekId &&
        x.id !== r.id &&
        x.platforms.includes('theatres') === inCinemas,
    )
    .slice(0, 6);

  pages.push({
    path: `ott-release-date/${slug}`,
    group: 'title',
    crumb: r.title,
    rows: [r],
    /**
     * Offered to Google only while the film is news.
     *
     * Search Console, 28 Nov: about 3,500 title pages, 213 indexed, 3,282
     * "Discovered, currently not indexed", and on 27 October impressions fell
     * from about 1,500 a day to 25 with the indexed count unchanged and no
     * manual action. That is a site-wide quality call, and the six-month page
     * report says what it is about: every title page that earned a click was
     * released within the previous three months, and 2,500 pages about films
     * from before last year ("Golmaal 3 on Netflix") earned 1 to 9
     * impressions each and nothing else. Those are the pages every listings
     * site already has, and thousands of them is the shape Google demotes.
     *
     * So a title page is indexable from the day it is listed until
     * INDEX_DAYS after release. After that it stays built, linked and useful
     * to a reader who finds it from the site, with noindex and no sitemap
     * entry. The window is generous on purpose: OTT dates for Indian films
     * land six to ten weeks after cinemas, and the searches follow them.
     */
    index: newsAgeDays <= INDEX_DAYS,
    /** Carried into the page so it still renders once this title has aged out
     *  of the feed the app loads. See the head assembly in renderPage. */
    embed: { ...r, slug, ...(ottEstimate ? { ottEstimate } : {}) },
    /**
     * Three states, and the tag tracks them because the query does.
     *
     * Before a film opens people search its release date. After it opens they
     * search when it will stream. Once it is streaming they search where to
     * watch it — the highest-intent of the three and the one worth being
     * literal about, so that tag leads with the word "Watch" and names the
     * platform.
     *
     * The important terms go first: a tag is truncated for display at roughly
     * sixty characters, and the half that survives should be the half carrying
     * the title, the language and the intent.
     */
    /*
     * Four states, not three, and the order matters.
     *
     * This asked "does it have a streaming platform" first, which was safe
     * while every page was a cinema listing: a platform on one of those meant
     * the film had already landed. Opening pages to streaming-only titles
     * breaks that, because 30 of the 137 are dated in the future — and they
     * would have been published claiming "streaming now on Netflix" about
     * something nobody can watch for another fortnight. Upcoming is asked
     * first now, so a date in the future can never read as available.
     */
    /*
     * The platform goes near the front, because that is the answer.
     *
     * The paragraph above already says the important terms go first and that a
     * tag is cut at roughly sixty characters. Measured against the built site,
     * it was not true of the term that matters most: 953 of 2,172 title pages
     * — 44% — named the platform past character 57, where nobody sees it.
     *
     *   Watch Manjummel Boys (Malayalam movie) online — streaming on JioHotstar
     *   └────────────── what Google shows ──────────────┘
     *
     * Somebody searching "manjummel boys ott" got a result that trailed off
     * one word before the only word they wanted. The bracket — the language
     * and the kind — was sitting in front of it, doing disambiguation work
     * that matters on the page and not in the result.
     *
     *   Watch Manjummel Boys on JioHotstar — Malayalam movie
     *
     * Same facts, platform at character 24, whole thing inside the budget.
     *
     * Only the first service is named. 72% of titles have exactly one, and
     * spelling out four would spend the budget this is trying to save; `+n`
     * says there are more without claiming there are not. The page itself
     * lists them all, which is where somebody who cares will look.
     */
    /* "Expected on" where the lede hedges. A tag reading "Watch X on Netflix"
       above a page saying the platform has not confirmed it is the
       contradiction a reader meets first, in the search result, before they
       ever reach the page. See `hedged`. */
    /* "OTT" in the tag: 445 of the top 1,000 queries in Search Console carry
       the word and the old tag ("Watch X on Prime Video") never did. "watch"
       stays, after it — the watch-online queries convert at 10%, against 1%
       for release-date ones. Hedged pages never reach this branch. */
    title:
      streaming.length && !upcoming
        ? `${r.title} OTT: watch on ${lead}${alsoOn}${suffix}`
        : streaming.length
          ? `${r.title} ${hedged ? 'expected on' : 'on'} ${lead}${alsoOn} from ${opensOn}${suffix}`
          : streamsOn
            ? `${qualified} OTT release date — ${hedged ? 'expected on ' : ''}${landsOn} from ${landsDate}`
            : upcoming
              ? `${qualified} release date — in cinemas ${opensOn}`
              : est?.tag
                ? `${qualified} OTT release date — ${est.tag}`
                : `${qualified} OTT release date — where to watch online`,
    /*
     * The description is the click, and the last one was arguing against it.
     *
     * Search Console, 4-14 September: 372 impressions and zero clicks over the
     * last four days, at a steady position of 8.6 — and "winkle twinkle ott
     * release" ranking 3.6 with seven impressions and nothing. Position three
     * with no clicks is never a ranking problem. The snippet those searchers
     * were reading opened "No OTT platform has dated it yet", which answers
     * the question in the result and removes the reason to arrive.
     *
     * It was true, and it stays true — what changes is that it no longer
     * leads. The page really does carry the cinema date, the cast, the runtime
     * and the trailer, and it really does re-check every day, so the
     * description opens with those and closes on the honest part. No invented
     * date, no implied platform: a reader who clicks finds exactly what the
     * snippet promised.
     */
    /* The streaming description opens with the question as it is typed
       ("jeevan bheema yojana movie on which ott") and answers it in the
       next three words, then says what else is on the page. */
    description:
      streaming.length && !upcoming
        ? `Which OTT is ${named} on? ${on} — streaming now in India. Cast, runtime, trailer and similar films. ${BRAND}.`
        : streaming.length
          ? `${named} ${hedged ? 'is expected on' : 'lands on'} ${on} in India on ${opensOn} — cast, runtime, certificate and trailer. ${BRAND}.`
          : streamsOn
            ? `${named} ${hedged ? 'is expected to start streaming on' : 'starts streaming on'} ${landsOn} from ${landsDate}, after cinemas on ${opensOn}. Cast, runtime and trailer. ${BRAND}.`
            : upcoming
            ? est?.tag
              ? `${named} opens in Indian cinemas on ${opensOn}; OTT ${est.tag}, based on ${ottEstimate.basis.films} similar releases. Cast, runtime and trailer. ${BRAND}.`
              : `${named} opens in Indian cinemas on ${opensOn} — cast, runtime, certificate and trailer, plus its OTT date the day it lands. ${BRAND}.`
            : est?.tag
              ? `${named} OTT release date: ${est.headline.replace(/^Expected/, 'expected')}, based on ${ottEstimate.basis.films} similar releases. In cinemas since ${opensOn}. Cast and trailer. ${BRAND}.`
              : est?.phase === 'late'
                /* Was "the OTT release date here the day it is announced" —
                   which tells a searcher there is nothing to find, and at #2
                   for its query 98% believed it. Say where it stands. */
                ? `${named} OTT release date: not announced yet, and running later than the usual ${weeksLabel(ottEstimate.days)} for ${ottEstimate.basis.language ? lname(ottEstimate.basis.language) : 'Indian'} films. In cinemas since ${opensOn}. Cast, trailer and the date the moment it lands. ${BRAND}.`
                : `${named} OTT release date and where to watch it online: in cinemas since ${opensOn}, streaming date not announced yet. Cast, runtime and trailer. ${BRAND}.`,
    /**
     * The heading asked "When is X coming to OTT?" even when the answer block
     * directly beneath it said "Streaming now on Netflix" — the page
     * contradicting itself in its own h1, on the one state where the reader
     * has already found what they came for.
     */
    h1:
      streaming.length && !upcoming
        ? `Where to watch ${r.title}`
        : streaming.length
          ? `When does ${r.title} start streaming?`
          : upcoming
            ? `When does ${r.title} release?`
            : `When is ${r.title} coming to OTT?`,
    lede: answer,
    facts:
      `<p><strong>${
        inCinemas
          ? upcoming
            ? 'In cinemas from'
            : 'In cinemas'
          : upcoming
            ? 'Streaming from'
            : withinMemory
              ? 'Streaming since'
              : r.kind === 'series'
                ? 'First aired'
                : 'Released'
      }:</strong> ${esc(opensOn)}</p>` +
      /* "Expected on" in the facts list too, where the lede hedges: this line
         is the one a reader scans for the answer, and it read "Watch on:
         Netflix" under a sentence saying the platform had not confirmed it. */
      (inCinemas ? '' : `<p><strong>${hedged ? 'Expected on' : 'Watch on'}:</strong> ${esc(on || 'streaming')}</p>`) +
      (est?.fact ? `<p><strong>Expected on OTT:</strong> ${esc(est.fact)}</p>` : '') +
      (langs.length ? `<p><strong>Language:</strong> ${esc(langs.join(', '))}</p>` : '') +
      (r.genres?.length ? `<p><strong>Genre:</strong> ${esc(r.genres.join(', '))}</p>` : '') +
      (r.certification ? `<p><strong>Certificate:</strong> ${esc(r.certification)}</p>` : '') +
      (r.runtimeMinutes ? `<p><strong>Runtime:</strong> ${esc(r.runtimeMinutes)} min</p>` : '') +
      (shownScore(r) ? `<p><strong>Rating:</strong> ${esc(shownScore(r))}</p>` : ''),
    body:
      `<section><h2>What it's about</h2><p>${esc(r.synopsis)}</p></section>` +
      (r.cast?.length ? `<section><h2>Cast</h2><p>${esc(r.cast.join(' · '))}</p></section>` : '') +
      (alsoThatWeek.length
        ? `<section><h2>${
            inCinemas
              ? upcoming
                ? 'Also opening that week'
                : 'Also in cinemas that week'
              : 'Also landing that week'
          }</h2><ul>` +
          siblingMarkup(alsoThatWeek) +
          `</ul></section>`
        : '') +
      /* The back catalogue's only sibling section, and the reason its pages
         stop depending on /streaming. Headed by language, because that is what
         the ring is grouped by and a heading that does not describe its list is
         worse than none. */
      (() => {
        const near = (ring.get(r.id) ?? []).filter((x) => !alsoThatWeek.some((w) => w.id === x.id));
        if (!near.length) return '';
        /* Only name the language when the list is actually in it. A title
           pooled into the by-kind ring has neighbours from other languages, and
           a heading promising otherwise would be the one thing this section
           must not do. */
        const lang = ringedByKind.has(r.id) ? '' : langs[0];
        return (
          `<section><h2>More ${lang ? `${esc(lang)} ` : ''}titles worth watching</h2><ul>` +
          siblingMarkup(near) +
          `</ul></section>`
        );
      })(),
  });
}

/**
 * Two pages may never claim the same path.
 *
 * Platform ids and language names are both flat slugs, which keeps the URLs
 * clean and means a future platform called "Hindi" — or a language whose name
 * matches a platform id — would silently overwrite one page with the other and
 * leave a link pointing at the wrong content. Cheaper to fail the build.
 */
const seen = new Set();
for (const pg of pages) {
  if (seen.has(pg.path)) throw new Error(`Two pages both claim /${pg.path}`);
  seen.add(pg.path);
}

for (const pg of pages) await renderPage(pg, pages);

/**
 * The sitemap now lists pages that genuinely exist.
 *
 * It used to advertise a URL per week when every one of them served the same
 * document — a crawler was offered seven URLs, found one behind them, and had
 * six entries' worth of reason to trust the file less. Each entry here has its
 * own path, its own prerendered content and its own canonical.
 */
/**
 * One date per URL, and the date that URL last changed.
 *
 * Every entry used to carry the build date, so all 354 claimed to have changed
 * today — and then the refresh went daily and they would have claimed it every
 * day. That is the sitemap a crawler learns to discount: if everything always
 * changed, the field carries no information, and Google says as much. Worse,
 * it wastes the budget on the 300 pages that did not move and spends nothing
 * extra on the four that did.
 *
 * `changedAt` comes from the archive, which compares each row against its last
 * version on the fields a reader would notice — see SIGNIFICANT in
 * archive.mjs. A title page takes its own row's date. A list page takes the
 * newest date among the rows it lists, because that is when the list it prints
 * last changed: /netflix is stale until a Netflix title moves.
 *
 * The build date is the floor, not the answer. A page with no dated rows
 * behind it — or a build running before the archive has ever been written —
 * gets the feed's own date rather than nothing, which is what the whole file
 * used to be.
 */
const built = feed.generatedAt.slice(0, 10);
const changedAt = new Map(
  (archived ?? []).filter((t) => t.changedAt).map((t) => [t.id, t.changedAt]),
);
const lastmodFor = (pg) => {
  const dates = (pg.rows ?? []).map((r) => changedAt.get(r.id)).filter(Boolean);
  if (!dates.length) return built;
  const newest = dates.reduce((a, b) => (a > b ? a : b));
  /* Never ahead of the build that published it: a clock skew or a hand-edited
     archive should not produce a sitemap claiming tomorrow. */
  return newest > built ? built : newest;
};

const sitemap =
  `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
  pages
    /* A page may opt out while it has nothing to show. It stays built, linked
       and reachable; it is only the invitation that is withheld. Undefined
       means yes, so every page that has never thought about it is listed. */
    .filter((pg) => pg.sitemap !== false && pg.index !== false)
    .map(
      (pg) =>
        `  <url><loc>${esc(`${SITE_URL}/${pg.path}`)}</loc><lastmod>${lastmodFor(pg)}</lastmod>` +
        /* The calendar pages really do turn over daily now; a title page waits
           for its film to do something. Google ignores this field either way,
           so the only thing at stake is whether the file tells the truth. */
        `<changefreq>${pg.group === 'root' || pg.group === 'week' ? 'daily' : 'weekly'}</changefreq>` +
        `<priority>${pg.path === '' ? '1.0' : pg.group === 'week' ? '0.5' : '0.8'}</priority></url>`,
    )
    .join('\n') +
  `\n</urlset>\n`;
await writeFile(resolve(ROOT, 'dist/sitemap.xml'), sitemap);

/**
 * Stamp each title page's slug onto its row in the shipped feed.
 *
 * The app resolves /ott-release-date/<slug> by looking for this field rather
 * than slugifying titles itself. Two implementations of the slug rule would
 * drift on the first title with a colon in it, and the failure would be
 * silent: the page exists, the link points at it, and the app renders nothing.
 */
/* And each film's OTT window, so the app's title page and sheet show the
   estimate the prerendered page was built with. */
for (const w of feed.weeks) {
  for (const r of w.releases) {
    const e = estimateById.get(r.id);
    if (e) r.ottEstimate = e;
    else delete r.ottEstimate;
  }
}
await writeFile(FEED, JSON.stringify(feed));
await writeFile(resolve(ROOT, 'dist/data/most-searched.json'), JSON.stringify({ titles: mostSearched }));

/**
 * The back catalogue as the browser needs it, which is half of what it is.
 *
 * Reported: "the now streaming page lags and is slow". Measured on a
 * throttled mid-range phone — 86% of this site's traffic is mobile — the
 * /streaming route pulled 2,475 KB and took 15 seconds to settle, of which
 * catalogue.json alone was 1,475 KB.
 *
 * The loader's own comment said "it is a quarter of a megabyte". It was, once.
 * The catalogue has since grown to 1,810 titles and nobody re-measured, which
 * is the whole lesson: the number in the comment was load-bearing and stale.
 *
 * What comes out, and why it is safe to drop:
 *
 *   synopsis, backdropUrl   738 KB between them, and CatalogueSheet already
 *                           re-fetches both from /api/title the moment a
 *                           sheet opens. They were paying 738 KB on every
 *                           visit to pre-fill one title somebody might tap.
 *   tiers, popularity,      162 KB that no client code reads at all —
 *   baseWeek, baseRank,     bookkeeping from the catalogue build that was
 *   prevPopRank             being shipped to every phone by accident.
 *
 * What stays and why: `cast`, because globalSearch matches actor names
 * against it and dropping it would quietly break searching for a star, which
 * is exactly the kind of silent regression this file keeps producing.
 *
 * Written beside the full file rather than over it. build-seo reads
 * dist/data/catalogue.json for synopses when it builds title pages, and
 * eval.mjs grades against it; trimming in place would have starved both and
 * the damage would have shown up as missing page content, not as an error.
 */
const BROWSE_DROP = ['synopsis', 'backdropUrl', 'tiers', 'popularity', 'baseWeek', 'baseRank', 'prevPopRank'];
if (catalogueFile) {
  const slim = {
    ...catalogueFile,
    titles: catalogueFile.titles.map((r) => {
      const out = { ...r };
      for (const k of BROWSE_DROP) delete out[k];
      return out;
    }),
  };
  const before = JSON.stringify(catalogueFile).length;
  const after = JSON.stringify(slim).length;
  await writeFile(resolve(ROOT, 'dist/data/browse.json'), JSON.stringify(slim));
  console.log(
    `     browse.json: ${(after / 1024).toFixed(0)} KB for the browser, down from ` +
      `${(before / 1024).toFixed(0)} KB (${Math.round((1 - after / before) * 100)}% smaller)`,
  );
}
/* And the catalogue, carrying the slugs stamped above. Without this the app
   loads /streaming, finds no slug on any row and renders 658 titles that do
   not link to the pages this build just wrote for them. */
if (catalogueFile) await writeFile(CATALOGUE, JSON.stringify(catalogueFile));

/**
 * And onto the archive, which is the only record a page can have.
 *
 * Exactly the drift the comment above warns about, arriving the first time two
 * films shared a name. The collision rule gave the older Spark /spark-2026,
 * this stamped that onto the feed, and the archive — where that row actually
 * lives, its week having rolled out of the feed window — kept nothing. Anything
 * reading the archive then slugified the title itself, got `spark`, and
 * concluded the published page had no row behind it. The grader caught it and
 * refused to publish, which is the system working, but the page was fine and
 * the record was wrong.
 *
 * Only rows that gained or changed a slug are written, so a build that resolves
 * nothing leaves the file untouched and the commit step has nothing to say.
 */
/**
 * How many former URLs a page keeps a redirect for.
 *
 * Google drops a 301 source from its index once it has seen the redirect a
 * few times, so these are not needed forever — but they are needed for longer
 * than a title stays interesting, and each costs one line in a text file.
 * Four is more renames than any real title here has had; the cap exists so a
 * title that flaps between two spellings cannot grow the file without limit.
 */
const SLUG_HISTORY = 4;

let restamped = 0;
for (const r of archived) {
  const slug = slugFor(r.id);
  if (slug && r.slug !== slug) {
    /*
     * This loop is where a page's URL changes, so it is where the old one
     * has to be written down.
     *
     * It had been overwriting r.slug and keeping no record of what it was.
     * On 3 October TMDB shortened "Toxic: A Fairy Tale for Grown-ups" to
     * "Toxic", slugFor returned something new, this line restamped it, and
     * the URL carrying 36% of the site's clicks and four weeks of ranking
     * stopped existing — with nothing left anywhere to build a redirect
     * from. Five more went the same way in the four refreshes before it.
     *
     * Worth recording where the first attempt at this fix went, because it
     * is the same mistake twice in one day: it put the history in
     * archive.mjs, on the reasoning that the archive is what persists. But
     * archive.mjs merges feed rows, feed rows carry no slug, so
     * `existing.slug === merged.slug` there always and the branch could
     * never fire — the identical shape to the cinema guard that tested a
     * condition the bug it was written for could not produce. The place
     * that changes a thing is the only place that can remember what it was.
     */
    if (r.slug) {
      const seen = [...(r.slugWas ?? []), r.slug].filter((s) => s !== slug);
      r.slugWas = [...new Set(seen)].slice(-SLUG_HISTORY);
    }
    r.slug = slug;
    restamped++;
  }
}
if (restamped) {
  const path = resolve(ROOT, 'data/archive.json');
  const stored = JSON.parse(await readFile(path, 'utf8'));
  stored.titles = archived;
  await writeFile(path, JSON.stringify(stored));
  console.log(`     stamped the published slug onto ${restamped} archive row(s)`);
}

/**
 * Every URL this site has ever published for a page, pointed at where that
 * page lives now.
 *
 * Written after the restamp above on purpose. Generated before it, a rename
 * would not get its redirect until the *next* build — which is a whole deploy
 * cycle of the old URL answering 200 with the app shell, and a soft 404 is
 * the worst of the available outcomes: Google neither follows it nor drops it
 * quickly, it just stops trusting the path.
 *
 * A renamed film is not a new page and must not look like one. 301 is the
 * only thing that tells Google to move the ranking rather than start again.
 *
 * Cloudflare's asset server reads this file, and `env.ASSETS.fetch()` applies
 * it from inside the Worker exactly as it applies _headers and html_handling
 * — see wrangler.jsonc, where that same property is what makes
 * drop-trailing-slash work. Whether it really does is the one thing here that
 * cannot be settled locally, so scripts/live-audit.mjs asks production.
 */
const slugOwner = new Set(
  pages
    .filter((pg) => pg.path?.startsWith('ott-release-date/'))
    .map((pg) => pg.path.slice('ott-release-date/'.length)),
);
const slugRedirects = [];
for (const r of archived) {
  if (!r.slug || !r.slugWas?.length) continue;
  for (const old of r.slugWas) {
    if (old === r.slug) continue;
    /*
     * A slug this page used to own, and somebody else owns now, is not a
     * redirect — it is a hijack.
     *
     * The first version of this shipped without the check and generated 11
     * rules, 8 of which pointed a *working* page at a different film. They
     * were not renames at all. They were disambiguation: two films share a
     * title, the older one gained a year (`don` -> `don-2006`), and the bare
     * slug stayed with the other film. Redirecting it would have sent
     * everyone looking for the 2022 Drishyam 2 to the 2021 one, permanently,
     * which is what a 301 means.
     *
     * So ownership is tested against the pages actually built, not inferred
     * from the rename. A former URL earns a redirect only while nothing else
     * answers to it.
     */
    if (slugOwner.has(old)) continue;
    slugRedirects.push(`/ott-release-date/${old} /ott-release-date/${r.slug} 301`);
  }
}
const redirects = [...new Set(slugRedirects)].sort();
await writeFile(
  resolve(ROOT, 'dist/_redirects'),
  `# Generated by scripts/build-seo.mjs — do not edit.\n` +
    `# Former URLs of pages whose title changed. See the comment in that file.\n` +
    `${redirects.join('\n')}\n`,
);

/**
 * The same build id at a URL, because meta tags are unreachable on a phone.
 *
 * Confirming which build is live otherwise means view-source, which iOS Safari
 * does not offer — so the question "did my fix deploy?" got answered by
 * squinting at whether some visual change appeared, which is exactly the guess
 * this is meant to remove. Opening /build.txt answers it in a tab: a commit
 * means this build is live, a 404 means it is not.
 */
await writeFile(
  resolve(ROOT, 'dist/build.txt'),
  `commit ${buildSha}\nbuilt  ${new Date().toISOString()}\n`,
);

/**
 * Open to crawlers, except the two things that are not pages.
 *
 * `Allow: /` stays the rule, because everything this site publishes is meant
 * to be found. Two paths under it are not publications and never were:
 *
 *   /api/   the six JSON routes the Worker answers — search, title, person,
 *           browse, watchdog, subscribe. Nothing links to them, so nothing is
 *           likely to crawl them, but a JSON body indexed against this domain
 *           is a page in the index that is not a page on the site.
 *   /diag   the diagnostics page and the probe script beside it, which exist
 *           to tell one reader why their network ate the bundle. Deliberately
 *           absent from the sitemap already; this says the same thing to a
 *           crawler that guesses.
 *
 * A prefix, not a wildcard: "/diag" covers /diag and /diag-probe.js, which is
 * both of them and nothing else.
 *
 * Nothing broader belongs here. A Disallow line is the cheapest way to delete
 * a site from Google, it fails silently, and the most specific matching rule
 * wins — so a careless prefix outranks the Allow above it and takes real pages
 * with it. scripts/eval.mjs checks every sitemap URL against these rules for
 * exactly that reason.
 */
await writeFile(
  resolve(ROOT, 'dist/robots.txt'),
  `User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /diag\n\nSitemap: ${SITE_URL}/sitemap.xml\n`,
);

/**
 * The manifest names the app on a phone home screen, and it is a static file in
 * public/ — so it is the one remaining place the brand could be left stale after
 * a rename. Rewrite it here from the same constant rather than trust a copy.
 */
const MANIFEST = resolve(ROOT, 'dist/manifest.webmanifest');
const manifest = JSON.parse(await readFile(MANIFEST, 'utf8'));
manifest.name = `${BRAND} — ${HEADLINE}`;
manifest.short_name = BRAND;
await writeFile(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);

/**
 * The week's email, shipped where the Worker can read it.
 *
 * `npm run digest` writes email/ at the repo root, which is right for a human
 * pasting it into Gmail and useless to the Worker: the welcome message it
 * sends a new subscriber has to come from somewhere at request time, and the
 * only thing a Worker can read cheaply is its own asset bundle.
 *
 * Copying rather than moving the source of truth. The digest stays committed
 * at the root where the docs say it is, and this puts a copy behind
 * /email/ so env.ASSETS.fetch can reach it. It is rebuilt by the same refresh
 * that rebuilds the calendar, so the welcome mail is always the current week
 * without a second thing to remember.
 *
 * Carries noindex (see public/_headers): it is a mail body, not a page, and
 * the site has spent enough of today closing duplicate copies of itself.
 */
const EMAIL_SRC = resolve(ROOT, 'email');
const EMAIL_OUT = resolve(ROOT, 'dist', 'email');
let emailed = 0;
try {
  await mkdir(EMAIL_OUT, { recursive: true });
  for (const name of ['latest.html', 'latest.txt', 'subject.txt', 'meta.json']) {
    await writeFile(resolve(EMAIL_OUT, name), await readFile(resolve(EMAIL_SRC, name), 'utf8'));
    emailed++;
  }
} catch {
  // A build on a checkout where the digest has never been generated should
  // still produce a site. The Worker treats a missing body as "no welcome
  // mail this time" rather than as a failed signup.
}

/**
 * Counted by walking the groups that exist rather than naming them.
 *
 * The hand-written version listed six groups and silently stopped adding up
 * the moment a seventh was added — it reported 126 pages and then itemised
 * 122, which is the kind of discrepancy nobody reads closely enough to catch.
 */
const byGroup = new Map();
for (const p of pages) byGroup.set(p.group, (byGroup.get(p.group) ?? 0) + 1);
const tallied = [...byGroup].map(([g, n]) => `${n} ${g}`).join(', ');
console.log(
  `SEO: build ${buildSha.slice(0, 8)}\n` +
    `     home titled "${title}" — ${rows.length} releases\n` +
    `     ${pages.length} pages: ${tallied}\n` +
    `     sitemap, robots.txt, JSON-LD with breadcrumbs` +
    (emailed ? `\n     ${emailed} email files for the welcome send` : `\n     no digest found — welcome mail will be skipped`),
);
