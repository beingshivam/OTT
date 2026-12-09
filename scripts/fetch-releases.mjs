#!/usr/bin/env node
/**
 * Rebuilds public/data/releases.json from TMDB.
 *
 * Why a build-time pull instead of calling TMDB from the browser:
 *   - the API key never ships to a client,
 *   - the site is a static file that a CDN can cache and serve instantly,
 *   - and if TMDB is down on a Friday morning, last week's file still serves.
 *
 * Usage:  npm run refresh   (reads .env; TMDB_TOKEN in the environment also works)
 *          node scripts/fetch-releases.mjs [--weeks-back 3] [--weeks-ahead 4]
 *
 * The token is a TMDB v4 "API Read Access Token" from
 * https://www.themoviedb.org/settings/api
 */

import { writeFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { callCount, requireToken, tmdb } from './tmdb.mjs';
import { contradicts, outOfCinemas } from './cinema-window.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/* Overridable so the pipeline can be exercised against a stubbed TMDB without
 * writing over the real calendar — see scripts/fetch-releases.test.mjs. The
 * default is the only path anything in production uses. */
const OUT = process.env.FEED_OUT
  ? resolve(process.env.FEED_OUT)
  : resolve(ROOT, 'public/data/releases.json');
const IMG = 'https://image.tmdb.org/t/p';

const REGIONS = (process.env.REGIONS ?? 'IN,US').split(',').map((r) => r.trim()).filter(Boolean);

const args = process.argv.slice(2);
const argNum = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? Number(args[i + 1]) : fallback;
};
// A release calendar is read forwards more than backwards — "what's coming" is
// the question people bring to it — so the window leans ahead.
const WEEKS_BACK = argNum('weeks-back', 3);
const WEEKS_AHEAD = argNum('weeks-ahead', 4);

/**
 * Cinema reaches further back than streaming, because the two decay at
 * completely different rates and the old symmetric window modelled them as if
 * they did not.
 *
 * A streaming release is a point event with a safety net: the title drops, and
 * from then on it is permanently available and permanently in the catalogue. Its
 * week ageing out of the feed costs nothing, because /streaming still carries
 * it. A cinema release is the opposite — it has a *run*, typically four to eight
 * weeks, during which it is the thing people are actually going out to watch,
 * and it is in no catalogue at all, because a film in cinemas has no streaming
 * provider by definition. So when its week aged out of a three-week window it
 * stopped existing on this site entirely, while still playing down the road.
 *
 * Measured on the 7 Sep feed: 29 films were showing in Indian cinemas, present
 * in the data, reachable only by stepping back through the week arrows, and
 * none of them was in the catalogue. Three weeks later they would have been
 * gone. That is the gap this closes.
 *
 * Only the cinema pass runs for these extra weeks — see buildWeek's cinemaOnly.
 * Re-running the streaming discovery over old weeks would cost calls to
 * rediscover titles the catalogue already holds.
 */
const THEATRE_WEEKS_BACK = argNum('theatre-weeks-back', 6);

/**
 * Cinema listings are sorted by popularity, and one page is where the titles
 * anyone is waiting for live. A second page mostly adds long-tail regional
 * bookings — up to eighty rows a week across both regions, against a board that
 * carries about twenty in total — which would bury the streaming columns rather
 * than inform anyone.
 */
const THEATRICAL_PAGES = 1;

/**
 * How far back a cinema listing's own release date may sit before it counts as
 * a revival rather than a release.
 *
 * Asking TMDB what is in cinemas this week returns repertory screenings too — a
 * 1999 Princess Mononoke, a 2019 Avengers: Endgame. They really are showing,
 * but this is a calendar of what is *new*, and old films carry a decade of
 * accumulated votes, so they walked straight to the top of the highlighted
 * scores and pushed the week's actual releases out of view.
 *
 * A year is deliberately generous: a film can premiere at a festival or in one
 * state months before it opens elsewhere, and that is a genuine release for the
 * audience seeing it. Only the clear revivals are dropped.
 */
const REPERTORY_DAYS = 365;

requireToken();


// ---------------------------------------------------------------- registry --

/**
 * Mirror of src/data/platforms.ts, parsed at run time so the two can never drift.
 * Keeping one source of truth beats keeping two in sync by hand.
 */
async function loadPlatforms() {
  const src = await readFile(resolve(ROOT, 'src/data/platforms.ts'), 'utf8');
  const rows = [...src.matchAll(/\{\s*id:\s*'([^']+)'[\s\S]*?tmdb:\s*\[([^\]]*)\][\s\S]*?regions:\s*\[([^\]]*)\](.*)/g)];
  return rows.map(([, id, tmdb, regions, rest]) => ({
    id,
    tmdb: tmdb.split(',').map((n) => Number(n.trim())).filter(Boolean),
    regions: [...regions.matchAll(/'([^']+)'/g)].map((m) => m[1]),
    // Cinema is not a watch provider, so it carries no TMDB ids and is filled
    // from the theatrical release dates instead.
    theatrical: /theatrical:\s*true/.test(rest),
    // How much of this audience could act on the badge — see the field's own
    // comment in platforms.ts. Defaulting to 2 rather than throwing: a new
    // platform added without one should rank in the middle, not crash the
    // refresh or silently lead every row.
    rank: Number((/\brank:\s*(\d)/.exec(rest) ?? [])[1] ?? 2),
  }));
}

// -------------------------------------------------------------------- http --


// -------------------------------------------------------------------- week --

const DAY = 86_400_000;
const iso = (d) => d.toISOString().slice(0, 10);

function weekStart(date) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  return new Date(d.getTime() - ((d.getUTCDay() + 2) % 7) * DAY);
}

/**
 * Every week the feed carries, oldest first, each flagged with whether it gets
 * the full build or only the cinema pass. Chronological order matters: the
 * repeat-listing collapse downstream treats the first sighting of a film as its
 * opening, so the extra cinema weeks have to lead, not trail.
 */
function weekIds() {
  const base = weekStart(new Date());
  const out = [];
  const back = Math.max(WEEKS_BACK, THEATRE_WEEKS_BACK);
  for (let i = -back; i <= WEEKS_AHEAD; i++) {
    out.push({ id: iso(new Date(base.getTime() + i * 7 * DAY)), cinemaOnly: i < -WEEKS_BACK });
  }
  return out;
}

// ------------------------------------------------------------------ mapping --

const GENRE_CACHE = new Map();
async function genreNames(kind, ids) {
  if (!GENRE_CACHE.has(kind)) {
    const { genres } = await tmdb(`/genre/${kind === 'movie' ? 'movie' : 'tv'}/list`);
    GENRE_CACHE.set(kind, new Map(genres.map((g) => [g.id, g.name])));
  }
  const map = GENRE_CACHE.get(kind);
  return (ids ?? []).map((id) => map.get(id)).filter(Boolean);
}

/** TMDB genre ids that tell us what a title actually is, beyond movie-vs-tv. */
function classify(isMovie, genres) {
  if (genres.includes('Documentary')) return 'documentary';
  if (genres.includes('Reality')) return 'reality';
  if (genres.includes('Animation') && !isMovie) return 'anime';
  return isMovie ? 'film' : 'series';
}

/** TMDB popularity is unbounded and long-tailed; squash it into a 0–100 heat. */
function heatFrom(popularity, voteAverage, voteCount) {
  const pop = Math.min(100, Math.log10(1 + (popularity ?? 0)) * 34);
  const quality = voteCount > 40 ? ((voteAverage ?? 0) / 10) * 25 : 0;
  return Math.round(Math.min(100, pop * 0.8 + quality));
}

/**
 * How few votes a score can rest on before it is noise rather than signal.
 *
 * This sat at 20, which is a sound bar for a global release and far too high
 * for the regional cinema this calendar is mostly made of — it left four out of
 * five titles with no score at all. Lowered so smaller films get one, with the
 * vote count carried alongside so the board can show a thinly-voted score
 * quietly instead of pretending it carries the same weight.
 */
const MIN_VOTES = 5;

function providerIndex(platforms) {
  const index = new Map();
  for (const p of platforms) for (const id of p.tmdb) index.set(id, p.id);
  return index;
}

// -------------------------------------------------------------------- fetch --

async function discover({ isMovie, region, from, to, page }) {
  const path = isMovie ? '/discover/movie' : '/discover/tv';
  const dateParams = isMovie
    ? { 'primary_release_date.gte': from, 'primary_release_date.lte': to }
    : { 'first_air_date.gte': from, 'first_air_date.lte': to };
  return tmdb(path, {
    ...dateParams,
    watch_region: region,
    with_watch_monetization_types: 'flatrate|free|ads',
    sort_by: 'popularity.desc',
    include_adult: false,
    page,
  });
}

