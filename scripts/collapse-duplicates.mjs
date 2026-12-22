/**
 * One row per id, whatever put a second one there.
 *
 * Every duplicate so far has had its own cause and its own fix (repeat cinema
 * listings, carried-forward curated rows, 418 gaining Netflix on two weeks),
 * and each one stopped the whole refresh at the grading step, because a
 * calendar that lists the same film twice is wrong. Wrong, but not worth six
 * days of a frozen site: the grader refused 418 from 22 to 28 November and the
 * board sat on the previous week the whole time.
 *
 * So the feed is made unique before anything grades it. The first sighting
 * wins, since weeks run oldest first and that is the opening; any platform a
 * later copy had is kept, so nothing the duplicate knew is lost.
 *
 * Except one way of keeping it. Ray Gunn (20 Dec) opened in cinemas and then
 * turned up a fortnight later under the same id carrying Netflix. Folding that
 * service onto the cinema row made a row in cinemas and streaming at once
 * inside the theatrical floor, the one contradiction the grader exists to
 * refuse, so this pass created the failure it was written to prevent. A
 * later copy's service is therefore never folded onto a cinema row that is
 * still inside its run. It becomes that film's streaming arrival (`<id>~ott`,
 * in its own week, the shape every other arrival has) or, where that arrival
 * is already on the board, it is simply dropped as the duplicate it is.
 */
import { contradicts } from './cinema-window.mjs';

export function collapseDuplicates(weeks, today) {
  const allIds = new Set(weeks.flatMap((w) => w.releases.map((r) => String(r.id))));
  const firstById = new Map();
  const collapsed = [];
  const split = [];
  for (const week of weeks) {
    week.releases = week.releases.filter((r) => {
      const id = String(r.id);
      const first = firstById.get(id);
      if (!first) {
        firstById.set(id, r);
        return true;
      }
      const added = (r.platforms ?? []).filter((p) => !first.platforms.includes(p));
      const folded = { ...first, platforms: [...first.platforms, ...added] };
      if (added.length && contradicts(folded, today)) {
        const streaming = (r.platforms ?? []).filter((p) => p !== 'theatres');
        const ottId = `${id}~ott`;
        if (streaming.length && !allIds.has(ottId)) {
          r.id = ottId;
          r.platforms = streaming;
          allIds.add(ottId);
          firstById.set(ottId, r);
          split.push(`${id} (${r.title}) in week ${week.id}`);
          return true;
        }
      } else {
        first.platforms.push(...added);
      }
      collapsed.push(`${id} (${r.title}) in week ${week.id}`);
      return false;
    });
  }
  return { collapsed, split };
}
