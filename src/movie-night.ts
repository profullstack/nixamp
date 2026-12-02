/**
 * Movie Night: a small private group (a "cinema") of 2-8 nixamp accounts with
 * one shared queue of films and shows, a weekly night, a picker that rotates
 * each week, and a record of every night watched with each member's stars.
 *
 *   cinema      name, weekly day + time in the group's timezone, invite code,
 *               the pinned pick and a note jotted against it
 *   members     2-8 accounts, in the order they joined (the rotation order)
 *   titles      the queue, then the vault once watched (from nichedb's screen
 *               collection: poster, year, runtime, rating, genres, where to watch)
 *   votes       the yes/no round: each member's yes or no on a queued title
 *   nights      one per sitting: title, date, picker, attendees, guests, note
 *   ratings     one per member per night: 1-5 stars and a line
 *   activity    what members did, for the feed
 *
 * Everything that is arithmetic (the next night in a timezone, whose turn it
 * is, matches, streaks, the numbers, milestones, the suggestion) is a pure
 * function here and tested on its own; the store only reads and writes rows.
 *
 * No AI: "from the queue" ranks by the genres this cinema has rated highest,
 * which costs nothing and needs no credit (nixamp's AI is pay as you go).
 */
import { randomBytes, randomUUID } from "node:crypto";
import type { Queryable } from "./follows.ts";
import { classroomBroadcast } from "./classroom.ts";

export const MIN_MEMBERS = 2;
export const MAX_MEMBERS = 8;
export const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
/** A night that started this long ago is still "tonight". */
export const NIGHT_GRACE_MS = 4 * 60 * 60 * 1000;
export const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;
export const MILESTONES = [1, 5, 10, 25, 50, 75, 100, 150, 200, 250, 300, 365, 400, 500, 750, 1000];

export class NightError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

// ---------------------------------------------------------------- time

interface Wall { year: number; month: number; day: number; hour: number; minute: number; weekday: number }

export function validTimeZone(zone: unknown): string {
  if (typeof zone !== "string" || zone.length === 0 || zone.length > 64) return "";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return zone;
  } catch {
    return "";
  }
}

/** The wall clock in `timeZone` at instant `at`. */
export function wallClock(at: number, timeZone: string): Wall {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short",
  }).formatToParts(new Date(at));
  const get = (type: string): string => parts.find((part) => part.type === type)?.value ?? "0";
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday"));
  return { year: Number(get("year")), month: Number(get("month")), day: Number(get("day")), hour: Number(get("hour")) % 24, minute: Number(get("minute")), weekday };
}

/** Minutes `timeZone` is ahead of UTC at instant `at`. */
export function offsetMinutes(at: number, timeZone: string): number {
  const wall = wallClock(at, timeZone);
  const asUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute);
  return Math.round((asUtc - Math.floor(at / 60000) * 60000) / 60000);
}

/** The instant a wall-clock time in `timeZone` happens. */
export function zonedInstant(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): number {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  let at = guess - offsetMinutes(guess, timeZone) * 60000;
  at = guess - offsetMinutes(at, timeZone) * 60000;
  return at;
}

/** "20:00" -> [20, 0]; anything else -> null. */
export function parseTime(value: unknown): [number, number] | null {
  const match = typeof value === "string" ? /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value.trim()) : null;
  return match ? [Number(match[1]), Number(match[2])] : null;
}

/** "wed", "Wednesday", 3 -> 3. */
export function parseWeekday(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 6) return value;
  if (typeof value === "string") {
    const asked = value.trim().toLowerCase();
    if (/^[0-6]$/.test(asked)) return Number(asked);
    const at = WEEKDAYS.findIndex((day) => asked.length >= 3 && day.startsWith(asked));
    if (at >= 0) return at;
  }
  return null;
}

export interface NextNight {
  /** When it starts (ms since the epoch). */
  at: number;
  /** It started under NIGHT_GRACE_MS ago: tonight is happening. */
  inProgress: boolean;
  /** The night's calendar date in the group's timezone, YYYY-MM-DD. */
  date: string;
}

/** The group's next movie night: the first weekday+time in its zone that is not over. */
export function nextNight(now: number, weekday: number, time: string, timeZone: string): NextNight {
  const [hour, minute] = parseTime(time) ?? [20, 0];
  const today = wallClock(now, timeZone);
  for (let add = -1; add <= 8; add += 1) {
    const day = new Date(Date.UTC(today.year, today.month - 1, today.day + add));
    if (day.getUTCDay() !== weekday) continue;
    const at = zonedInstant(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), hour, minute, timeZone);
    if (at + NIGHT_GRACE_MS > now) return { at, inProgress: at <= now, date: day.toISOString().slice(0, 10) };
  }
  // Unreachable: some day in the next eight is the weekday.
  return { at: now, inProgress: false, date: new Date(now).toISOString().slice(0, 10) };
}

/** "3d 04:05:06" until `at`, or "now". */
export function countdown(now: number, at: number): string {
  const left = Math.max(0, Math.floor((at - now) / 1000));
  if (left === 0) return "now";
  const days = Math.floor(left / 86400);
  const pad = (n: number): string => String(n).padStart(2, "0");
  const clock = `${pad(Math.floor((left % 86400) / 3600))}:${pad(Math.floor((left % 3600) / 60))}:${pad(left % 60)}`;
  return days > 0 ? `${days}d ${clock}` : clock;
}

/** Today's date in `timeZone`, YYYY-MM-DD. */
export function localDate(now: number, timeZone: string): string {
  const wall = wallClock(now, timeZone);
  return `${wall.year}-${String(wall.month).padStart(2, "0")}-${String(wall.day).padStart(2, "0")}`;
}

// ---------------------------------------------------------------- rotation

/**
 * Whose turn it is to pick: the members in the order they joined, one each
 * week, counted from the cinema's first night. Rounded, so a DST week (an
 * hour short or long) is still one week.
 */
export function pickerIndex(anchorAt: number, nightAt: number, count: number, shift = 0): number {
  if (count <= 0) return -1;
  const weeks = Math.round((nightAt - anchorAt) / WEEK_MS) + shift;
  return ((weeks % count) + count) % count;
}

// ---------------------------------------------------------------- yes/no

export interface Vote { titleId: string; accountId: string; yes: boolean }
export interface Tally { titleId: string; yes: number; no: number; waiting: number; match: boolean; mine: boolean | null }

/** Each queued title's yes/no count, and the matches: every member said yes. */
export function tallies(titleIds: string[], votes: Vote[], memberIds: string[], me = ""): Tally[] {
  const members = new Set(memberIds);
  return titleIds.map((titleId) => {
    const these = votes.filter((vote) => vote.titleId === titleId && members.has(vote.accountId));
    const yes = these.filter((vote) => vote.yes).length;
    const no = these.length - yes;
    const mine = these.find((vote) => vote.accountId === me);
    return { titleId, yes, no, waiting: members.size - these.length, match: members.size > 0 && yes === members.size, mine: mine ? mine.yes : null };
  });
}

export function matches(titleIds: string[], votes: Vote[], memberIds: string[]): string[] {
  return tallies(titleIds, votes, memberIds).filter((one) => one.match).map((one) => one.titleId);
}

