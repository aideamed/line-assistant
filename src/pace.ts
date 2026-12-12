// When to talk to LINE. The scheduler wakes the service every minute; almost every wake-up ends without any LINE traffic.
// Nothing here is a fixed rhythm: gaps have a long tail, the quiet hours move from day to day, the contact lands at a random
// second, and the amount of history fetched per contact varies.
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const TZ = 8 * HOUR; // Asia/Taipei, no DST

/** stable pseudo-random 0..1 per (day, salt): the same all day long, different every day */
function dayRand(day: number, salt: number): number {
  let x = (day * 2654435761 + salt * 40503) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x45d9f3b) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x45d9f3b) >>> 0;
  return ((x ^ (x >>> 16)) >>> 0) / 2 ** 32;
}

/** quiet hours of the Taipei day containing t: start 00:15-02:00, end 06:15-08:00, different every day */
function quiet(t: number): { start: number; end: number } {
  const day = Math.floor((t + TZ) / DAY);
  const midnight = day * DAY - TZ;
  return { start: midnight + 15 * MIN + dayRand(day, 1) * 105 * MIN, end: midnight + 6 * HOUR + 15 * MIN + dayRand(day, 2) * 105 * MIN };
}

export const isNight = (t: number): boolean => {
  const q = quiet(t);
  return t >= q.start && t < q.end;
};

/** time until the next LINE contact. Day: mostly 6-35 min, sometimes 45-120 min (put down for a while).
 *  Night: 70-200 min, but never past the morning end of the quiet hours by more than a day-time gap. */
export function nextGap(now: number, rand: () => number = Math.random): number {
  if (isNight(now)) {
    const toMorning = quiet(now).end - now;
    return Math.round(Math.min((70 + rand() * 130) * MIN, toMorning + (6 + rand() * 29) * MIN));
  }
  return Math.round((rand() < 0.15 ? 45 + rand() * 75 : 6 + rand() * 29) * MIN);
}

/** random second inside the scheduler's minute, so a contact never lands on a fixed mark */
export const jitter = (rand: () => number = Math.random): number => Math.floor(rand() * 59_000);

/** how many chats' history to fetch on this contact (5-20) */
export const backfillPerRun = (rand: () => number = Math.random): number => 5 + Math.floor(rand() * 16);
