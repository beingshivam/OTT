/**
 * Is every platform this week's calendar names one TMDB itself says, for India?
 *
 * The calendar takes a platform from several places: TMDB's India watch
 * providers (the strongest), a TV show's network, a release note on the
 * theatrical record, and data/upcoming-ott.json for dates announced before
 * TMDB knows them. All of them are real sources, but only the first says the
 * title is on that service in India *today*. A site whose whole promise is
 * "where to watch it" should know, every week, how much of what it is saying
 * rests on that and how much is still an announcement.
 *
 * So this asks TMDB again, for the week the feed calls current and the one
 * before, and sorts every India row three ways:
 *
 *   confirmed    TMDB's India providers (or India theatrical release dates,
 *                for cinemas) list it now
 *   announced    the platform came from a network, a release note or the
 *                hand-placed file, and TMDB's India providers have nothing to
 *                say either way yet — normal before and on release day (a
 *                hand-placed row with no TMDB id lands here too)
 *   contradicted TMDB lists India providers for the title and ours is not
 *                among them
 *
 * It reports; it does not rewrite the feed. A row that is contradicted is the
 * one a person should look at, and the run log and the refresh report say
 * which. `--strict` makes a contradiction fail the step, for whoever wants
 * the refresh to refuse to publish on one.
 *
 * Output: a markdown summary on stdout (the refresh report embeds it), and
 * the same in $GITHUB_STEP_SUMMARY when Actions provides one.
 */

import { readFile, appendFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmdb, requireToken, mapPool } from './tmdb.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REGION = 'IN';
const STRICT = process.argv.includes('--strict');

requireToken();

const feed = JSON.parse(await readFile(resolve(ROOT, 'public/data/releases.json'), 'utf8'));
const src = await readFile(resolve(ROOT, 'src/data/platforms.ts'), 'utf8');

/* Same reading of the registry as fetch-releases.mjs, so the two cannot
   disagree about which TMDB provider is which platform. */
const platforms = [...src.matchAll(/\{\s*id:\s*'([^']+)'[\s\S]*?tmdb:\s*\[([^\]]*)\][\s\S]*?regions:\s*\[([^\]]*)\](.*)/g)].map(
  ([, id, ids, , rest]) => ({
    id,
    tmdb: ids.split(',').map((n) => Number(n.trim())).filter(Number.isFinite),
    theatrical: /theatrical:\s*true/.test(rest),
  }),
);
const providerToPlatform = new Map(platforms.flatMap((p) => p.tmdb.map((t) => [t, p.id])));
const theatricalId = platforms.find((p) => p.theatrical)?.id ?? 'theatres';

const asOf = feed.asOf ?? new Date().toISOString().slice(0, 10);
const at = feed.weeks.findIndex((w) => w.start <= asOf && asOf <= w.end);
if (at < 0) {
  console.log(`::error title=No current week in the feed::The feed has no week containing ${asOf}.`);
  process.exit(1);
}
const weeks = feed.weeks.slice(Math.max(0, at - 1), at + 1);
const rows = weeks.flatMap((w) => w.releases.map((r) => ({ ...r, week: w.id }))).filter((r) => r.regions?.includes(REGION));

function tmdbRef(id) {
  const m = /^([mt])-(\d+)/.exec(String(id));
  return m ? { isMovie: m[1] === 'm', id: m[2] } : null;
}

async function indiaProviders(ref) {
  const data = await tmdb(`/${ref.isMovie ? 'movie' : 'tv'}/${ref.id}/watch/providers`);
  const scoped = data.results?.[REGION];
  if (!scoped) return null;
  return new Set(
    [...(scoped.flatrate ?? []), ...(scoped.free ?? []), ...(scoped.ads ?? [])]
      .map((p) => providerToPlatform.get(p.provider_id))
      .filter(Boolean),
  );
}

async function indiaTheatrical(ref) {
  if (!ref.isMovie) return false;
  const data = await tmdb(`/movie/${ref.id}/release_dates`);
  const scoped = (data.results ?? []).find((r) => r.iso_3166_1 === REGION);
  /* 2 limited, 3 theatrical. */
  return Boolean(scoped?.release_dates?.some((d) => d.type === 2 || d.type === 3));
}

const verdicts = { confirmed: [], announced: [], contradicted: [] };

const { results } = await mapPool(rows, 6, async (r) => {
  const ref = tmdbRef(r.id);
  if (!ref) return { r, kind: 'announced', why: 'hand-placed, no TMDB id to check against' };
  let providers;
  let theatrical = false;
  try {
    providers = await indiaProviders(ref);
    if (r.platforms.includes(theatricalId)) theatrical = await indiaTheatrical(ref);
  } catch (err) {
    return { r, kind: 'announced', why: `TMDB did not answer (${err.message})` };
  }
  const missing = [];
  let unknownYet = false;
  for (const p of r.platforms) {
    if (p === theatricalId) {
      if (!theatrical) missing.push('in cinemas (no India theatrical date)');
      continue;
    }
    if (!providers) unknownYet = true;
    else if (!providers.has(p)) missing.push(p);
  }
  if (missing.length && providers && providers.size) {
    return { r, kind: 'contradicted', why: `TMDB India lists ${[...providers].join(', ')}; not ${missing.join(', ')}` };
  }
  if (missing.length || unknownYet) {
    return { r, kind: 'announced', why: r.namedBy ? `from the ${r.namedBy}` : 'not on TMDB India providers yet' };
  }
  return { r, kind: 'confirmed' };
});

for (const v of results.filter(Boolean)) verdicts[v.kind].push(v);

const line = (v) => `  - ${v.r.title} · ${v.r.platforms.join(', ')} · week ${v.r.week}${v.why ? ` — ${v.why}` : ''}`;
const report = [
  `**Platform check** (TMDB India, weeks ${weeks.map((w) => w.id).join(' and ')}): ` +
    `${verdicts.confirmed.length} confirmed, ${verdicts.announced.length} announced, ${verdicts.contradicted.length} contradicted`,
  ...(verdicts.contradicted.length ? ['- Contradicted, worth a look:', ...verdicts.contradicted.map(line)] : []),
  ...(verdicts.announced.length ? ['- Announced, not yet on TMDB India providers:', ...verdicts.announced.slice(0, 15).map(line)] : []),
].join('\n');

console.log(report);
if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);

if (verdicts.contradicted.length) {
  console.log(
    `::warning title=Platforms TMDB does not confirm::${verdicts.contradicted.length} row(s) name a platform TMDB India does not list for them: ` +
      verdicts.contradicted.slice(0, 5).map((v) => `${v.r.title} (${v.r.platforms.join(', ')})`).join('; '),
  );
  if (STRICT) process.exit(1);
}
