// Trading hours by date, in one place for the server and the page (all times IST, minutes after midnight).
// From 7 December 2026 index and stock derivatives trade until 15:45, but index contracts expiring that day stop at 15:30,
// and an expiring index contract settles on the index worked out from its shares' average prices of 15:00 to 15:30
// (SEBI circular HO/47/11/11(3)2025-MRD-POD2/I/23843/2026 of 15 Oct 2026, paras 4.2.4, 4.2.5, 4.9.1 and 6.1; NSE/SURV/77779
// gives 15:30 as the moment of expiry). The index itself still trades continuously to 15:30; a closing auction to about
// 15:40 then sets its official close.
// Dates before that keep the app's 15:30. (From 3 August to 6 December 2026 the exchanges in fact ran F&O until 15:40; the
// app never did, so what it recorded and replays for those days ends at 15:30.)
export const OPEN = 9 * 60 + 15;
export const INDEX_CLOSE = 15 * 60 + 30; // end of the index's continuous trading, and the moment a contract expires
export const LONGER_FROM = '2026-12-07';
const FO_CLOSE = [['0000-00-00', INDEX_CLOSE], [LONGER_FROM, 15 * 60 + 45]];
const IST = 19800e3;

// When options stop trading on a date, and when one contract does: expiring today means 15:30.
export function foClose(date) { let m = INDEX_CLOSE; for (const [from, close] of FO_CLOSE) if (date >= from) m = close; return m; }
export const contractClose = (expiry, date) => (expiry === date ? INDEX_CLOSE : foClose(date));
// Moments as epoch ms: a minute of a date, the end of the options day, and a contract's expiry.
export const timeOn = (date, minute) => Date.parse(`${date}T00:00:00+05:30`) + minute * 60e3;
export const foCloseTime = (date) => timeOn(date, foClose(date));
export const expiryTime = (expiry) => timeOn(expiry, INDEX_CLOSE);
export const clock = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

// Where a moment falls: { date, minute, weekday (Monday to Friday), close, open }. Holidays are not known here.
export function sessionAt(ms) {
  const d = new Date(ms + IST), date = d.toISOString().slice(0, 10), minute = d.getUTCHours() * 60 + d.getUTCMinutes(), wd = d.getUTCDay();
  const weekday = wd >= 1 && wd <= 5, close = foClose(date);
  return { date, minute, weekday, close, open: weekday && minute >= OPEN && minute < close };
}
// Between the index's close and the options' close, on dates that have such a gap.
export const inLateSession = (ms) => { const s = sessionAt(ms); return s.open && s.minute >= INDEX_CLOSE; };
export const LATE_NOTE = 'Options trade until 3:45 pm. The index and contracts expiring today stopped at 3:30 pm.';
// The app settles against an index level it can see, not the exchange's 15:00–15:30 average of share prices.
export const settlesOnAverage = (expiry) => expiry >= LONGER_FROM;
