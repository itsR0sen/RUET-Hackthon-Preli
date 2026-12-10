const DHAKA_TS_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\+06:00$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isValidCalendarDate(year, month, day) {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

/**
 * Validates YYYY-MM-DDTHH:MM:SS+06:00 strictly, including calendar dates.
 */
export function isValidDhakaTimestamp(str) {
  if (typeof str !== "string") return false;
  const m = DHAKA_TS_RE.exec(str);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (!isValidCalendarDate(year, month, day)) return false;
  if (hour < 0 || hour > 23) return false;
  if (minute < 0 || minute > 59) return false;
  if (second < 0 || second > 59) return false;
  return true;
}

/**
 * Validates YYYY-MM-DD calendar date strictly.
 */
export function isValidDateString(str) {
  if (typeof str !== "string") return false;
  const m = DATE_RE.exec(str);
  if (!m) return false;
  return isValidCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]));
}

/**
 * Parses an ISO+06:00 timestamp string to whole epoch seconds.
 */
export function parseTsToSec(ts) {
  return Math.floor(Date.parse(ts) / 1000);
}

/**
 * Extracts Dhaka hour (0-23) directly from YYYY-MM-DDTHH:MM:SS+06:00.
 */
export function getDhakaHour(ts) {
  return Number(ts.slice(11, 13));
}

/**
 * Extracts Dhaka hourly bucket key e.g. "2026-12-10T23".
 */
export function getDhakaHourKey(ts) {
  return ts.slice(0, 13);
}

/**
 * Computes calendar day difference in Dhaka between event.ts and YYYY-MM-DD date.
 */
export function getDhakaCalendarDayDiff(ts, firstSeenDate) {
  const curY = Number(ts.slice(0, 4));
  const curM = Number(ts.slice(5, 7));
  const curD = Number(ts.slice(8, 10));
  const fsY = Number(firstSeenDate.slice(0, 4));
  const fsM = Number(firstSeenDate.slice(5, 7));
  const fsD = Number(firstSeenDate.slice(8, 10));
  const curDayMs = Date.UTC(curY, curM - 1, curD);
  const firstDayMs = Date.UTC(fsY, fsM - 1, fsD);
  return Math.floor((curDayMs - firstDayMs) / 86400000);
}
