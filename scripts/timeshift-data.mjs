#!/usr/bin/env node
/**
 * Moves every date in the committed data forward by SHIFT_DAYS, for the
 * Future clock only (.github/workflows/future-clock.yml).
 *
 * The clock moves the calendar so that faults which arrive with a date can be
 * found before the date does. Moving the clock alone also ages the data: the
 * committed calendar reaches four weeks ahead, so five weeks out it has
 * nothing left to come, every card reads "5 weeks ago" and /upcoming is never
 * built. That failed the clock every Monday from 19 October with findings that
 * were all the test's own, and buried anything real under them.
 *
 * Shifting the data by the same amount keeps every relative fact as it is
 * today, the way the daily refresh keeps it in production, so the only thing
 * that changes is the calendar itself: the year, the month names, the week
 * labels. Week ids are Fridays, so the shift must be a whole number of weeks.
 *
 * Touches the working copy only. Refuses to run without SHIFT_DAYS so it can
 * never rewrite the data anywhere else.
 */
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DAYS = Number(process.env.SHIFT_DAYS ?? 0);
if (!DAYS || DAYS % 7) {
  console.error(`SHIFT_DAYS must be a whole number of weeks, got "${process.env.SHIFT_DAYS ?? ''}".`);
  process.exit(1);
}
const OFFSET = DAYS * 86_400_000;
const DATE = /^(\d{4}-\d{2}-\d{2})(T[\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/;

const shift = (s) => {
  const m = s.match(DATE);
  if (!m) return s;
  if (!m[2]) return new Date(Date.parse(`${m[1]}T00:00:00Z`) + OFFSET).toISOString().slice(0, 10);
  const t = Date.parse(s);
  return Number.isNaN(t) ? s : new Date(t + OFFSET).toISOString();
};

let changed = 0;
const walk = (v) => {
  if (typeof v === 'string') {
    const out = shift(v);
    if (out !== v) changed++;
    return out;
  }
  if (Array.isArray(v)) return v.map(walk);
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, val] of Object.entries(v)) out[DATE.test(k) ? shift(k) : k] = walk(val);
    return out;
  }
  return v;
};

async function* jsonFiles(dir) {
  for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* jsonFiles(p);
    else if (e.name.endsWith('.json')) yield p;
  }
}

let files = 0;
for (const dir of ['public/data', 'data']) {
  for await (const file of jsonFiles(resolve(ROOT, dir))) {
    const before = changed;
    const data = JSON.parse(await readFile(file, 'utf8'));
    await writeFile(file, JSON.stringify(walk(data)));
    if (changed > before) files++;
  }
}
console.log(`moved ${changed} dates in ${files} files forward ${DAYS} days`);