/**
 * Films opening in cinemas that week, per region.
 *
 * Two problems fall out of the same gap. Discover was only ever asked for
 * titles that already have a streaming provider, and TMDB assigns providers
 * *after* a title is available — so every future week came back completely
 * empty, and a release calendar that cannot answer "what's out next Friday" has
 * failed at its one job. Meanwhile "In Theatres" was carried entirely by
 * hand-written rows that lived only inside the generated feed, so they were one
 * rebuild away from vanishing once their week aged out of the window.
 *
 * Theatrical dates are announced weeks ahead and TMDB carries them, keyed by
 * region. Asking for them fixes both: upcoming weeks fill up, and the cinema
 * column becomes real data instead of a hand-maintained list.
 *
 * `release_date` (not `primary_release_date`) with `region` is what respects a
 * country's own dates — a film out in India this week may have opened in the US
 * months ago. Types 2 and 3 are limited and wide theatrical.
 */
async function discoverTheatrical({ region, from, to, page }) {
  return tmdb('/discover/movie', {
    'release_date.gte': from,
    'release_date.lte': to,
    region,
    with_release_type: '2|3',
    sort_by: 'popularity.desc',
    include_adult: false,
    page,
  });
}

/**
 * Titles with a digital release date announced but no service yet.
 *
 * The same gap the theatrical pass exists to close, on the other side. Discover
 * is asked for titles that already carry a watch provider, and TMDB assigns
 * those on release day — so a film landing on OTT in three weeks is invisible
 * to it, and "Coming soon" came back as cinema listings and almost nothing
 * else. On a site called New on OTT that is the wrong week to be empty.
 *
 * TMDB does carry the date ahead of time: release type 4 is Digital, keyed by
 * region exactly like the theatrical types 2 and 3. What it will not tell us is
 * *where* — that arrives with the provider on release day — so these rows ship
 * with the date, which is the part people are actually searching for, and the
 * service marked unknown. The next refresh after the title lands replaces it
 * with the real platform, because the provider pass above runs first and wins.
 *
 * Movies only — there is no release-type filter for TV. Series come in through
 * discoverSeries below instead, which is a different question with a different
 * answer.
 */
async function discoverDigital({ region, from, to, page }) {
  return tmdb('/discover/movie', {
    'release_date.gte': from,
    'release_date.lte': to,
    region,
    with_release_type: '4',
    sort_by: 'popularity.desc',
    include_adult: false,
    page,
  });
}

/**
 * Series starting that week, whether or not anyone is streaming them yet.
 *
 * Every other TV query here goes through discover with a monetization filter,
 * which is a filter on *having a provider* — so it returns only what is already
 * out, and a future week had no series in it at all. That is most of what the
 * site was missing: 4–10 September carried Netflix 13 and Apple TV+ 4, and
 * 11–17 September carried Netflix 1.
 *
 * The worry about this query was that it "would return the world". It would,
 * unfiltered — so it is sorted by popularity, bounded to one page, and every
 * row must have a network the registry knows before it is written. A daytime
 * serial on a channel this site does not carry drops out at that gate rather
 * than at a page limit.
 *
 * `first_air_date` means brand-new series only. A returning season keeps its
 * original first-air date, so it is not in here; those are already on a
 * platform the reader knows and the provider pass picks them up once they land.
 */
async function discoverSeries({ region, from, to, page }) {
  return tmdb('/discover/tv', {
    'first_air_date.gte': from,
    'first_air_date.lte': to,
    watch_region: region,
    sort_by: 'popularity.desc',
    include_adult: false,
    page,
  });
}

/** One page: popularity-sorted, and the network gate below is the real bound. */
const SERIES_PAGES = 1;

/**
 * Shows with an episode airing that week, whatever year they started.
 *
 * The two TV queries above both ask by `first_air_date`, which is the date a
 * series first aired, so a returning season is invisible to both: Panchayat
 * Season 5 landed on Prime on 3 December and the site never listed it, because
 * Panchayat first aired in 2020. The comment on discoverSeries promised "the
 * provider pass picks them up once they land"; nothing did.
 *
 * `air_date` matches any episode in the window, which also returns every show
 * mid-season. The pass below keeps only the shows whose *season* premieres
 * that week. One query is popularity-wide and one is limited to Indian
 * languages, because a Hindi comedy like Panchayat does not reach the first
 * page of a worldwide popularity sort.
 */
async function discoverAiring({ region, from, to, page, languages }) {
  return tmdb('/discover/tv', {
    'air_date.gte': from,
    'air_date.lte': to,
    watch_region: region,
    with_watch_monetization_types: 'flatrate|free|ads',
    ...(languages ? { with_original_language: languages } : {}),
    sort_by: 'popularity.desc',
    include_adult: false,
    page,
  });
}

/** Original languages the second airing query asks for, as TMDB's OR list. */
const INDIAN_LANGUAGE_QUERY = 'hi|ta|te|ml|kn|bn|mr|pa|gu|or';

/** Pages per airing query: mid-season shows take most of each page. */
const AIRING_PAGES = 2;

/**
 * The season of a show that premieres inside the week, if one does.
 *
 * Season 0 is TMDB's "Specials" bucket and season 1 is the show itself, which
 * the series pass already owns, so only 2 and up count as a return.
 */
function returningSeason(detail, from, to) {
  return (detail?.seasons ?? []).find(
    (s) => s.season_number >= 2 && withinWeek(s.air_date, from, to),
  );
}

/**
 * What marks a streaming row's id apart from the cinema row of the same film.
 *
 * A title that opens in cinemas and later streams is two rows in two different
 * weeks, and both derive their id from the same TMDB number — so without this
 * the second silently overwrote the first when the archive merged, and 146
 * cinema listings went missing. It is an id namespace, not a platform: the row
 * itself always names a real service, or it is not written at all.
 *
 * scripts/build-seo.mjs pairs the two rows on this exact suffix.
 */
const DIGITAL_SUFFIX = 'ott';

/**
 * Every digital row that came back without a service, and what TMDB did have.
 *
 * Reported from the site: films released on OTT today showing "Platform TBA"
 * when their service was publicly announced. Adding the provider lookup did not
 * clear a single one of 137 rows — including 120 US rows, where TMDB's coverage
 * is not in doubt — and a result that clean is evidence about the question, not
 * about the network. This records which bucket TMDB actually had them in so the
 * next run answers it instead of me reasoning about it from here.
 */
const unplaced = [];

/** Platform id -> rank, filled once the registry is read. See bestPlatformFirst. */
const rankOf = new Map();

/** Cinema listings that turned out to be streaming too, for the run report. */
const landed = [];

/** Guessed platforms a provider has since confirmed — see the pass that asks. */
const confirmedGuesses = [];

/**
 * Guessed platforms whose claimed date has arrived with no provider behind
 * them. These are the rows that used to say "streaming now" on the strength of
 * a contributor's note, so the run prints them: a guess that keeps failing its
 * own date week after week is a source worth distrusting, and nobody could see
 * that before.
 */
const unconfirmed = [];

/**
 * Which source actually named each row, counted rather than assumed.
 *
 * I told the owner the studio lookup recovers about two rows in 142. It
 * recovered none, and I only found that out because the run happened to print
 * enough to check. A pass whose value nobody measures is a pass that stays in
 * the code long after it stopped earning its calls, so each one reports.
 */
const placedBy = { provider: 0, note: 0, studio: 0, network: 0 };

/** Series that reached a week but named no network, for the run report. */
const unplacedSeries = [];

/** Two pages is sixty of the most popular digital releases in a week, which is
 *  far more than any week actually has. The cap is a guard against a query that
 *  comes back broader than expected, not a limit anything real will hit. */
const DIGITAL_PAGES = 2;

/** True when a cinema listing is a revival rather than this week's release. */
function isRevival(releaseDate, weekStartIso) {
  if (!releaseDate) return false;
  const age = Date.parse(weekStartIso) - Date.parse(releaseDate);
  return Number.isFinite(age) && age > REPERTORY_DAYS * DAY;
}

function withinWeek(releaseDate, from, to) {
  if (!releaseDate) return false;
  const t = Date.parse(releaseDate);
  return Number.isFinite(t) && t >= Date.parse(from) && t <= Date.parse(to);
}

/**
 * Every way TMDB says a title can be watched here, kept apart by kind.
 *
 * providersFor answers the question the board asks — "is this on a service
 * somebody subscribes to" — and throws away everything else, which is right for
 * it and useless for working out *why* a title came back unplaced. TMDB's
 * release type 4 is "Digital", and digital is not a synonym for streaming: for
 * a great many titles it means a rental or purchase window opening on iTunes or
 * Amazon, which lands in the rent and buy buckets this site deliberately
 * ignores.
 *
 * So the digital pass reads all of them and records what it saw. A row showing
 * "Platform TBA" is then either a title TMDB genuinely has nothing for, or a
 * title it has only as a rental — and those are different problems with
 * different answers, which is not something to guess at from the outside.
 */
async function offersFor(id, region) {
  const empty = { subscription: [], rent: [], buy: [] };
  try {
    const data = await tmdb(`/movie/${id}/watch/providers`);
    const scoped = data.results?.[region];
    if (!scoped) return empty;
    const ids = (list) => (list ?? []).map((p) => p.provider_id);
    return {
      subscription: [...ids(scoped.flatrate), ...ids(scoped.free), ...ids(scoped.ads)],
      rent: ids(scoped.rent),
      buy: ids(scoped.buy),
    };
  } catch {
    return empty;
  }
}

