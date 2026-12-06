/**
 * Date helpers.
 *
 * Workers always run in UTC, while the original Node app used the server's local
 * clock. To keep "local time" semantics, we work with "wall-clock dates": Date
 * objects whose UTC fields hold the local date/time in the configured timezone
 * (env.TIMEZONE). Always read them with getUTC*() methods.
 */

const formatters = new Map();

function getFormatter(timeZone) {
  if (!formatters.has(timeZone)) {
    formatters.set(timeZone, new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }));
  }
  return formatters.get(timeZone);
}

/** Current wall-clock time in `timeZone`, as a UTC-field Date. */
export function zonedNow(timeZone = 'UTC') {
  const parts = {};
  for (const p of getFormatter(timeZone).formatToParts(new Date())) parts[p.type] = p.value;
  return new Date(Date.UTC(
    Number(parts.year), Number(parts.month) - 1, Number(parts.day),
    Number(parts.hour), Number(parts.minute), Number(parts.second),
  ));
}

/** Wall-clock midnight of the given wall-clock date. */
function startOfDay(d) {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

/**
 * Returns the date of the next (or current) occurrence of dayOfWeek.
 * If today IS the game day but the game time has already passed, returns
 * next week's date so players can register for the upcoming game.
 * @param {number} dayOfWeek  0=Sunday … 6=Saturday
 * @param {string} playTime   "HH:MM" (24h), optional
 * @param {Date}   now        wall-clock now (from zonedNow)
 * @returns {Date} wall-clock midnight
 */
export function getNextSessionDate(dayOfWeek, playTime, now) {
  const today = startOfDay(now);
  let daysUntil = dayOfWeek - today.getUTCDay();
  if (daysUntil < 0) daysUntil += 7;

  if (daysUntil === 0 && playTime) {
    const [hh, mm] = playTime.split(':').map(Number);
    const gameTime = new Date(today);
    gameTime.setUTCHours(hh, mm, 0, 0);
    if (now >= gameTime) daysUntil = 7; // game is over: show next week
  }

  const d = new Date(today);
  d.setUTCDate(today.getUTCDate() + daysUntil);
  return d;
}

/**
 * Checks whether a given date falls within the team's season.
 * Handles seasons that wrap the year-end (e.g. Sept–May).
 */
export function isInSeason(date, seasonStart, seasonEnd) {
  const [sm, sd] = seasonStart.split('-').map(Number);
  const [em, ed] = seasonEnd.split('-').map(Number);
  const sv = sm * 100 + sd;
  const ev = em * 100 + ed;
  const cv = (date.getUTCMonth() + 1) * 100 + date.getUTCDate();
  return sv <= ev ? (cv >= sv && cv <= ev) : (cv >= sv || cv <= ev);
}

/** Formats a wall-clock Date as "YYYY-MM-DD". */
export function formatDate(date) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Returns the YYYY-MM-DD start/end of the current season for a team. */
export function getCurrentSeasonRange(team, now) {
  const year = now.getUTCFullYear();
  const [sm, sd] = team.season_start.split('-').map(Number);
  const [em, ed] = team.season_end.split('-').map(Number);
  const wraps = (sm * 100 + sd) > (em * 100 + ed);

  let startYear = year, endYear = year;
  if (wraps) {
    const cv = (now.getUTCMonth() + 1) * 100 + now.getUTCDate();
    if (cv >= sm * 100 + sd) endYear = year + 1;
    else startYear = year - 1;
  }
  return { start: `${startYear}-${team.season_start}`, end: `${endYear}-${team.season_end}` };
}

/** "YYYY-MM-DD" → "Saturday, December 6" */
export function formatSessionDate(dateStr) {
  const d = new Date(dateStr + 'T12:00:00Z');
  return d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' });
}