// ---------------------------------------------------------------- numbers

export interface TitleFacts { id: string; title: string; year: number | null; runtime: number | null; genres: string[]; poster: string | null }
export interface NightFacts { id: string; titleId: string; date: string; pickerId: string; attendees: string[]; guests: string[] }
export interface RatingFacts { nightId: string; accountId: string; stars: number }

export interface Numbers {
  films: number;
  hours: number;
  streakWeeks: number;
  longestStreakWeeks: number;
  topGenres: { genre: string; films: number }[];
  members: { accountId: string; rated: number; average: number | null; picks: number }[];
  byMonth: { month: string; films: number; hours: number }[];
  year: { year: number; films: number; hours: number; topGenre: string | null; best: { title: string; average: number } | null; topPicker: string | null; guests: number };
}

const daysOf = (date: string): number => Math.floor(Date.parse(`${date}T00:00:00Z`) / 86400000);
/** Weeks counted from a Monday, so a week is Monday-Sunday. */
const weekOf = (date: string): number => Math.floor((daysOf(date) + 3) / 7);
const round1 = (value: number): number => Math.round(value * 10) / 10;

/** How many weeks in a row, up to this one, had a night; this week does not break it yet. */
export function streak(dates: string[], today: string): { current: number; longest: number } {
  const weeks = new Set(dates.map(weekOf));
  let longest = 0;
  let run = 0;
  for (const week of [...weeks].sort((a, b) => a - b)) {
    run = weeks.has(week - 1) ? run + 1 : 1;
    longest = Math.max(longest, run);
  }
  let week = weekOf(today);
  if (!weeks.has(week)) week -= 1;
  let current = 0;
  while (weeks.has(week)) {
    current += 1;
    week -= 1;
  }
  return { current, longest };
}

export function numbers(input: { titles: TitleFacts[]; nights: NightFacts[]; ratings: RatingFacts[]; memberIds: string[]; today: string }): Numbers {
  const titles = new Map(input.titles.map((title) => [title.id, title]));
  const minutesOf = (night: NightFacts): number => titles.get(night.titleId)?.runtime ?? 0;
  const genreCount = new Map<string, number>();
  for (const night of input.nights) for (const genre of titles.get(night.titleId)?.genres ?? []) genreCount.set(genre, (genreCount.get(genre) ?? 0) + 1);
  const topGenres = [...genreCount].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 5).map(([genre, films]) => ({ genre, films }));
  const months = new Map<string, { films: number; minutes: number }>();
  for (const night of input.nights) {
    const month = night.date.slice(0, 7);
    const had = months.get(month) ?? { films: 0, minutes: 0 };
    months.set(month, { films: had.films + 1, minutes: had.minutes + minutesOf(night) });
  }
  const members = input.memberIds.map((accountId) => {
    const stars = input.ratings.filter((rating) => rating.accountId === accountId).map((rating) => rating.stars);
    return {
      accountId,
      rated: stars.length,
      average: stars.length ? round1(stars.reduce((a, b) => a + b, 0) / stars.length) : null,
      picks: input.nights.filter((night) => night.pickerId === accountId).length,
    };
  });
  const year = Number(input.today.slice(0, 4));
  const thisYear = input.nights.filter((night) => night.date.startsWith(`${year}-`));
  const yearGenres = new Map<string, number>();
  for (const night of thisYear) for (const genre of titles.get(night.titleId)?.genres ?? []) yearGenres.set(genre, (yearGenres.get(genre) ?? 0) + 1);
  let best: { title: string; average: number } | null = null;
  for (const night of thisYear) {
    const stars = input.ratings.filter((rating) => rating.nightId === night.id).map((rating) => rating.stars);
    if (!stars.length) continue;
    const average = round1(stars.reduce((a, b) => a + b, 0) / stars.length);
    if (!best || average > best.average) best = { title: titles.get(night.titleId)?.title ?? "", average };
  }
  const pickers = new Map<string, number>();
  for (const night of thisYear) if (night.pickerId) pickers.set(night.pickerId, (pickers.get(night.pickerId) ?? 0) + 1);
  const run = streak(input.nights.map((night) => night.date), input.today);
  return {
    films: input.nights.length,
    hours: round1(input.nights.reduce((sum, night) => sum + minutesOf(night), 0) / 60),
    streakWeeks: run.current,
    longestStreakWeeks: run.longest,
    topGenres,
    members,
    byMonth: [...months].sort((a, b) => a[0].localeCompare(b[0])).map(([month, value]) => ({ month, films: value.films, hours: round1(value.minutes / 60) })),
    year: {
      year,
      films: thisYear.length,
      hours: round1(thisYear.reduce((sum, night) => sum + minutesOf(night), 0) / 60),
      topGenre: [...yearGenres].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? null,
      best,
      topPicker: [...pickers].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null,
      guests: thisYear.reduce((sum, night) => sum + night.guests.length, 0),
    },
  };
}