/**
 * A service's name, in all the forms TMDB writes it.
 *
 * Three different fields carry a platform as free text — a production company,
 * a TV network, and the note attached to a release date — and none of them uses
 * the tidy label a watch provider does. "Disney+ Hotstar", "JioHotstar" and
 * "Jio Cinema" are one service; "Amazon MGM Studios" and "Prime Video" are
 * another.
 *
 * Order matters. "Disney+ Hotstar" contains both a Hotstar and a Disney+, and
 * it is Hotstar — so the more specific pattern is listed first and the first
 * match wins. Every result is then filtered against the registry, so a pattern
 * for a service the site does not carry can never put a row on it.
 */
const SERVICE_NAMES = [
  [/jio\s*hotstar|disney\+?\s*hotstar|hotstar|jio\s*cinema/i, 'jiohotstar'],
  [/netflix/i, 'netflix'],
  [/prime\s*video|amazon\s*(mgm\s*)?studios|amazon\s*original|^amazon$/i, 'prime'],
  [/sony\s*liv/i, 'sonyliv'],
  [/zee\s*5|zee\s*studios|zee\s*entertainment/i, 'zee5'],
  [/sun\s*nxt|sun\s*pictures/i, 'sunnxt'],
  [/apple\s*(tv\+?|studios|original)/i, 'appletv'],
  [/hbo|max\s*original/i, 'hbomax'],
  [/crunchyroll/i, 'crunchyroll'],
  [/hoichoi/i, 'hoichoi'],
  [/shudder/i, 'shudder'],
  [/lions\s*gate|lionsgate/i, 'lionsgate'],
  [/paramount\+/i, 'paramount'],
  [/peacock/i, 'peacock'],
  [/disney\+|disney\s*plus/i, 'disney'],
  [/hulu/i, 'hulu'],
  [/\baha\b/i, 'aha'],
  /*
   * The regional and free services, added with the registry they belong to.
   *
   * TMDB calls MX Player "Amazon MX Player", which looks like it should
   * collide with the Prime pattern above. Checked rather than assumed: it
   * does not, because that pattern's amazon branch is anchored (^amazon$)
   * and its others want "prime video", "amazon studios" or "amazon
   * original". So order is not load-bearing here — but the near miss is
   * worth recording, since mistaking one Amazon-prefixed service for
   * another is exactly how provider 1898 came to be labelled Lionsgate.
   */
  [/\bmx\s*player\b/i, 'mxplayer'],
  [/manorama\s*max/i, 'manoramamax'],
  [/shemaroo/i, 'shemaroome'],
  [/hungama/i, 'hungama'],
  [/epic\s*on\b/i, 'epicon'],
  [/chaupal/i, 'chaupal'],
  [/ap\s*international/i, 'apinternational'],
  [/namma\s*flix/i, 'nammaflix'],
  [/discovery\s*\+|discovery\s*plus/i, 'discoveryplus'],
  [/\bmubi\b/i, 'mubi'],
  [/tata\s*play|tata\s*sky/i, 'tataplay'],
];

/**
 * Every registry platform has a pattern here, checked at startup.
 *
 * ZEE5 was missing from the first version of this table, which would have gone
 * unnoticed: a ZEE5 title names its service in a note, matches nothing, and is
 * dropped exactly like a title nobody can place. Silent under-coverage of one
 * platform is the hardest kind of gap to see from the outside — the site simply
 * never mentions ZEE5 and nothing anywhere says why.
 *
 * A missing pattern is a bug in this file rather than a data problem, so it
 * fails the run rather than warning into a log nobody reads.
 */
function assertEveryServiceNamed(platforms) {
  const covered = new Set(SERVICE_NAMES.map(([, id]) => id));
  const missing = platforms
    .filter((p) => !p.theatrical && !covered.has(p.id))
    .map((p) => p.id);
  if (missing.length) {
    throw new Error(
      `SERVICE_NAMES has no pattern for: ${missing.join(', ')}. ` +
        'A platform with no pattern can never be named from a note, a network ' +
        'or a studio, so its titles would be dropped without a trace.',
    );
  }
}

/** The services named in a piece of free text, keeping only ones the site has. */
function servicesIn(texts, known) {
  const hits = new Set();
  for (const text of texts) {
    if (!text) continue;
    for (const [pattern, service] of SERVICE_NAMES) {
      if (pattern.test(text)) {
        hits.add(service);
        break; // First match wins — see the ordering note above.
      }
    }
  }
  return [...hits].filter((s) => known.has(s));
}

/**
 * One detail call per title for the whole run, not one per week per region.
 *
 * A series runs across several weeks and both regions, and the film passes ask
 * about the same title from more than one place. Without this the network
 * lookup below would triple the run's call count on its own.
 */
const detailCache = new Map();
async function detailFor(kind, id) {
  const key = `${kind}-${id}`;
  if (!detailCache.has(key)) {
    detailCache.set(
      key,
      tmdb(`/${kind}/${id}`).catch(() => null),
    );
  }
  return detailCache.get(key);
}

/**
 * Who made it, when nobody will say who is carrying it.
 *
 * A platform that commissioned a film is where that film lands, and TMDB knows
 * the production company long before it knows the provider. Weaker evidence
 * than a watch provider — a studio is where a title came from, not where it is
 * — so it only runs after the provider lookup has come back empty.
 *
 * I claimed this recovers about two rows in 142. That number came from the same
 * rule running inside enrichment and I carried it over without re-measuring; on
 * the first real run here it recovered *nothing*. It is kept because it is one
 * cached call and occasionally right, not because it is load-bearing. The two
 * passes below are the ones that had to be added.
 */
async function studioFor(id, known) {
  const detail = await detailFor('movie', id);
  if (!detail) return [];
  return servicesIn(
    (detail.production_companies ?? []).map((c) => c.name),
    known,
  );
}

/**
 * The platform, written on the release date itself.
 *
 * TMDB's per-country release dates each carry a free-text `note`, and for a
 * digital release that is very often exactly the thing nobody else will say:
 * "Netflix", "Prime Video", "JioHotstar". It is the only field on any endpoint
 * that names a service *before* the title is available, because a distributor
 * types it in when the date is announced rather than a robot deriving it from
 * availability.
 *
 * This was never read. The digital pass asked discover for the date and
 * watch/providers for the service, and the note sitting on the same record as
 * the date went unlooked-at while 140 rows a run were dropped for having no
 * service. Whatever it turns out to be worth, not reading it was not a
 * defensible place to give up.
 */
async function noteFor(id, region, known) {
  try {
    const data = await tmdb(`/movie/${id}/release_dates`);
    const scoped = data.results?.find((r) => r.iso_3166_1 === region);
    if (!scoped) return [];
    // Digital first; a note on the theatrical row is about a cinema chain.
    const notes = (scoped.release_dates ?? [])
      .filter((d) => d.type === 4)
      .map((d) => d.note);
    return servicesIn(notes, known);
  } catch {
    return [];
  }
}

/**
 * A series' network, which is known the day it is announced.
 *
 * The hole this fills is the one that showed up on screen: the week of 4
 * September carried Netflix 13 and Apple TV+ 4, and the week of 11 September
 * carried Netflix 1, with nothing at all beyond it. Series were the difference,
 * and they had no route into a future week at all — the provider pass asks
 * discover for titles with a monetization type, which means a title that
 * already has a provider, which means a title already out.
 *
 * A network is not a guess and does not wait for release day. Silo is Apple
 * TV+ from announcement; an Indian series on JioHotstar says so months ahead.
 * TMDB carries it on the series detail, and it is the same rule as everywhere
 * else here: it names a real service or the row is not written.
 */
async function networksFor(id, known) {
  const detail = await detailFor('tv', id);
  if (!detail) return [];
  return servicesIn(
    [...(detail.networks ?? []).map((n) => n.name), ...(detail.production_companies ?? []).map((c) => c.name)],
    known,
  );
}

async function providersFor(isMovie, id, region) {
  try {
    const data = await tmdb(`/${isMovie ? 'movie' : 'tv'}/${id}/watch/providers`);
    const scoped = data.results?.[region];
    if (!scoped) return [];
    return [...(scoped.flatrate ?? []), ...(scoped.free ?? []), ...(scoped.ads ?? [])].map(
      (p) => p.provider_id,
    );
  } catch {
    return [];
  }
}

/** Fold case and punctuation so a curated title and a discovered one compare equal. */
function normTitle(t) {
  return (t ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

async function buildWeek(weekId, platforms, index, cinemaOnly = false) {
  const cinema = platforms.find((p) => p.theatrical);
  const theatricalId = cinema?.id;
  const theatricalRegions = cinema?.regions ?? [];
  /* Only services the site can actually render a pill for. A studio match on a
     platform the registry has never heard of is a row nobody can click. */
  const registered = new Set(platforms.map((p) => p.id));

  const from = weekId;
  const to = iso(new Date(new Date(`${weekId}T00:00:00Z`).getTime() + 6 * DAY));
  /** @type {Map<string, any>} */
  const byId = new Map();

  for (const region of cinemaOnly ? [] : REGIONS) {
    for (const isMovie of [true, false]) {
      for (let page = 1; page <= 3; page++) {
        const data = await discover({ isMovie, region, from, to, page });
        if (!data.results?.length) break;

        for (const item of data.results) {
          const providerIds = await providersFor(isMovie, item.id, region);
          const mapped = [...new Set(providerIds.map((p) => index.get(p)).filter(Boolean))];
          if (!mapped.length) continue;

          const key = `${isMovie ? 'm' : 't'}-${item.id}`;
          const existing = byId.get(key);
          if (existing) {
            existing.platforms = [...new Set([...existing.platforms, ...mapped])];
            existing.regions = [...new Set([...existing.regions, region])];
            continue;
          }

          const genres = await genreNames(isMovie ? 'movie' : 'tv', item.genre_ids);
          byId.set(key, {
            id: key,
            title: item.title ?? item.name,
            kind: classify(isMovie, genres),
            platforms: mapped,
            languages: [item.original_language].filter(Boolean),
            genres,
            releaseDate: item.release_date ?? item.first_air_date ?? from,
            regions: [region],
            rating: item.vote_count >= MIN_VOTES ? Number(item.vote_average?.toFixed(1)) : undefined,
        votes: item.vote_count || undefined,
            heat: heatFrom(item.popularity, item.vote_average, item.vote_count),
            synopsis: item.overview || undefined,
            posterUrl: item.poster_path ? `${IMG}/w500${item.poster_path}` : undefined,
            backdropUrl: item.backdrop_path ? `${IMG}/w780${item.backdrop_path}` : undefined,
          });
        }
        if (page >= (data.total_pages ?? 1)) break;
      }
    }
  }

  // Cinema openings, folded in on the same keys so a film that is both showing
  // and streaming stays one row carrying both platforms rather than appearing
  // twice under two ids.
  if (theatricalId) {
    for (const region of REGIONS) {
      if (!theatricalRegions.includes(region)) continue;
      for (let page = 1; page <= THEATRICAL_PAGES; page++) {
        let data;
        try {
          data = await discoverTheatrical({ region, from, to, page });
        } catch {
          // One region's cinema listing failing should cost that listing, not
          // the whole week that has already been assembled above.
          break;
        }
        if (!data.results?.length) break;

        for (const item of data.results) {
          if (isRevival(item.release_date, from)) continue;

          const key = `m-${item.id}`;
          const existing = byId.get(key);
          if (existing) {
            existing.platforms = [...new Set([...existing.platforms, theatricalId])];
            existing.regions = [...new Set([...existing.regions, region])];
            continue;
          }

          const genres = await genreNames('movie', item.genre_ids);
          byId.set(key, {
            id: key,
            title: item.title ?? item.name,
            kind: classify(true, genres),
            platforms: [theatricalId],
            languages: [item.original_language].filter(Boolean),
            genres,
            // TMDB returns the film's *primary* release date, which for a
            // staggered rollout is an earlier country's. Left as-is it put the
            // row outside its own week, and the poster view — which buckets by
            // day within the week — dropped it on the floor entirely: 9% of
            // rows were invisible there. Anything outside the window is pinned
            // to the week's Friday instead.
            releaseDate: withinWeek(item.release_date, from, to) ? item.release_date : from,
            regions: [region],
            rating: item.vote_count >= MIN_VOTES ? Number(item.vote_average?.toFixed(1)) : undefined,
        votes: item.vote_count || undefined,
            heat: heatFrom(item.popularity, item.vote_average, item.vote_count),
            synopsis: item.overview || undefined,
            posterUrl: item.poster_path ? `${IMG}/w500${item.poster_path}` : undefined,
            backdropUrl: item.backdrop_path ? `${IMG}/w780${item.backdrop_path}` : undefined,
          });
        }
        if (page >= (data.total_pages ?? 1)) break;
      }
    }
  }

  /**
   * Announced digital dates, for weeks the provider pass cannot reach.
   *
   * Only forward of today, and only onto rows that came back with no streaming
   * service at all. A past week has real providers and they are strictly better
   * than "somewhere, eventually"; a row that already names Netflix must not
   * also claim an unknown service. So this adds a platform where there was
   * none, and never replaces one.
   *
   * Runs after the cinema fold on purpose. A film that opens in cinemas this
   * week and streams later is a cinema listing this week — and
   * inCinemasCannotBeStreaming below strips a streaming claim off any row
   * still inside its theatrical window anyway, which covers this one too.
   */
  if (!cinemaOnly && to >= TODAY) {
    for (const region of REGIONS) {
      for (let page = 1; page <= DIGITAL_PAGES; page++) {
        let data;
        try {
          data = await discoverDigital({ region, from, to, page });
        } catch {
          // As with cinema listings: one region failing costs that region, not
          // the week already assembled above.
          break;
        }
        if (!data.results?.length) break;

        for (const item of data.results) {
          // A digital date on a film from years ago is a re-release into a
          // catalogue, not a drop. Same bar the cinema pass uses.
          if (isRevival(item.release_date, from)) continue;

          /*
           * The date has to be in this week, not merely near it.
           *
           * Every other pass clamps a stray date to the start of the week it is
           * being built for, which is right when the row belongs here and the
           * date field is the wrong one. It is wrong here: discover returns a
           * film for a window its digital date is only adjacent to — a title
           * dated the 24th comes back for the week beginning the 25th as well —
           * and the clamp then invents a second release on the 25th. Spidey and
           * the Avengers, Thomas & Friends and Matchbox the Movie each shipped
           * twice with two different dates, and the week whose window actually
           * contains the date already has the row, correctly.
           */
          if (!withinWeek(item.release_date, from, to)) continue;

          /*
           * Ask who has it before saying nobody knows.
           *
           * This pass shipped without ever calling providersFor, and the
           * omission is not harmless: reported from the site, a film released
           * on OTT *today* wearing "Platform TBA" when its service had been
           * publicly announced for weeks. Of course it had been — a title
           * landing today is a title somebody is advertising.
           *
           * The provider pass above could not cover it. That one asks discover
           * for titles whose *primary* release date falls in the week, and a
           * film that opened in cinemas in August and streams in September has
           * its primary date in August, so it is never returned for the week it
           * actually lands in. This row is the only place that lookup can
           * happen, and it was the one place not doing it.
           *
           * What this lookup finds is the only thing that puts a row here now.
           * A digital date TMDB cannot place is dropped rather than labelled —
           * see below.
           */
          /*
           * Three sources, weakest last, each only asked when the one before
           * it came back empty.
           *
           * A watch provider is where the title is. A release note is where the
           * distributor said it would be, typed in when the date was announced
           * — the only one of the three that can answer before release day, and
           * the one this pass was not reading at all. A production company is
           * where it came from, which is the weakest of the three and is a
           * guess often enough to be last.
           */
          const offer = await offersFor(item.id, region);
          let known = [...new Set(offer.subscription.map((p) => index.get(p)).filter(Boolean))];
          let namedBy = known.length ? 'provider' : null;
          if (known.length) placedBy.provider++;
          if (!known.length) {
            known = await noteFor(item.id, region, registered);
            if (known.length) {
              placedBy.note++;
              namedBy = 'note';
            }
          }
          if (!known.length) {
            known = await studioFor(item.id, registered);
            if (known.length) {
              placedBy.studio++;
              namedBy = 'studio';
            }
          }
          if (!known.length) {
            /*
             * No service, no row. Not a placeholder — nothing.
             *
             * This shipped a synthetic platform for these rows and it was
             * rejected under all three names it was given: "Digital", then
             * "Platform TBA", then "Releasing on OTT". The last report is the
             * clearest — "only 1 in Netflix rest all in OTT, there should be
             * exact OTT names rather than this ambiguous thing" — and it is
             * right. A bucket labelled with the category is not an answer to
             * "where do I watch this"; it is the question repeated back.
             *
             * It was also load-bearing for a second defect. A row on a platform
             * that is not a platform belongs to neither rail — not the cinema
             * one, which is cinema listings, and not the streaming one, which
             * promises a service it can name — so filtering to it emptied the
             * band above the board. One fake platform, two complaints.
             *
             * Measured before deciding: TMDB names a service for 4 digital rows
             * out of 142, and the studio lookup above recovers 2 more. Both are
             * now spent by the time a row reaches this line, so this is not a
             * gap a better query closes. What names the rest is
             * data/upcoming-ott.json, by hand, for the handful of titles a week
             * anyone is actually waiting for — agreed with the owner that
             * smaller regional titles nothing can place are left out.
             *
             * Dropping them does cost the current week, which is always the
             * sparsest: providers are attached on or after release day, so a
             * Friday fills in behind itself over the following days. The feed
             * rebuilds every morning, so a title arrives late rather than never.
             */
            unplaced.push({ title: item.title ?? item.name, region, offer });
            continue;
          }

          /*
           * Past here the row names a real service, so what follows is only
           * about which row it belongs to.
           *
           * Dropping the unplaceable ones does cost coverage in the week that
           * matters most: TMDB attaches providers on or after release day, so
           * the current week is always sparse on its own Friday and fills in
           * behind itself. Three things carry that window instead, and none of
           * them is a label that says nothing — the re-check pass below, which
           * revisits cinema-only rows whose date has passed and moves them the
           * moment a service appears; data/upcoming-ott.json, for the titles a
           * person actually cares about; and the next daily run, since the feed
           * rebuilds every morning rather than once on Friday.
           */

          const key = `m-${item.id}`;
          const existing = byId.get(key);
          if (existing) {
            // Anything real beats an unknown, including a cinema listing —
            // a film in cinemas this week is not "coming to streaming".
            if (existing.platforms.length) {
              existing.regions = [...new Set([...existing.regions, region])];
              continue;
            }
            existing.platforms = known;
            if (namedBy !== 'provider') existing.namedBy = namedBy;
            existing.regions = [...new Set([...existing.regions, region])];
            continue;
          }

          const genres = await genreNames('movie', item.genre_ids);
          byId.set(key, {
            /*
             * Its own id, because it is its own calendar entry.
             *
             * byId is scoped to one week, so a film that opened in cinemas in
             * August and reaches OTT in September is deduplicated within each
             * week and duplicated across them — two rows carrying one id. That
             * breaks the feed's no-duplicate-ids invariant, and it broke the
             * title page too, which looks a film up by id and got whichever row
             * it happened to find.
             *
             * The two rows are both correct and both wanted: a cinema listing
             * in the week it opened, and a streaming date in the week it lands.
             * What was wrong was calling them the same thing. The suffix keeps
             * the TMDB id readable so enrichment still resolves it — see
             * tmdbRef in scripts/enrich-releases.mjs, which parses past it.
             */
            id: `${key}~${DIGITAL_SUFFIX}`,
            title: item.title ?? item.name,
            kind: classify(true, genres),
            platforms: known,
            /*
             * Where the platform on this row came from, when it did not come
             * from a watch provider.
             *
             * A provider is TMDB reporting availability. A release note is free
             * text a contributor typed, and a studio is an inference — both can
             * be wrong in a way a provider cannot, and being wrong here sends
             * somebody to a subscription they do not need. That is the exact
             * harm data/upcoming-ott.json refuses to risk by guessing, so a row
             * carrying a guess should say which guess it is rather than looking
             * identical to a fact. Absent on provider rows, which are the
             * default and need no note.
             */
            namedBy: namedBy === 'provider' ? undefined : namedBy,
            languages: [item.original_language].filter(Boolean),
            genres,
            // Guarded above: a row only reaches here when its date is in the week.
            releaseDate: item.release_date,
            regions: [region],
            rating: item.vote_count >= MIN_VOTES ? Number(item.vote_average?.toFixed(1)) : undefined,
            votes: item.vote_count || undefined,
            heat: heatFrom(item.popularity, item.vote_average, item.vote_count),
            synopsis: item.overview || undefined,
            posterUrl: item.poster_path ? `${IMG}/w500${item.poster_path}` : undefined,
            backdropUrl: item.backdrop_path ? `${IMG}/w780${item.backdrop_path}` : undefined,
          });
        }
        if (page >= (data.total_pages ?? 1)) break;
      }
    }
  }

  /*
   * Series starting this week, named by their network.
   *
   * See discoverSeries. This is the pass that was missing rather than broken:
   * nothing anywhere asked TMDB for a series that has not started streaming
   * yet, so every future week held films and no television whatsoever.
   */
  for (const region of cinemaOnly ? [] : REGIONS) {
    for (let page = 1; page <= SERIES_PAGES; page++) {
      const data = await discoverSeries({ region, from, to, page });
      if (!data.results?.length) break;

      for (const item of data.results) {
        if (!withinWeek(item.first_air_date, from, to)) continue;

        const key = `t-${item.id}`;
        const existing = byId.get(key);
        /* The provider pass already found it and knows where it actually is,
           which beats knowing who commissioned it. */
        if (existing?.platforms.length) {
          existing.regions = [...new Set([...existing.regions, region])];
          continue;
        }

        const nets = await networksFor(item.id, registered);
        if (!nets.length) {
          unplacedSeries.push({ title: item.name, region });
          continue;
        }
        placedBy.network++;

        if (existing) {
          existing.platforms = nets;
          existing.namedBy = 'network';
          existing.regions = [...new Set([...existing.regions, region])];
          continue;
        }

        const genres = await genreNames('tv', item.genre_ids);
        byId.set(key, {
          id: key,
          title: item.name,
          kind: classify(false, genres),
          platforms: nets,
          // A network is an inference like the others — see namedBy above.
          namedBy: 'network',
          languages: [item.original_language].filter(Boolean),
          genres,
          releaseDate: item.first_air_date,
          regions: [region],
          rating: item.vote_count >= MIN_VOTES ? Number(item.vote_average?.toFixed(1)) : undefined,
          votes: item.vote_count || undefined,
          heat: heatFrom(item.popularity, item.vote_average, item.vote_count),
          synopsis: item.overview || undefined,
          posterUrl: item.poster_path ? `${IMG}/w500${item.poster_path}` : undefined,
          backdropUrl: item.backdrop_path ? `${IMG}/w780${item.backdrop_path}` : undefined,
        });
      }
      if (page >= (data.total_pages ?? 1)) break;
    }
  }

  /*
   * New seasons of shows that started in an earlier year.
   *
   * See discoverAiring. A row per returning season, on an id of its own
   * (`t-<id>~s<n>`), so Season 5 is a calendar entry dated the day it lands
   * and never overwrites the show's own row in the archive.
   */
  for (const region of cinemaOnly ? [] : REGIONS) {
    const queries = [undefined, region === 'IN' ? INDIAN_LANGUAGE_QUERY : null].filter(
      (q) => q !== null,
    );
    for (const languages of queries) {
      for (let page = 1; page <= AIRING_PAGES; page++) {
        const data = await discoverAiring({ region, from, to, page, languages });
        if (!data.results?.length) break;

        for (const item of data.results) {
          // A show that started this week is the series pass's, not a return.
          if (withinWeek(item.first_air_date, from, to)) continue;
          const detail = await detailFor('tv', item.id);
          const season = returningSeason(detail, from, to);
          if (!season) continue;

          const key = `t-${item.id}~s${season.season_number}`;
          const existing = byId.get(key);
          if (existing) {
            existing.regions = [...new Set([...existing.regions, region])];
            continue;
          }

          let mapped = [
            ...new Set(
              (await providersFor(false, item.id, region)).map((p) => index.get(p)).filter(Boolean),
            ),
          ];
          let namedBy;
          if (!mapped.length) {
            mapped = await networksFor(item.id, registered);
            namedBy = 'network';
          }
          if (!mapped.length) continue;

          const genres = await genreNames('tv', item.genre_ids);
          byId.set(key, {
            id: key,
            title: `${item.name} Season ${season.season_number}`,
            kind: classify(false, genres),
            platforms: mapped,
            ...(namedBy ? { namedBy } : {}),
            languages: [item.original_language].filter(Boolean),
            genres,
            releaseDate: season.air_date,
            regions: [region],
            drop: { season: season.season_number },
            rating: item.vote_count >= MIN_VOTES ? Number(item.vote_average?.toFixed(1)) : undefined,
            votes: item.vote_count || undefined,
            heat: heatFrom(item.popularity, item.vote_average, item.vote_count),
            synopsis: season.overview || item.overview || undefined,
            posterUrl: (season.poster_path ?? item.poster_path)
              ? `${IMG}/w500${season.poster_path ?? item.poster_path}`
              : undefined,
            backdropUrl: item.backdrop_path ? `${IMG}/w780${item.backdrop_path}` : undefined,
          });
        }
        if (page >= (data.total_pages ?? 1)) break;
      }
    }
  }

  /*
   * Ask again about the films we already have.
   *
   * Every pass above asks "who has this" only about titles discover just
   * returned for this week. Nothing ever re-asks about a row already in the
   * feed — and a cinema listing from five weeks ago is the single most likely
   * title in the whole calendar to have just landed on OTT.
   *
   * Reported from the site: "I see a lot of movies and shows in the cinema rail
   * but those were supposed to be in their respective OTT platform." They were,
   * and the calendar had no way of finding out. The provider discovery is keyed
   * on primary release date, so a film that opened in August and reached
   * streaming in September is never returned for the week it streams in, and
   * its August row keeps saying "theatres" for as long as it is on the board.
   *
   * A film can be both, and the row says both — see the cinema and streaming
   * rails, which are built to overlap. This adds a platform and never removes
   * the cinema listing.
   *
   * "From five weeks ago" is the whole premise and was never in the condition.
   * It asked about everything already released, which on the day of release
   * means asking TMDB whether a film playing in cinemas this morning is also
   * streaming — a question with no true answer, and TMDB said Prime. That is
   * how Drishyam: The Conclusion got a Prime badge the day after it opened.
   * The window below is the premise, written down: a film is asked about once
   * it is old enough to have plausibly left cinemas, and not before.
   *
   * Bounded to rows with nothing but a cinema listing, so it costs one call per
   * film actually in question rather than one per row.
   */
  const stale = [...byId.values()].filter(
    (r) =>
      r.platforms.length === 1 &&
      r.platforms[0] === theatricalId &&
      outOfCinemas(r.releaseDate, TODAY),
  );
  for (const row of stale) {
    const m = /^m-(\d+)$/.exec(row.id);
    if (!m) continue;
    for (const region of row.regions ?? []) {
      const found = [
        ...new Set((await providersFor(true, Number(m[1]), region)).map((p) => index.get(p)).filter(Boolean)),
      ];
      if (found.length) {
        row.platforms = [...new Set([...row.platforms, ...found])];
        landed.push(`${row.title} → ${found.join(', ')}`);
        break;
      }
    }
  }

  /*
   * A guess whose day has come, asked about rather than left standing.
   *
   * The passes above name a platform from a watch provider when they can and
   * from something weaker when they cannot: free text on a release date, a
   * production company, a broadcaster. Those rows carry `namedBy` to say so,
   * and the comment on that field has always been right — each can be wrong
   * in a way a provider cannot, and being wrong sends a reader to a
   * subscription they do not need.
   *
   * A guess about the future is a fair thing to print. "Coming to ZEE5 on the
   * 26th" is what an announcement says and what a reader wants. The day it
   * claims is the day it stops being a forecast and becomes a statement about
   * now, and nothing was re-asking then — so the note stood unchallenged and
   * the board said a film was streaming on the strength of it.
   *
   * Reported from the site: Toxic: A Fairy Tale for Grown-ups, in "On OTT"
   * under a ZEE5 badge, dated today. TMDB has no India provider for it at all
   * — not subscription, not rent, not buy. The note was the only evidence and
   * it was wrong, or at least early. UNABOMBER, two cards along, was the same.
   *
   * So on or after its date, a guessed row gets one provider call:
   *
   *   found     — the platform is a fact now. Take TMDB's answer over the
   *               guess (it also corrects a guess that named the wrong
   *               service) and clear namedBy, so the row reads as confirmed
   *               everywhere.
   *   not found — leave the row and leave namedBy set. The title did release;
   *               this calendar's job is still to say so. What it must not do
   *               is claim you can watch it, and with namedBy intact the
   *               landed rail skips it and the sheet says "Expected on".
   *
   * Deliberately not a drop. The date is real and usually the thing somebody
   * came for; it is only the service that is unproven, and the display now
   * carries that distinction rather than the data having to hide the row.
   */
  const claimed = [...byId.values()].filter((r) => r.namedBy && r.releaseDate <= TODAY);
  for (const row of claimed) {
    const m = /^([mt])-(\d+)(?:~|$)/.exec(row.id);
    if (!m) continue;
    for (const region of row.regions ?? []) {
      const found = [
        ...new Set(
          (await providersFor(m[1] === 'm', Number(m[2]), region)).map((p) => index.get(p)).filter(Boolean),
        ),
      ];
      if (found.length) {
        row.platforms = found;
        delete row.namedBy;
        confirmedGuesses.push(`${row.title} → ${found.join(', ')}`);
        break;
      }
    }
    if (row.namedBy) {
      unconfirmed.push(`${row.title} (${row.releaseDate}) → ${row.platforms.join(', ')} [${row.namedBy}]`);
    }
  }

  const releases = [...byId.values()]
    .map(inCinemasCannotBeStreaming)
    .map(bestPlatformFirst)
    .sort((a, b) => (b.heat ?? 0) - (a.heat ?? 0));
  return { id: weekId, start: from, end: to, releases };
}

/**
 * Put the service most of this audience holds at the front of the row.
 *
 * Nine places in the UI render `platforms[0]` as *the* badge — the card, the
 * poster rail, the detail sheet, the share image. Until now that was whichever
 * pass happened to find a provider first, so a film on both Netflix and
 * Crunchyroll could wear either, decided by the order TMDB answered in.
 *
 * Sorting here rather than at those nine call sites, because nine copies of a
 * rule is nine chances to miss one, and the miss is silent — a wrong badge
 * still renders. The array is written once and every reader of it inherits
 * the order.
 *
 * This is ordering only. Whether a platform should be shown to a reader at
 * all is a question about their region, which a shared array cannot answer —
 * that stays in platformsFor() where the region is known.
 */
function bestPlatformFirst(row) {
  if ((row.platforms?.length ?? 0) < 2) return row;
  const rank = (id) => rankOf.get(id) ?? 2;
  return { ...row, platforms: [...row.platforms].sort((a, b) => rank(a) - rank(b)) };
}

/**
 * A film still playing in cinemas is not also on Prime.
 *
 * Reported from the site twice. The first time — "Drishyam: The Conclusion"
 * showing for 2 October with both a cinema listing and Prime Video — this
 * function was written, and it fixed it, and it expired the next morning.
 *
 * The reason is worth keeping, because the shape of the mistake matters more
 * than the instance. The guard tested `releaseDate > TODAY`: a provider on a
 * film that has not opened cannot be a fact, because there is nothing yet for
 * anyone to stream. True, and useless, because the pass that *adds* those
 * providers — the re-ask above — only ever runs on rows where
 * `releaseDate <= TODAY`. Guard and bug were in disjoint sets. It could never
 * fire on anything the bug could produce, and it passed every test and every
 * run on the strength of a case that never occurs.
 *
 * So the condition is no longer about whether the film has opened. It is about
 * whether it has had time to close, which is the thing the provider is
 * implicitly claiming. Inside the theatrical floor the claim is impossible and
 * is dropped; outside it, it stands.
 *
 * Deliberately narrow, as before. A future release with no cinema listing
 * keeps its platform — a streaming-only title announced for a date is real and
 * the calendar should carry it. Only the contradiction is removed: in cinemas
 * now, and somehow also streaming.
 *
 * This repairs as well as prevents. The re-ask gate stops new rows acquiring
 * the contradiction; this strips it off rows that already have it, including
 * ones written by an earlier run, so the feed heals on the next refresh rather
 * than waiting for every bad row to age out.
 */
const TODAY = new Date().toISOString().slice(0, 10);

function inCinemasCannotBeStreaming(row) {
  if (!contradicts(row, TODAY)) return row;
  const streaming = row.platforms.filter((p) => p !== 'theatres');
  console.log(
    `  ${row.title} (${row.releaseDate}) is still in cinemas — dropping ` +
      `${streaming.join(', ')}, which no provider can yet mean.`,
  );
  return { ...row, platforms: ['theatres'] };
}

/**
 * What's hot right now, independent of the release calendar. A title that came
 * out weeks ago and is peaking today is exactly what a weekly view misses, so
 * this comes from TMDB's own trending signal rather than from our rows.
 *
 * Only titles we can actually point at a platform are kept — "trending, but
 * nowhere you can watch it" is a dead end on a page whose job is where to watch.
 */
async function buildTrending(index) {
  const byId = new Map();

  // TMDB's trending list is global — there is no watch_region on it — so it is
  // fetched once and then tested against each region's providers. Fetching it
  // per region spent a call to get the same list back, and worse, the second
  // pass added the region to every title it had already seen without ever
  // checking whether it was watchable there: an India-only JioHotstar title
  // would claim to be streaming in the US.
  const { results = [] } = await tmdb('/trending/all/week');

  for (const region of REGIONS) {
    for (const item of results.slice(0, 20)) {
      if (item.media_type !== 'movie' && item.media_type !== 'tv') continue;
      const isMovie = item.media_type === 'movie';

      const providerIds = await providersFor(isMovie, item.id, region);
      const mapped = [...new Set(providerIds.map((p) => index.get(p)).filter(Boolean))];
      // Not watchable in this region: it earns neither a row nor this region.
      if (!mapped.length) continue;

      const key = `trend-${isMovie ? 'm' : 't'}-${item.id}`;
      const existing = byId.get(key);
      if (existing) {
        existing.platforms = [...new Set([...existing.platforms, ...mapped])];
        existing.regions = [...new Set([...existing.regions, region])];
        continue;
      }

      const genres = await genreNames(isMovie ? 'movie' : 'tv', item.genre_ids);
      byId.set(key, {
        id: key,
        title: item.title ?? item.name,
        kind: classify(isMovie, genres),
        platforms: mapped,
        languages: [item.original_language].filter(Boolean),
        genres,
        releaseDate: item.release_date ?? item.first_air_date ?? '',
        regions: [region],
        rating: item.vote_count >= MIN_VOTES ? Number(item.vote_average?.toFixed(1)) : undefined,
        votes: item.vote_count || undefined,
        heat: heatFrom(item.popularity, item.vote_average, item.vote_count),
        synopsis: item.overview || undefined,
        posterUrl: item.poster_path ? `${IMG}/w500${item.poster_path}` : undefined,
        backdropUrl: item.backdrop_path ? `${IMG}/w780${item.backdrop_path}` : undefined,
      });
    }
  }

  return [...byId.values()].sort((a, b) => (b.heat ?? 0) - (a.heat ?? 0)).slice(0, 12);
}

// --------------------------------------------------------------------- main --

const platforms = await loadPlatforms();
assertEveryServiceNamed(platforms);
for (const p of platforms) rankOf.set(p.id, p.rank);
const index = providerIndex(platforms);
const theatricalId = platforms.find((p) => p.theatrical)?.id;
console.log(`Mapped ${index.size} TMDB providers across ${platforms.length} platforms.`);

// Curated rows are hand-checked and cover regional titles TMDB's discover
// endpoints miss entirely, so a rebuild adds to them rather than replacing them.
const previous = await readFile(OUT, 'utf8')
  .then((raw) => JSON.parse(raw))
  .catch(() => ({ weeks: [] }));
/*
 * Carried forward, and deduplicated on the way.
 *
 * Curated rows come from the previous build, so any duplicate in it is
 * duplicated again on every run after — a defect that repairs itself only if
 * the carry-forward refuses to carry two of anything. One slipped in before the
 * hand-placed file matched on id, and matching on id alone would have updated
 * the first copy and left the second in place for ever.
 */
const curatedByWeek = new Map(
  previous.weeks.map((w) => {
    const seen = new Set();
    return [
      w.id,
      w.releases.filter((r) => r.sample && !seen.has(r.id) && (seen.add(r.id), true)),
    ];
  }),
);

/**
 * Streaming dates entered by hand, because nothing automated knows them.
 *
 * Measured: TMDB has a platform for four digital rows out of 142, and reading
 * the production company recovered two more. For Lust Stories 3 — a Netflix
 * anthology whose service was public the day it was announced — there is no
 * automated source at all, and the site was printing "Platform not announced"
 * about a platform that had very much been announced.
 *
 * Merged in as curated rows, so they use the machinery that already exists for
 * titles discover misses, and are superseded automatically: once the title
 * lands TMDB assigns a provider, the provider pass finds it, and the discovered
 * row replaces this one. A stale entry is overtaken rather than left to rot.
 *
 * Missing or malformed is not an error. This file is an optional improvement to
 * a calendar that has to keep building without it at two in the morning.
 */
const HAND_PLACED = resolve(ROOT, 'data/upcoming-ott.json');
const handPlaced = await readFile(HAND_PLACED, 'utf8')
  .then((raw) => JSON.parse(raw).titles ?? [])
  .catch(() => []);

let handAdded = 0;
for (const row of handPlaced) {
  if (!row?.title || !row.releaseDate || !row.platform) continue;
  if (!index.size || !platforms.some((p) => p.id === row.platform)) {
    console.log(`  skipping ${row.title}: "${row.platform}" is not a platform in the registry.`);
    continue;
  }
  const week = iso(weekStart(new Date(`${row.releaseDate}T00:00:00Z`)));
  const list = curatedByWeek.get(week) ?? [];
  /*
   * The previous feed already holds it.
   *
   * Curated rows are carried forward from the last build — that is what makes
   * them curated — so appending this file's rows on top added a second copy on
   * every refresh. Lust Stories 3 appeared twice within one run of finding out.
   * The id is derived from the title, so it is the same on both, and matching
   * on it means this file updates its own row rather than stacking on it.
   */
  const id = `hand-${normTitle(row.title).replace(/\s+/g, '-')}`;
  const at = list.findIndex((r) => r.id === id);
  const merged = {
    // Distinct from any discovered id, and stable so the archive keeps it.
    id,
    title: row.title,
    kind: row.kind ?? 'film',
    platforms: [row.platform],
    languages: row.languages ?? [],
    genres: row.genres ?? [],
    releaseDate: row.releaseDate,
    regions: row.regions ?? ['IN'],
    sample: true,
  };
  // Anything enrichment already attached to the existing row — poster,
  // synopsis, cast — is kept; this file owns only the facts it states.
  if (at >= 0) list[at] = { ...list[at], ...merged };
  else list.push(merged);
  curatedByWeek.set(week, list);
  handAdded++;
}
if (handAdded) console.log(`Merged ${handAdded} hand-placed streaming date(s).`);

/**
 * Streaming arrivals a finished week can no longer find for itself.
 *
 * An `~ott` row — a film reaching a service on a date of its own — comes only
 * from the digital pass, and the digital pass only runs for weeks that have
 * not ended (see `to >= TODAY` in buildWeek). The provider pass that stands in
 * for it afterwards asks discover by the film's *primary* release date, which
 * for anything that opened in cinemas is the theatrical one. So the day after
 * a week closed, every theatre-to-OTT arrival in it vanished from its calendar.
 *
 * Measured on 13 Nov: 146 arrivals across the eight weeks still in the feed,
 * Jailer 2 on Prime among them. Its only surviving row was the 15 Oct cinema
 * listing, now carrying Prime too, which is too old for "On OTT" and, being
 * streaming, excluded from "In cinemas" — so the week's biggest arrival was on
 * no rail at all. Haiwaan, I'm Game, Mirzapur: The Movie, the same.
 *
 * The archive kept every one of them, with when it was seen. A finished week
 * gets back the arrivals the archive holds for it, on one condition: the row
 * was still listed on or after its own date. That is the line between a film
 * that arrived and a guess that was withdrawn before the day came — Under My
 * Skin was last seen four days before its date and stays gone.
 *
 * Carried, not trusted further than it was. A row inferred from a release
 * note stays marked as inferred, unless the rebuilt feed now has the same film
 * on the same service from a real provider — then it is a confirmed arrival
 * and reads as one.
 */
const ARCHIVE_IN = resolve(ROOT, process.env.ARCHIVE_IN ?? 'data/archive.json');
const archived = await readFile(ARCHIVE_IN, 'utf8')
  .then((raw) => {
    const titles = JSON.parse(raw).titles ?? [];
    return Array.isArray(titles) ? titles : Object.values(titles);
  })
  .catch(() => []);
/* The feed's own fields. The archive adds bookkeeping of its own (when seen,
   popularity history, renames) that has no business in a calendar row. */
const FEED_FIELDS = [
  'id', 'title', 'kind', 'platforms', 'languages', 'genres', 'releaseDate', 'regions',
  'rating', 'votes', 'heat', 'synopsis', 'posterUrl', 'backdropUrl', 'imdbId',
  'runtimeMinutes', 'cast', 'director', 'trailerUrl', 'certification', 'theatrical',
  'origin', 'slug', 'imdbRating', 'imdbVotes', 'namedBy',
];
const arrivalsByWeek = new Map();
for (const r of archived) {
  if (!String(r.id).endsWith('~ott') || !r.weekId || r.sample || r.drop) continue;
  if (!r.platforms?.length || !r.releaseDate || !r.lastSeen || r.lastSeen < r.releaseDate) continue;
  const row = Object.fromEntries(FEED_FIELDS.filter((k) => r[k] !== undefined).map((k) => [k, r[k]]));
  const list = arrivalsByWeek.get(r.weekId) ?? [];
  list.push(row);
  arrivalsByWeek.set(r.weekId, list);
}

const restoredIds = new Set();
function restoreArrivals(week) {
  if (week.end >= TODAY) return 0;
  const present = new Set(week.releases.map((r) => r.id));
  const streamingTitles = new Set(
    week.releases.filter((r) => r.platforms.some((p) => p !== theatricalId)).map((r) => normTitle(r.title)),
  );
  let restored = 0;
  for (const row of arrivalsByWeek.get(week.id) ?? []) {
    if (present.has(row.id) || streamingTitles.has(normTitle(row.title))) continue;
    present.add(row.id);
    streamingTitles.add(normTitle(row.title));
    week.releases.push({ ...row });
    restoredIds.add(row.id);
    restored++;
  }
  return restored;
}

const weeks = [];
let restoredTotal = 0;
for (const { id, cinemaOnly } of weekIds()) {
  process.stdout.write(`Building week ${id}${cinemaOnly ? ' (cinema only)' : ''} … `);
  const week = await buildWeek(id, platforms, index, cinemaOnly);
  if (!cinemaOnly) restoredTotal += restoreArrivals(week);

  const curated = curatedByWeek.get(id) ?? [];
  if (curated.length) {
    // Drop a discovered row when a curated row already covers that title, so a
    // week never lists the same film twice under two different ids.
    const claimed = new Set(curated.map((r) => normTitle(r.title)));
    const fresh = week.releases.filter((r) => !claimed.has(normTitle(r.title)));
    week.releases = [...curated, ...fresh].sort((a, b) => (b.heat ?? 0) - (a.heat ?? 0));
    console.log(`${fresh.length} discovered + ${curated.length} curated`);
  } else {
    console.log(`${week.releases.length} releases`);
  }
  weeks.push(week);
}

/**
 * A film opens once. TMDB records several theatrical dates for one — a limited
 * run then a wide one, or a staggered rollout across states — and each of those
 * dates matches a different week window, so fifteen titles were being announced
 * as new releases two and three weeks running. Toxic: A Fairy Tale appeared on
 * both 21 Aug and 4 Sep. A calendar that says the same film is new twice is not
 * one anyone can trust.
 *
 * Weeks are already in chronological order, so the first sighting is the
 * opening and the rest are the run continuing. Only cinema-only rows collapse:
 * the same title showing in cinemas one week and landing on a streaming service
 * a fortnight later is two real events, and both belong on the calendar.
 */
const openedIn = new Set();
/*
 * The same row id is the same listing, whatever it has picked up since.
 *
 * The title check below only ever saw cinema-only rows, and the pass that asks
 * again about old cinema listings adds a platform to every copy it finds. So
 * 418, listed in cinemas on 16 and 23 October, reached Netflix, gained it on
 * both rows, stopped being cinema-only on both, and neither collapsed: the feed
 * carried m-1606527 twice and the grading step refused it from 22 November
 * on. A streaming arrival that is a separate event has its own `~ott` id and
 * never matches here.
 */
const openedIds = new Set();
let repeats = 0;
for (const week of weeks) {
  week.releases = week.releases.filter((r) => {
    if (r.platforms.includes(theatricalId)) {
      if (openedIds.has(r.id)) {
        repeats++;
        return false;
      }
      openedIds.add(r.id);
    }
    const cinemaOnly = r.platforms.length === 1 && r.platforms[0] === theatricalId;
    if (!cinemaOnly) return true;
    const key = normTitle(r.title);
    if (openedIn.has(key)) {
      repeats++;
      return false;
    }
    openedIn.add(key);
    return true;
  });
}
if (repeats) console.log(`Collapsed ${repeats} repeat cinema listing(s) to their opening week.`);

/* A restored arrival inferred from a note is confirmed once a real provider
   puts the same film on the same service anywhere in the rebuilt feed. */
if (restoredTotal) {
  const provided = new Map();
  for (const r of weeks.flatMap((w) => w.releases)) {
    if (r.namedBy) continue;
    const base = String(r.id).replace(/~ott$/, '');
    const set = provided.get(base) ?? new Set();
    for (const p of r.platforms) set.add(p);
    provided.set(base, set);
  }
  let confirmedNow = 0;
  for (const r of weeks.flatMap((w) => w.releases)) {
    if (!restoredIds.has(r.id) || !r.namedBy) continue;
    const real = provided.get(String(r.id).replace(/~ott$/, ''));
    if (real && r.platforms.every((p) => real.has(p))) {
      delete r.namedBy;
      confirmedNow++;
    }
  }
  console.log(
    `Restored ${restoredTotal} streaming arrival(s) to finished weeks from the archive` +
      (confirmedNow ? `, ${confirmedNow} now confirmed by a provider.` : '.'),
  );
}

/*
 * Last line of defence: one row per id, whatever put a second one there.
 *
 * Every duplicate so far has had its own cause and its own fix (repeat cinema
 * listings, carried-forward curated rows, 418 gaining Netflix on two weeks),
 * and each one stopped the whole refresh at the grading step, because a
 * calendar that lists the same film twice is wrong. Wrong, but not worth six
 * days of a frozen site: the grader refused 418 from 22 to 28 November and the
 * board sat on the previous week the whole time.
 *
 * So the feed is made unique here, before anything grades it. The first
 * sighting wins, since weeks run oldest first and that is the opening; any
 * platform a later copy had is kept on it, so nothing the duplicate knew is
 * lost. It is a warning, not a silent fix: the run log says which ids, so the
 * cause still gets found, but the calendar keeps publishing meanwhile.
 */
{
  const firstById = new Map();
  const collapsed = [];
  for (const week of weeks) {
    week.releases = week.releases.filter((r) => {
      const id = String(r.id);
      const first = firstById.get(id);
      if (!first) {
        firstById.set(id, r);
        return true;
      }
      for (const p of r.platforms ?? []) if (!first.platforms.includes(p)) first.platforms.push(p);
      collapsed.push(`${id} (${r.title}) in week ${week.id}`);
      return false;
    });
  }
  if (collapsed.length) {
    console.log(
      `::warning title=Duplicate rows collapsed::${collapsed.length} row(s) shared an id with an earlier week and were folded into it: ${collapsed.slice(0, 5).join('; ')}`,
    );
  }
}

process.stdout.write('Building trending … ');
const trending = await buildTrending(index);
console.log(`${trending.length} titles`);

const total = weeks.reduce((n, w) => n + w.releases.length, 0);
if (total === 0) {
  console.error('TMDB returned nothing at all — refusing to overwrite the feed with an empty file.');
  process.exit(1);
}

await mkdir(dirname(OUT), { recursive: true });
await writeFile(
  OUT,
  JSON.stringify(
    /* weeksBack: how many finished weeks got the full build rather than the
       cinema-only one, so eval knows which weeks must still hold their
       streaming arrivals (see "Streaming arrivals kept"). asOf: the day this
       run judged weeks finished by, which eval must use rather than its own. */
    { generatedAt: new Date().toISOString(), asOf: TODAY, source: 'tmdb', weeksBack: WEEKS_BACK, weeks, trending },
    null,
    2,
  ) + '\n',
);
console.log(`Wrote ${total} releases across ${weeks.length} weeks to ${OUT} (${callCount()} API calls).`);

/*
 * Why anything is still wearing "Platform TBA".
 *
 * Printed rather than inferred. The question — is TMDB silent about these
 * titles, or does it only have them as rentals — decides whether the fix is to
 * read another bucket or to stop claiming a date we cannot place, and guessing
 * between those two from the outside is how the last three hours went.
 */
if (landed.length) {
  console.log(
    `\n${landed.length} cinema listing(s) turned out to be streaming as well, and now say so:`,
  );
  for (const line of landed.slice(0, 12)) console.log(`  ${line}`);
}

if (confirmedGuesses.length) {
  console.log(
    `\n${confirmedGuesses.length} guessed platform(s) confirmed by a provider now their date has come:`,
  );
  for (const line of confirmedGuesses.slice(0, 12)) console.log(`  ${line}`);
}

/*
 * The ones whose date arrived and whose service never showed up.
 *
 * These are the rows that used to say "streaming now" on a contributor's
 * note. They still carry the date, which is usually the thing somebody came
 * for, but they no longer claim availability: the landed rail skips them and
 * the sheet says "Expected on". Printed because a source that keeps missing
 * its own date is worth distrusting, and until now nothing could see it.
 */
if (unconfirmed.length) {
  console.log(
    `\n${unconfirmed.length} guessed platform(s) past their date with no provider — shown as expected, not available:`,
  );
  for (const line of unconfirmed.slice(0, 12)) console.log(`  ${line}`);
}

console.log(
  `\nNamed by: provider ${placedBy.provider}, release note ${placedBy.note}, ` +
    `studio ${placedBy.studio}, network ${placedBy.network}.`,
);

/*
 * The Indian rows resting on a guess, listed so somebody can look.
 *
 * A watch provider is TMDB reporting availability. A release note is free text
 * a contributor typed and a studio is an inference — both can be wrong, and
 * wrong here sends a reader to a subscription they do not need. That is the
 * precise harm data/upcoming-ott.json refuses to risk, so the same standard
 * applies to a guess this script makes: it goes where it can be checked rather
 * than sitting in the feed looking like a fact.
 *
 * Indian rows only, and only the ones still ahead of their date. Those are the
 * ones a reader here acts on, and the ones no provider will confirm for weeks.
 */
{
  const TODAY_ISO = new Date().toISOString().slice(0, 10);
  const guessed = [];
  for (const w of weeks) {
    for (const r of w.releases) {
      if (!r.namedBy || r.namedBy === 'provider') continue;
      if (!r.regions?.includes('IN') || r.releaseDate < TODAY_ISO) continue;
      guessed.push(`${r.releaseDate}  ${r.platforms.join(',').padEnd(11)} ${r.namedBy.padEnd(8)} ${r.title}`);
    }
  }
  if (guessed.length) {
    console.log(
      `\n${guessed.length} upcoming Indian row(s) name a platform from a note, a studio or a ` +
        'network rather than a confirmed provider. Worth a glance — a wrong one sends somebody ' +
        'to a subscription they do not need:',
    );
    for (const g of guessed.slice(0, 20)) console.log(`  ${g}`);
  }
}

if (unplacedSeries.length) {
  console.log(
    `${unplacedSeries.length} series had no network the registry carries and were dropped.`,
  );
  for (const s of unplacedSeries.slice(0, 6)) console.log(`  ${s.region}  ${s.title}`);
}

if (unplaced.length) {
  const rentable = unplaced.filter((u) => u.offer.rent.length || u.offer.buy.length);
  console.log(
    `\n${unplaced.length} digital row(s) came back without a subscription service and were ` +
      `dropped. ${rentable.length} of them TMDB has as rent or buy only; ` +
      `${unplaced.length - rentable.length} it has nothing at all for. ` +
      `Anything here worth listing goes in data/upcoming-ott.json by hand.`,
  );
  // Indian rows first: those are the ones worth the owner's time to place.
  unplaced.sort((a, b) => (a.region === 'IN' ? 0 : 1) - (b.region === 'IN' ? 0 : 1));
  for (const u of unplaced.slice(0, 12)) {
    const where = u.offer.rent.length || u.offer.buy.length
      ? `rent ${JSON.stringify(u.offer.rent)} buy ${JSON.stringify(u.offer.buy)}`
      : 'nothing in any bucket';
    console.log(`  ${u.region}  ${u.title.slice(0, 42).padEnd(42)} ${where}`);
  }
}