export function ordinal(n: number): string {
  const tens = n % 100;
  const suffix = tens >= 11 && tens <= 13 ? "th" : ({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[n % 10] ?? "th";
  return `${n}${suffix}`;
}

/** The last round number this cinema reached, whether it was just now, and the next one. */
export function milestone(films: number): { reached: number | null; label: string | null; fresh: boolean; next: number | null } {
  const reached = [...MILESTONES].reverse().find((one) => one <= films) ?? null;
  const next = MILESTONES.find((one) => one > films) ?? null;
  return { reached, label: reached ? (reached === 1 ? "First film" : `${ordinal(reached)} film`) : null, fresh: reached !== null && reached === films, next };
}

/**
 * "From the queue": the queued title this cinema is likeliest to enjoy, by
 * the average stars it gave each genre (3 for a genre it has not rated), then
 * yes votes, then the title's own rating. Not AI: arithmetic over its own nights.
 */
export function suggest(
  queue: { id: string; genres: string[]; rating: number | null }[],
  watched: { genres: string[]; average: number | null }[],
  yesVotes: Map<string, number> = new Map(),
  skip: string | null = null,
): { titleId: string; reason: string } | null {
  const byGenre = new Map<string, number[]>();
  for (const one of watched) {
    if (one.average === null) continue;
    for (const genre of one.genres) byGenre.set(genre, [...(byGenre.get(genre) ?? []), one.average]);
  }
  const affinity = (genre: string): number => {
    const all = byGenre.get(genre);
    return all?.length ? all.reduce((a, b) => a + b, 0) / all.length : 3;
  };
  let best: { titleId: string; score: number; genre: string | null } | null = null;
  for (const title of queue) {
    if (title.id === skip) continue;
    const genres = title.genres.length ? title.genres : [];
    const top = genres.reduce<{ genre: string | null; value: number }>((had, genre) => (affinity(genre) > had.value ? { genre, value: affinity(genre) } : had), { genre: null, value: 0 });
    const base = genres.length ? genres.reduce((sum, genre) => sum + affinity(genre), 0) / genres.length : 3;
    const score = base + (yesVotes.get(title.id) ?? 0) * 0.5 + (title.rating ?? 6) / 20;
    if (!best || score > best.score) best = { titleId: title.id, score, genre: byGenre.has(top.genre ?? "") ? top.genre : null };
  }
  if (!best) return null;
  const votes = yesVotes.get(best.titleId) ?? 0;
  const reason = best.genre
    ? `You rate ${best.genre} ${round1(affinity(best.genre))}★ on average`
    : votes > 0 ? `${votes} yes in the yes/no round` : "Next up in the queue";
  return { titleId: best.titleId, reason };
}

/** "On this night": a night from a past year within three days of today's date. */
export function onThisNight<T extends { date: string }>(nights: T[], today: string): { night: T; yearsAgo: number } | null {
  const year = Number(today.slice(0, 4));
  let best: { night: T; yearsAgo: number; off: number } | null = null;
  for (const night of nights) {
    const then = Number(night.date.slice(0, 4));
    if (then >= year) continue;
    const off = Math.abs(daysOf(`${year}${night.date.slice(4)}`) - daysOf(today));
    if (Number.isNaN(off) || off > 3) continue;
    if (!best || off < best.off || (off === best.off && then > year - best.yearsAgo)) best = { night, yearsAgo: year - then, off };
  }
  return best ? { night: best.night, yearsAgo: best.yearsAgo } : null;
}

// ---------------------------------------------------------------- input cleaning

const text = (value: unknown, max: number): string => (typeof value === "string" ? value.trim().slice(0, max) : "");
const https = (value: unknown): string | null => {
  if (typeof value !== "string" || !value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
};
const num = (value: unknown, min: number, max: number): number | null => {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
};
const list = (value: unknown, max: number, each: number): string[] =>
  Array.isArray(value) ? [...new Set(value.map((one) => text(one, each)).filter(Boolean))].slice(0, max) : [];

export interface TitleInput {
  title: string;
  year: number | null;
  poster: string | null;
  runtime: number | null;
  rating: number | null;
  genres: string[];
  watch: string[];
  summary: string;
  form: string;
  nichedbId: string;
  page: string | null;
  imdbId: string;
}

export function cleanTitle(body: Record<string, unknown>): TitleInput {
  const title = text(body["title"], 200);
  if (!title) throw new NightError("a title is required", 422);
  const year = num(body["year"], 1870, 2100);
  return {
    title,
    year: year === null ? null : Math.round(year),
    poster: https(body["poster"]),
    runtime: num(body["runtime"], 1, 100000) === null ? null : Math.round(num(body["runtime"], 1, 100000)!),
    rating: num(body["rating"], 0, 10),
    genres: list(body["genres"], 8, 40),
    watch: list(body["watch"], 8, 60),
    summary: text(body["summary"], 600),
    form: text(body["form"], 20),
    nichedbId: text(body["nichedbId"], 40),
    page: https(body["page"]),
    imdbId: /^tt\d{5,10}$/.test(text(body["imdbId"], 12)) ? text(body["imdbId"], 12) : "",
  };
}

/** A link the group may play together: what a live room would take (a nixamp share/station link or direct HTTPS media). */
export function cleanPlayUrl(value: unknown): string {
  if (value === null || value === undefined || value === "") return "";
  const broadcast = classroomBroadcast(value);
  if (!broadcast) throw new NightError("Use a nixamp share or station link, or a direct HTTPS media link (.mp4, .m3u8, .webm) your group has the right to play", 422);
  return broadcast.url;
}

// ---------------------------------------------------------------- nichedb

export interface ScreenHit {
  key: string;
  title: string;
  year: number | null;
  poster: string | null;
  runtime: number | null;
  rating: number | null;
  genres: string[];
  watch: string[];
  summary: string;
  form: string;
  nichedbId: string;
  page: string | null;
  imdbId: string;
}

interface NichedbItem { id?: number | string; title?: string; summary?: string | null; image_url?: string | null; page?: string; data?: Record<string, unknown> }

/**
 * nichedb holds one title as several rows (IMDb ratings, TMDB with the poster
 * and where to stream, Wikidata, TVmaze): merged by IMDb id, else by title and
 * year, each field from the first row that has it.
 */
export function mergeScreen(items: NichedbItem[]): ScreenHit[] {
  const merged = new Map<string, ScreenHit>();
  for (const item of items) {
    const data = item.data ?? {};
    const title = text(item.title, 200);
    if (!title) continue;
    const year = num(data["year"], 1870, 2100);
    const imdbId = typeof data["imdbId"] === "string" ? data["imdbId"] : "";
    const key = imdbId || `${title.toLowerCase()}|${year ?? ""}`;
    const genres = Array.isArray(data["genres"]) ? (data["genres"] as unknown[]).map((one) => String(one)).filter(Boolean) : [];
    const watch = Array.isArray(data["watch"]) ? (data["watch"] as unknown[]).map((one) => String(one)).filter(Boolean) : [];
    const streaming = data["streaming"] && typeof data["streaming"] === "object" ? String((data["streaming"] as Record<string, unknown>)["service"] ?? "") : "";
    const runtime = num(data["runtimeMin"] ?? data["averageRuntime"], 1, 100000);
    const rating = typeof data["provider"] === "string" && data["provider"] === "imdb" ? num(data["rating"], 0, 10) : num(data["rating"], 0, 10);
    const had = merged.get(key);
    const hit: ScreenHit = had ?? {
      key, title, year: year === null ? null : Math.round(year), poster: null, runtime: null, rating: null, genres: [], watch: [], summary: "",
      form: typeof data["form"] === "string" ? data["form"] : "", nichedbId: String(item.id ?? ""), page: https(item.page), imdbId,
    };
    hit.poster ??= https(item.image_url);
    hit.runtime ??= runtime === null ? null : Math.round(runtime);
    // IMDb's own rating, when a row has it, is the one people quote.
    if (data["provider"] === "imdb" && rating !== null) hit.rating = rating;
    else hit.rating ??= rating === null ? null : round1(rating);
    if (!hit.genres.length) hit.genres = [...new Set(genres.map((genre) => genre.replace(/\b\w/g, (c) => c.toUpperCase())))].slice(0, 6);
    for (const one of [...watch, ...(streaming ? [streaming] : [])]) if (!hit.watch.includes(one) && hit.watch.length < 8) hit.watch.push(one);
    if (!hit.summary && item.summary) hit.summary = text(item.summary, 600);
    if (hit.poster && !had) hit.nichedbId = String(item.id ?? hit.nichedbId);
    merged.set(key, hit);
  }
  return [...merged.values()];
}

/** Searches answered lately: nichedb's match can take tens of seconds, and people search the same titles. */
const searched = new Map<string, { at: number; hits: ScreenHit[] }>();
const inflight = new Map<string, Promise<ScreenHit[]>>();
const SEARCH_TTL_MS = 6 * 60 * 60 * 1000;

export async function searchScreen(query: string, options: { site?: string; fetcher?: typeof fetch; timeoutMs?: number } = {}): Promise<ScreenHit[]> {
  const q = query.trim().slice(0, 120);
  if (!q) return [];
  const key = q.toLowerCase();
  const had = searched.get(key);
  if (had && Date.now() - had.at < SEARCH_TTL_MS) return had.hits;
  const site = (options.site ?? process.env["NIXAMP_NICHEDB"] ?? "https://nichedb.dev").replace(/\/+$/, "");
  const params = new URLSearchParams({ q, collection: "screen", kind: "title", limit: "24" });
  const work = inflight.get(key) ?? (async () => {
    let response: Response;
    try {
      response = await (options.fetcher ?? fetch)(`${site}/api/v1/match?${params}`, { signal: AbortSignal.timeout(90_000), headers: { "user-agent": "nixamp.com movie night" } });
    } catch {
      throw new NightError("nichedb did not answer in time; try again, or add it by name", 504);
    }
    if (!response.ok) throw new NightError(`nichedb answered ${response.status}; try again, or add it by name`, 502);
    const body = await response.json() as { items?: NichedbItem[] };
    const hits = mergeScreen(body.items ?? []).slice(0, 12);
    if (searched.size > 500) searched.delete(searched.keys().next().value!);
    searched.set(key, { at: Date.now(), hits });
    return hits;
  })().finally(() => inflight.delete(key));
  inflight.set(key, work);
  work.catch(() => undefined);
  // The person waits so long; the search carries on behind and is kept, so asking again is instant.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new NightError("nichedb is slow right now; try again in a moment, or add it by name", 504)), options.timeoutMs ?? 25_000);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

// ---------------------------------------------------------------- the store

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS night_cinemas (
    id               TEXT PRIMARY KEY,
    name             TEXT NOT NULL,
    owner_id         TEXT NOT NULL,
    weekday          INTEGER NOT NULL DEFAULT 5,
    night_time       TEXT NOT NULL DEFAULT '20:00',
    timezone         TEXT NOT NULL DEFAULT 'UTC',
    invite_code      TEXT NOT NULL UNIQUE,
    pick_id          TEXT,
    pick_note        TEXT NOT NULL DEFAULT '',
    rotation_anchor  BIGINT NOT NULL,
    rotation_shift   INTEGER NOT NULL DEFAULT 0,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS night_members (
    cinema_id   TEXT NOT NULL,
    account_id  TEXT NOT NULL,
    joined_at   TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (cinema_id, account_id)
  );
  CREATE TABLE IF NOT EXISTS night_titles (
    id          TEXT PRIMARY KEY,
    cinema_id   TEXT NOT NULL,
    title       TEXT NOT NULL,
    year        INTEGER,
    poster      TEXT,
    runtime     INTEGER,
    rating      REAL,
    genres      JSONB NOT NULL DEFAULT '[]',
    watch       JSONB NOT NULL DEFAULT '[]',
    summary     TEXT NOT NULL DEFAULT '',
    form        TEXT NOT NULL DEFAULT '',
    nichedb_id  TEXT NOT NULL DEFAULT '',
    page        TEXT,
    imdb_id     TEXT NOT NULL DEFAULT '',
    play_url    TEXT NOT NULL DEFAULT '',
    added_by    TEXT NOT NULL,
    position    INTEGER NOT NULL DEFAULT 0,
    status      TEXT NOT NULL DEFAULT 'queued',
    added_at    TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS night_votes (
    title_id    TEXT NOT NULL,
    account_id  TEXT NOT NULL,
    yes         BOOLEAN NOT NULL,
    voted_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (title_id, account_id)
  );
  CREATE TABLE IF NOT EXISTS night_nights (
    id          TEXT PRIMARY KEY,
    cinema_id   TEXT NOT NULL,
    title_id    TEXT NOT NULL,
    watched_on  TEXT NOT NULL,
    picker_id   TEXT NOT NULL DEFAULT '',
    logged_by   TEXT NOT NULL,
    attendees   JSONB NOT NULL DEFAULT '[]',
    guests      JSONB NOT NULL DEFAULT '[]',
    note        TEXT NOT NULL DEFAULT '',
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS night_ratings (
    night_id    TEXT NOT NULL,
    account_id  TEXT NOT NULL,
    stars       INTEGER NOT NULL,
    note        TEXT NOT NULL DEFAULT '',
    rated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (night_id, account_id)
  );
  CREATE TABLE IF NOT EXISTS night_activity (
    id          BIGSERIAL PRIMARY KEY,
    cinema_id   TEXT NOT NULL,
    account_id  TEXT NOT NULL,
    kind        TEXT NOT NULL,
    subject     TEXT NOT NULL DEFAULT '',
    at          TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS night_members_account ON night_members (account_id);
  CREATE INDEX IF NOT EXISTS night_titles_cinema ON night_titles (cinema_id, status, position);
  CREATE INDEX IF NOT EXISTS night_nights_cinema ON night_nights (cinema_id, watched_on);
  CREATE INDEX IF NOT EXISTS night_activity_cinema ON night_activity (cinema_id, at DESC);
`;

export interface Cinema {
  id: string;
  name: string;
  ownerId: string;
  weekday: number;
  time: string;
  timezone: string;
  inviteCode: string;
  pickId: string | null;
  pickNote: string;
  rotationAnchor: number;
  rotationShift: number;
  createdAt: string;
}

export interface Title extends TitleInput {
  id: string;
  cinemaId: string;
  playUrl: string;
  addedBy: string;
  position: number;
  status: "queued" | "watched";
  addedAt: string;
}

export interface Night { id: string; cinemaId: string; titleId: string; date: string; pickerId: string; loggedBy: string; attendees: string[]; guests: string[]; note: string; createdAt: string }
export interface Rating { nightId: string; accountId: string; stars: number; note: string }
export interface Activity { accountId: string; kind: string; subject: string; at: string }
export interface Member { accountId: string; joinedAt: string }

const json = (value: unknown): string[] => {
  const parsed = typeof value === "string" ? (() => { try { return JSON.parse(value); } catch { return []; } })() : value;
  return Array.isArray(parsed) ? parsed.map(String) : [];
};
const iso = (value: unknown): string => (value instanceof Date ? value.toISOString() : String(value ?? ""));

const cinemaFrom = (r: Record<string, unknown>): Cinema => ({
  id: String(r["id"]), name: String(r["name"]), ownerId: String(r["owner_id"]), weekday: Number(r["weekday"]), time: String(r["night_time"]),
  timezone: String(r["timezone"]), inviteCode: String(r["invite_code"]), pickId: r["pick_id"] ? String(r["pick_id"]) : null, pickNote: String(r["pick_note"] ?? ""),
  rotationAnchor: Number(r["rotation_anchor"]), rotationShift: Number(r["rotation_shift"] ?? 0), createdAt: iso(r["created_at"]),
});
const titleFrom = (r: Record<string, unknown>): Title => ({
  id: String(r["id"]), cinemaId: String(r["cinema_id"]), title: String(r["title"]), year: r["year"] === null ? null : Number(r["year"]),
  poster: (r["poster"] as string | null) ?? null, runtime: r["runtime"] === null ? null : Number(r["runtime"]), rating: r["rating"] === null ? null : Number(r["rating"]),
  genres: json(r["genres"]), watch: json(r["watch"]), summary: String(r["summary"] ?? ""), form: String(r["form"] ?? ""), nichedbId: String(r["nichedb_id"] ?? ""),
  page: (r["page"] as string | null) ?? null, imdbId: String(r["imdb_id"] ?? ""), playUrl: String(r["play_url"] ?? ""), addedBy: String(r["added_by"]),
  position: Number(r["position"]), status: r["status"] === "watched" ? "watched" : "queued", addedAt: iso(r["added_at"]),
});
const nightFrom = (r: Record<string, unknown>): Night => ({
  id: String(r["id"]), cinemaId: String(r["cinema_id"]), titleId: String(r["title_id"]), date: String(r["watched_on"]), pickerId: String(r["picker_id"] ?? ""),
  loggedBy: String(r["logged_by"]), attendees: json(r["attendees"]), guests: json(r["guests"]), note: String(r["note"] ?? ""), createdAt: iso(r["created_at"]),
});

export interface CinemaData {
  cinema: Cinema;
  members: Member[];
  titles: Title[];
  votes: Vote[];
  nights: Night[];
  ratings: Rating[];
  activity: Activity[];
}

const inviteCode = (): string => {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  return [...randomBytes(10)].map((byte) => alphabet[byte % alphabet.length]).join("");
};

export class MovieNights {
  private ready: Promise<void> | null = null;

  constructor(private readonly db: Queryable, private readonly now: () => number = Date.now) {}

  private async ensure(): Promise<void> {
    // A failed schema run is tried again next time, not cached as dead.
    this.ready ??= this.db.query(SCHEMA).then(() => undefined, (error: unknown) => {
      this.ready = null;
      throw error;
    });
    await this.ready;
  }

  private async log(cinemaId: string, accountId: string, kind: string, subject: string): Promise<void> {
    await this.db.query(`INSERT INTO night_activity (cinema_id, account_id, kind, subject) VALUES ($1, $2, $3, $4)`, [cinemaId, accountId, kind, subject.slice(0, 200)]);
  }

  async create(ownerId: string, input: { name?: unknown; weekday?: unknown; time?: unknown; timezone?: unknown }): Promise<Cinema> {
    if (!ownerId) throw new NightError("sign in to start a cinema", 401);
    await this.ensure();
    const name = text(input.name, 80) || "Movie Night";
    const weekday = input.weekday === undefined ? 5 : parseWeekday(input.weekday);
    if (weekday === null) throw new NightError("weekday: a day of the week (sun..sat or 0-6)", 422);
    const time = input.time === undefined ? "20:00" : parseTime(input.time) ? text(input.time, 5).padStart(5, "0") : "";
    if (!time) throw new NightError("time: HH:MM, 24-hour", 422);
    const timezone = input.timezone === undefined ? "UTC" : validTimeZone(input.timezone);
    if (!timezone) throw new NightError("timezone: an IANA zone such as America/Los_Angeles", 422);
    const id = randomUUID();
    const anchor = nextNight(this.now(), weekday, time, timezone).at;
    const { rows } = await this.db.query(
      `INSERT INTO night_cinemas (id, name, owner_id, weekday, night_time, timezone, invite_code, rotation_anchor)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [id, name, ownerId, weekday, time, timezone, inviteCode(), anchor],
    );
    await this.db.query(`INSERT INTO night_members (cinema_id, account_id) VALUES ($1, $2)`, [id, ownerId]);
    await this.log(id, ownerId, "created", name);
    return cinemaFrom(rows[0]!);
  }

  async mine(accountId: string): Promise<(Cinema & { members: number })[]> {
    if (!accountId) return [];
    await this.ensure();
    const { rows } = await this.db.query(
      `SELECT c.*, (SELECT count(*) FROM night_members x WHERE x.cinema_id = c.id)::int AS member_count
         FROM night_cinemas c JOIN night_members m ON m.cinema_id = c.id
        WHERE m.account_id = $1 ORDER BY c.created_at`,
      [accountId],
    );
    return rows.map((row) => ({ ...cinemaFrom(row), members: Number(row["member_count"]) }));
  }

  /** The cinema, if `accountId` is a member; 404 otherwise (a stranger learns nothing). */
  async cinema(cinemaId: string, accountId: string): Promise<Cinema> {
    await this.ensure();
    const { rows } = await this.db.query(
      `SELECT c.* FROM night_cinemas c JOIN night_members m ON m.cinema_id = c.id WHERE c.id = $1 AND m.account_id = $2`,
      [cinemaId, accountId],
    );
    if (!rows[0]) throw new NightError("no such cinema", 404);
    return cinemaFrom(rows[0]);
  }

  async data(cinemaId: string, accountId: string): Promise<CinemaData> {
    const cinema = await this.cinema(cinemaId, accountId);
    const [members, titles, votes, nights, ratings, activity] = await Promise.all([
      this.db.query(`SELECT account_id, joined_at FROM night_members WHERE cinema_id = $1 ORDER BY joined_at, account_id`, [cinemaId]),
      this.db.query(`SELECT * FROM night_titles WHERE cinema_id = $1 ORDER BY status, position, added_at`, [cinemaId]),
      this.db.query(`SELECT v.title_id, v.account_id, v.yes FROM night_votes v JOIN night_titles t ON t.id = v.title_id WHERE t.cinema_id = $1`, [cinemaId]),
      this.db.query(`SELECT * FROM night_nights WHERE cinema_id = $1 ORDER BY watched_on DESC, created_at DESC`, [cinemaId]),
      this.db.query(`SELECT r.* FROM night_ratings r JOIN night_nights n ON n.id = r.night_id WHERE n.cinema_id = $1`, [cinemaId]),
      this.db.query(`SELECT account_id, kind, subject, at FROM night_activity WHERE cinema_id = $1 ORDER BY at DESC, id DESC LIMIT 30`, [cinemaId]),
    ]);
    return {
      cinema,
      members: members.rows.map((r) => ({ accountId: String(r["account_id"]), joinedAt: iso(r["joined_at"]) })),
      titles: titles.rows.map(titleFrom),
      votes: votes.rows.map((r) => ({ titleId: String(r["title_id"]), accountId: String(r["account_id"]), yes: r["yes"] === true })),
      nights: nights.rows.map(nightFrom),
      ratings: ratings.rows.map((r) => ({ nightId: String(r["night_id"]), accountId: String(r["account_id"]), stars: Number(r["stars"]), note: String(r["note"] ?? "") })),
      activity: activity.rows.map((r) => ({ accountId: String(r["account_id"]), kind: String(r["kind"]), subject: String(r["subject"] ?? ""), at: iso(r["at"]) })),
    };
  }

  async update(cinemaId: string, accountId: string, input: { name?: unknown; weekday?: unknown; time?: unknown; timezone?: unknown; pickNote?: unknown }): Promise<Cinema> {
    const cinema = await this.cinema(cinemaId, accountId);
    const schedule = input.name !== undefined || input.weekday !== undefined || input.time !== undefined || input.timezone !== undefined;
    if (schedule && cinema.ownerId !== accountId) throw new NightError("only the cinema's owner changes its name or night", 403);
    const name = input.name === undefined ? cinema.name : text(input.name, 80) || cinema.name;
    const weekday = input.weekday === undefined ? cinema.weekday : parseWeekday(input.weekday);
    if (weekday === null) throw new NightError("weekday: a day of the week (sun..sat or 0-6)", 422);
    const time = input.time === undefined ? cinema.time : parseTime(input.time) ? text(input.time, 5).padStart(5, "0") : "";
    if (!time) throw new NightError("time: HH:MM, 24-hour", 422);
    const timezone = input.timezone === undefined ? cinema.timezone : validTimeZone(input.timezone);
    if (!timezone) throw new NightError("timezone: an IANA zone such as America/Los_Angeles", 422);
    const pickNote = input.pickNote === undefined ? cinema.pickNote : text(input.pickNote, 500);
    // A new night keeps whose turn it is: re-anchor so the coming night's picker stays the same.
    let anchor = cinema.rotationAnchor;
    let shift = cinema.rotationShift;
    if (weekday !== cinema.weekday || time !== cinema.time || timezone !== cinema.timezone) {
      const count = (await this.db.query(`SELECT count(*)::int AS n FROM night_members WHERE cinema_id = $1`, [cinemaId])).rows[0]?.["n"] as number;
      const before = pickerIndex(cinema.rotationAnchor, nextNight(this.now(), cinema.weekday, cinema.time, cinema.timezone).at, Number(count), cinema.rotationShift);
      anchor = nextNight(this.now(), weekday, time, timezone).at;
      shift = before;
    }
    const { rows } = await this.db.query(
      `UPDATE night_cinemas SET name = $2, weekday = $3, night_time = $4, timezone = $5, pick_note = $6, rotation_anchor = $7, rotation_shift = $8
        WHERE id = $1 RETURNING *`,
      [cinemaId, name, weekday, time, timezone, pickNote, anchor, shift],
    );
    if (input.pickNote !== undefined && pickNote) await this.log(cinemaId, accountId, "noted", pickNote);
    return cinemaFrom(rows[0]!);
  }

  async remove(cinemaId: string, accountId: string): Promise<void> {
    const cinema = await this.cinema(cinemaId, accountId);
    if (cinema.ownerId !== accountId) throw new NightError("only the owner deletes a cinema", 403);
    await this.db.query(`DELETE FROM night_ratings WHERE night_id IN (SELECT id FROM night_nights WHERE cinema_id = $1)`, [cinemaId]);
    await this.db.query(`DELETE FROM night_votes WHERE title_id IN (SELECT id FROM night_titles WHERE cinema_id = $1)`, [cinemaId]);
    for (const table of ["night_nights", "night_titles", "night_activity", "night_members"]) await this.db.query(`DELETE FROM ${table} WHERE cinema_id = $1`, [cinemaId]);
    await this.db.query(`DELETE FROM night_cinemas WHERE id = $1`, [cinemaId]);
  }

  /** Who a code would let in, for the join page: the name and how full it is. */
  async preview(code: string): Promise<{ id: string; name: string; members: number } | null> {
    await this.ensure();
    const { rows } = await this.db.query(
      `SELECT c.id, c.name, (SELECT count(*) FROM night_members m WHERE m.cinema_id = c.id)::int AS n FROM night_cinemas c WHERE c.invite_code = $1`,
      [text(code, 40)],
    );
    return rows[0] ? { id: String(rows[0]["id"]), name: String(rows[0]["name"]), members: Number(rows[0]["n"]) } : null;
  }

  async join(code: string, accountId: string): Promise<Cinema> {
    if (!accountId) throw new NightError("sign in to join", 401);
    const found = await this.preview(code);
    if (!found) throw new NightError("that invite link is not valid (it may have been reset)", 404);
    const { rows: had } = await this.db.query(`SELECT 1 FROM night_members WHERE cinema_id = $1 AND account_id = $2`, [found.id, accountId]);
    if (had[0]) return this.cinema(found.id, accountId);
    if (found.members >= MAX_MEMBERS) throw new NightError(`a cinema seats ${MAX_MEMBERS} at most`, 409);
    await this.db.query(`INSERT INTO night_members (cinema_id, account_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [found.id, accountId]);
    await this.log(found.id, accountId, "joined", found.name);
    return this.cinema(found.id, accountId);
  }

  async resetInvite(cinemaId: string, accountId: string): Promise<string> {
    const cinema = await this.cinema(cinemaId, accountId);
    if (cinema.ownerId !== accountId) throw new NightError("only the owner resets the invite link", 403);
    const code = inviteCode();
    await this.db.query(`UPDATE night_cinemas SET invite_code = $2 WHERE id = $1`, [cinemaId, code]);
    return code;
  }

  /** Leave (yourself), or the owner removes a member. The owner leaves by deleting. */
  async leave(cinemaId: string, accountId: string, memberId = accountId): Promise<void> {
    const cinema = await this.cinema(cinemaId, accountId);
    if (memberId !== accountId && cinema.ownerId !== accountId) throw new NightError("only the owner removes a member", 403);
    if (memberId === cinema.ownerId) throw new NightError("the owner cannot leave; delete the cinema instead", 409);
    await this.db.query(`DELETE FROM night_members WHERE cinema_id = $1 AND account_id = $2`, [cinemaId, memberId]);
    await this.log(cinemaId, memberId, "left", cinema.name);
  }

  async addTitle(cinemaId: string, accountId: string, body: Record<string, unknown>): Promise<Title> {
    await this.cinema(cinemaId, accountId);
    const input = cleanTitle(body);
    const playUrl = cleanPlayUrl(body["playUrl"]);
    const { rows: had } = await this.db.query(
      `SELECT * FROM night_titles WHERE cinema_id = $1 AND status = 'queued' AND ((imdb_id <> '' AND imdb_id = $2) OR (lower(title) = lower($3) AND year IS NOT DISTINCT FROM $4))`,
      [cinemaId, input.imdbId, input.title, input.year],
    );
    if (had[0]) return titleFrom(had[0]);
    const { rows } = await this.db.query(
      `INSERT INTO night_titles (id, cinema_id, title, year, poster, runtime, rating, genres, watch, summary, form, nichedb_id, page, imdb_id, play_url, added_by, position)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10, $11, $12, $13, $14, $15, $16,
               COALESCE((SELECT max(position) + 1 FROM night_titles WHERE cinema_id = $2 AND status = 'queued'), 0))
       RETURNING *`,
      [randomUUID(), cinemaId, input.title, input.year, input.poster, input.runtime, input.rating, JSON.stringify(input.genres), JSON.stringify(input.watch),
        input.summary, input.form, input.nichedbId, input.page, input.imdbId, playUrl, accountId],
    );
    await this.log(cinemaId, accountId, "added", input.title);
    return titleFrom(rows[0]!);
  }

  private async title(cinemaId: string, titleId: string): Promise<Title> {
    const { rows } = await this.db.query(`SELECT * FROM night_titles WHERE id = $1 AND cinema_id = $2`, [titleId, cinemaId]);
    if (!rows[0]) throw new NightError("no such title in this cinema", 404);
    return titleFrom(rows[0]);
  }

  async setPlayUrl(cinemaId: string, accountId: string, titleId: string, playUrl: unknown): Promise<Title> {
    await this.cinema(cinemaId, accountId);
    await this.title(cinemaId, titleId);
    const { rows } = await this.db.query(`UPDATE night_titles SET play_url = $3 WHERE id = $1 AND cinema_id = $2 RETURNING *`, [titleId, cinemaId, cleanPlayUrl(playUrl)]);
    return titleFrom(rows[0]!);
  }

  async removeTitle(cinemaId: string, accountId: string, titleId: string): Promise<void> {
    await this.cinema(cinemaId, accountId);
    const title = await this.title(cinemaId, titleId);
    const { rows } = await this.db.query(`SELECT 1 FROM night_nights WHERE title_id = $1 LIMIT 1`, [titleId]);
    if (rows[0]) throw new NightError("this title has nights logged; delete those nights first", 409);
    await this.db.query(`DELETE FROM night_votes WHERE title_id = $1`, [titleId]);
    await this.db.query(`DELETE FROM night_titles WHERE id = $1`, [titleId]);
    await this.db.query(`UPDATE night_cinemas SET pick_id = NULL, pick_note = '' WHERE id = $1 AND pick_id = $2`, [cinemaId, titleId]);
    await this.log(cinemaId, accountId, "removed", title.title);
  }

  /** The queue in the order given; titles left out keep their place after. */
  async reorder(cinemaId: string, accountId: string, ids: unknown): Promise<void> {
    await this.cinema(cinemaId, accountId);
    const wanted = Array.isArray(ids) ? ids.map(String).slice(0, 500) : [];
    const { rows } = await this.db.query(`SELECT id FROM night_titles WHERE cinema_id = $1 AND status = 'queued' ORDER BY position, added_at`, [cinemaId]);
    const current = rows.map((row) => String(row["id"]));
    const order = [...wanted.filter((id) => current.includes(id)), ...current.filter((id) => !wanted.includes(id))];
    for (const [position, id] of order.entries()) await this.db.query(`UPDATE night_titles SET position = $2 WHERE id = $1`, [id, position]);
  }

  async pin(cinemaId: string, accountId: string, titleId: string | null): Promise<Cinema> {
    await this.cinema(cinemaId, accountId);
    let subject = "";
    if (titleId) {
      const title = await this.title(cinemaId, titleId);
      if (title.status !== "queued") throw new NightError("pin a title from the queue", 409);
      subject = title.title;
    }
    const { rows } = await this.db.query(`UPDATE night_cinemas SET pick_id = $2, pick_note = '' WHERE id = $1 RETURNING *`, [cinemaId, titleId]);
    if (titleId) await this.log(cinemaId, accountId, "pinned", subject);
    return cinemaFrom(rows[0]!);
  }

  async vote(cinemaId: string, accountId: string, titleId: string, yes: unknown): Promise<void> {
    await this.cinema(cinemaId, accountId);
    if (typeof yes !== "boolean") throw new NightError("yes: true or false", 422);
    const title = await this.title(cinemaId, titleId);
    if (title.status !== "queued") throw new NightError("vote on a queued title", 409);
    await this.db.query(
      `INSERT INTO night_votes (title_id, account_id, yes) VALUES ($1, $2, $3)
       ON CONFLICT (title_id, account_id) DO UPDATE SET yes = EXCLUDED.yes, voted_at = now()`,
      [titleId, accountId, yes],
    );
  }

  /** Clear this member's votes so a new round can start. */
  async clearVotes(cinemaId: string, accountId: string): Promise<void> {
    await this.cinema(cinemaId, accountId);
    await this.db.query(`DELETE FROM night_votes WHERE account_id = $2 AND title_id IN (SELECT id FROM night_titles WHERE cinema_id = $1)`, [cinemaId, accountId]);
  }

  /**
   * Mark a title watched: one night logged (by default the pinned pick,
   * tonight, picked by whoever's turn it was), the title moves to the vault,
   * the pick is cleared, and the logger's stars are kept if given.
   */
  async logNight(
    cinemaId: string,
    accountId: string,
    input: { titleId?: unknown; date?: unknown; pickerId?: string; attendees?: string[]; guests?: unknown; note?: unknown; stars?: unknown },
  ): Promise<Night> {
    const cinema = await this.cinema(cinemaId, accountId);
    const titleId = text(input.titleId, 60) || cinema.pickId;
    if (!titleId) throw new NightError("pin a pick or say which title was watched", 422);
    const title = await this.title(cinemaId, titleId);
    const date = typeof input.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(input.date) && !Number.isNaN(Date.parse(input.date))
      ? input.date
      : localDate(this.now(), cinema.timezone);
    const { rows: memberRows } = await this.db.query(`SELECT account_id FROM night_members WHERE cinema_id = $1 ORDER BY joined_at, account_id`, [cinemaId]);
    const order = memberRows.map((row) => String(row["account_id"]));
    const members = new Set(order);
    const attendees = (input.attendees?.length ? input.attendees : [...members]).filter((id) => members.has(id));
    // Whoever's turn it is this week picked it, unless the caller says otherwise.
    const turn = order[pickerIndex(cinema.rotationAnchor, nextNight(this.now(), cinema.weekday, cinema.time, cinema.timezone).at, order.length, cinema.rotationShift)] ?? "";
    input = { ...input, pickerId: input.pickerId || turn };
    const id = randomUUID();
    const { rows } = await this.db.query(
      `INSERT INTO night_nights (id, cinema_id, title_id, watched_on, picker_id, logged_by, attendees, guests, note)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9) RETURNING *`,
      [id, cinemaId, titleId, date, input.pickerId && members.has(input.pickerId) ? input.pickerId : "", accountId, JSON.stringify(attendees),
        JSON.stringify(list(input.guests, 12, 60)), text(input.note, 1000) || (cinema.pickId === titleId ? cinema.pickNote : "")],
    );
    await this.db.query(`UPDATE night_titles SET status = 'watched' WHERE id = $1`, [titleId]);
    await this.db.query(`DELETE FROM night_votes WHERE title_id = $1`, [titleId]);
    if (cinema.pickId === titleId) await this.db.query(`UPDATE night_cinemas SET pick_id = NULL, pick_note = '' WHERE id = $1`, [cinemaId]);
    await this.log(cinemaId, accountId, "watched", title.title);
    if (input.stars !== undefined && input.stars !== null && input.stars !== "") await this.rate(cinemaId, accountId, id, input.stars, "");
    return nightFrom(rows[0]!);
  }

  async rate(cinemaId: string, accountId: string, nightId: string, stars: unknown, note: unknown): Promise<Rating> {
    await this.cinema(cinemaId, accountId);
    const value = num(stars, 1, 5);
    if (value === null || !Number.isInteger(value)) throw new NightError("stars: a whole number from 1 to 5", 422);
    const { rows: night } = await this.db.query(`SELECT n.id, t.title FROM night_nights n JOIN night_titles t ON t.id = n.title_id WHERE n.id = $1 AND n.cinema_id = $2`, [nightId, cinemaId]);
    if (!night[0]) throw new NightError("no such night in this cinema", 404);
    await this.db.query(
      `INSERT INTO night_ratings (night_id, account_id, stars, note) VALUES ($1, $2, $3, $4)
       ON CONFLICT (night_id, account_id) DO UPDATE SET stars = EXCLUDED.stars, note = CASE WHEN EXCLUDED.note = '' THEN night_ratings.note ELSE EXCLUDED.note END, rated_at = now()`,
      [nightId, accountId, value, text(note, 500)],
    );
    await this.log(cinemaId, accountId, "rated", `${String(night[0]["title"])} ${"★".repeat(value)}`);
    return { nightId, accountId, stars: value, note: text(note, 500) };
  }

  /** Delete a night (whoever logged it, or the owner); its title goes back to the queue if it has no other nights. */
  async removeNight(cinemaId: string, accountId: string, nightId: string): Promise<void> {
    const cinema = await this.cinema(cinemaId, accountId);
    const { rows } = await this.db.query(`SELECT * FROM night_nights WHERE id = $1 AND cinema_id = $2`, [nightId, cinemaId]);
    if (!rows[0]) throw new NightError("no such night in this cinema", 404);
    const night = nightFrom(rows[0]);
    if (night.loggedBy !== accountId && cinema.ownerId !== accountId) throw new NightError("only whoever logged it, or the owner, deletes a night", 403);
    await this.db.query(`DELETE FROM night_ratings WHERE night_id = $1`, [nightId]);
    await this.db.query(`DELETE FROM night_nights WHERE id = $1`, [nightId]);
    const { rows: others } = await this.db.query(`SELECT 1 FROM night_nights WHERE title_id = $1 LIMIT 1`, [night.titleId]);
    if (!others[0]) await this.db.query(`UPDATE night_titles SET status = 'queued' WHERE id = $1`, [night.titleId]);
  }

  async activity(cinemaId: string, accountId: string, kind: string, subject: string): Promise<void> {
    await this.cinema(cinemaId, accountId);
    await this.log(cinemaId, accountId, kind, subject);
  }
}

// ---------------------------------------------------------------- the view

export interface ViewOptions { now: number; me: string; handles: Map<string, string>; site: string }

const handleOf = (handles: Map<string, string>, id: string): string => handles.get(id) || `member-${id.slice(0, 6)}`;

/** Everything a member's screen needs, in one answer: Tonight, Queue, Vault, Nights, Numbers. */
export function view(data: CinemaData, options: ViewOptions) {
  const { cinema } = data;
  const who = (id: string) => (id ? { handle: handleOf(options.handles, id), you: id === options.me } : null);
  const memberIds = data.members.map((member) => member.accountId);
  const next = nextNight(options.now, cinema.weekday, cinema.time, cinema.timezone);
  const pickerAt = pickerIndex(cinema.rotationAnchor, next.at, memberIds.length, cinema.rotationShift);
  const pickerId = memberIds[pickerAt] ?? "";
  const queue = data.titles.filter((title) => title.status === "queued");
  const watchedTitles = data.titles.filter((title) => title.status === "watched");
  const today = localDate(options.now, cinema.timezone);
  const ratingsOf = (nightId: string) => data.ratings.filter((rating) => rating.nightId === nightId);
  const average = (nightIds: string[]): number | null => {
    const stars = data.ratings.filter((rating) => nightIds.includes(rating.nightId)).map((rating) => rating.stars);
    return stars.length ? round1(stars.reduce((a, b) => a + b, 0) / stars.length) : null;
  };
  const titleCard = (title: Title) => ({
    id: title.id, title: title.title, year: title.year, poster: title.poster, runtime: title.runtime, rating: title.rating, genres: title.genres,
    watch: title.watch, summary: title.summary, form: title.form, page: title.page, imdbId: title.imdbId, playable: Boolean(title.playUrl), playUrl: title.playUrl,
    addedBy: who(title.addedBy),
  });
  const counts = tallies(queue.map((title) => title.id), data.votes, memberIds, options.me);
  const nightCard = (night: Night) => {
    const title = data.titles.find((one) => one.id === night.titleId);
    const ratings = ratingsOf(night.id);
    return {
      id: night.id, date: night.date, title: title ? { id: title.id, title: title.title, year: title.year, poster: title.poster, runtime: title.runtime, genres: title.genres } : null,
      picker: who(night.pickerId), loggedBy: who(night.loggedBy), attendees: night.attendees.map((id) => who(id)!), guests: night.guests, note: night.note,
      ratings: ratings.map((rating) => ({ ...who(rating.accountId)!, stars: rating.stars, note: rating.note })),
      average: average([night.id]), mine: ratings.find((rating) => rating.accountId === options.me)?.stars ?? null,
    };
  };
  const vault = watchedTitles.map((title) => {
    const nights = data.nights.filter((night) => night.titleId === title.id);
    return { ...titleCard(title), nights: nights.map(nightCard), average: average(nights.map((night) => night.id)), lastWatched: nights[0]?.date ?? null };
  }).sort((a, b) => (b.lastWatched ?? "").localeCompare(a.lastWatched ?? ""));
  const stats = numbers({
    titles: data.titles.map((title) => ({ id: title.id, title: title.title, year: title.year, runtime: title.runtime, genres: title.genres, poster: title.poster })),
    nights: data.nights, ratings: data.ratings, memberIds, today,
  });
  const yesVotes = new Map(counts.map((one) => [one.titleId, one.yes]));
  const suggestion = suggest(queue, vault.map((one) => ({ genres: one.genres, average: one.average })), yesVotes, cinema.pickId);
  const memory = onThisNight(data.nights, today);
  const pick = cinema.pickId ? queue.find((title) => title.id === cinema.pickId) : undefined;
  return {
    cinema: {
      id: cinema.id, name: cinema.name, weekday: cinema.weekday, day: WEEKDAYS[cinema.weekday], time: cinema.time, timezone: cinema.timezone,
      owner: who(cinema.ownerId), youOwn: cinema.ownerId === options.me, invite: `${options.site}/night/join/${cinema.inviteCode}`,
      seats: { taken: memberIds.length, max: MAX_MEMBERS },
    },
    members: data.members.map((member) => ({ ...who(member.accountId)!, owner: member.accountId === cinema.ownerId, joinedAt: member.joinedAt })),
    tonight: {
      next: { at: new Date(next.at).toISOString(), ms: next.at, date: next.date, inProgress: next.inProgress, countdown: countdown(options.now, next.at) },
      pick: pick ? { ...titleCard(pick), note: cinema.pickNote } : null,
      picker: who(pickerId),
      counts: { queued: queue.length, watched: watchedTitles.length, nights: data.nights.length },
      milestone: milestone(data.nights.length),
      suggestion: suggestion ? { ...titleCard(queue.find((title) => title.id === suggestion.titleId)!), reason: suggestion.reason } : null,
      memory: memory ? { yearsAgo: memory.yearsAgo, night: nightCard(memory.night) } : null,
      activity: data.activity.map((one) => ({ ...who(one.accountId)!, kind: one.kind, subject: one.subject, at: one.at })),
    },
    queue: queue.map((title) => ({ ...titleCard(title), pinned: title.id === cinema.pickId, votes: counts.find((one) => one.titleId === title.id)! })),
    matches: counts.filter((one) => one.match).map((one) => one.titleId),
    vault,
    nights: data.nights.map(nightCard),
    numbers: {
      ...stats,
      members: stats.members.map((one) => ({ ...who(one.accountId)!, rated: one.rated, average: one.average, picks: one.picks })),
      year: { ...stats.year, topPicker: stats.year.topPicker ? who(stats.year.topPicker) : null },
    },
  };
}

export type CinemaView = ReturnType<typeof view>;
