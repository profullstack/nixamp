/**
 * Movie Night (nixamp.com/night) for the terminal and MCP: the same API the
 * page uses, with this machine's sign-in (or the session an MCP call came with).
 */
import { readSession } from "./session.ts";
import type { CinemaView, ScreenHit } from "./movie-night.ts";

export interface NightOptions {
  site?: string;
  token?: string;
  fetcher?: typeof fetch;
}

export interface CinemaSummary { id: string; name: string; members: number; weekday: number; time: string; timezone: string; youOwn: boolean }

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function where(options: NightOptions): { site: string; token: string } {
  const session = readSession();
  const site = (options.site ?? session?.site ?? process.env["NIXAMP_SITE"] ?? "https://nixamp.com").replace(/\/+$/, "");
  const token = options.token ?? session?.token ?? "";
  if (!token) throw new Error("not signed in: run `nixamp login` (or set NIXAMP_TOKEN)");
  return { site, token };
}

export async function nightApi<T>(path: string, options: NightOptions = {}, method = "GET", body?: unknown): Promise<T> {
  const { site, token } = where(options);
  const response = await (options.fetcher ?? fetch)(`${site}/api/v1/night${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(20_000),
  });
  const data = await response.json().catch(() => ({})) as T & { error?: string };
  if (!response.ok) throw new Error(data.error ?? `nixamp.com answered ${response.status}`);
  return data;
}

export const cinemas = async (options: NightOptions = {}): Promise<CinemaSummary[]> => (await nightApi<{ cinemas: CinemaSummary[] }>("/cinemas", options)).cinemas;

/** A cinema by id, by (part of) its name, or the only/first one. */
export async function resolveCinema(asked: string | undefined, options: NightOptions = {}): Promise<string> {
  const all = await cinemas(options);
  if (all.length === 0) throw new Error("you are in no cinema yet: `nixamp night create NAME` or `nixamp night join LINK`");
  if (!asked) return all[0]!.id;
  const wanted = asked.toLowerCase();
  const found = all.find((one) => one.id === asked) ?? all.find((one) => one.name.toLowerCase() === wanted) ?? all.find((one) => one.name.toLowerCase().includes(wanted));
  if (!found) throw new Error(`no cinema "${asked}"; yours: ${all.map((one) => one.name).join(", ")}`);
  return found.id;
}

export const cinema = (id: string, options: NightOptions = {}): Promise<CinemaView> => nightApi<CinemaView>(`/cinemas/${id}`, options);
export const createCinema = (input: Record<string, unknown>, options: NightOptions = {}): Promise<CinemaView> => nightApi<CinemaView>("/cinemas", options, "POST", input);
export const joinCinema = (code: string, options: NightOptions = {}): Promise<CinemaView> => nightApi<CinemaView>("/join", options, "POST", { code });
export const search = async (query: string, options: NightOptions = {}): Promise<ScreenHit[]> => (await nightApi<{ results: ScreenHit[] }>(`/search?q=${encodeURIComponent(query)}`, options)).results;

/** Add the best match for `query` (or a search hit) to the queue. */
export async function addTitle(id: string, query: string | ScreenHit, options: NightOptions = {}, pick = 0): Promise<{ added: ScreenHit; view: CinemaView }> {
  const hit = typeof query === "string" ? (await search(query, options))[pick] : query;
  if (!hit) throw new Error(`nothing on nichedb matches "${String(query)}"`);
  const answer = await nightApi<{ view: CinemaView }>(`/cinemas/${id}/titles`, options, "POST", hit);
  return { added: hit, view: answer.view };
}

/** A queued title by id or by (part of) its name. */
export function titleIn(view: CinemaView, asked: string): string {
  const wanted = asked.toLowerCase();
  const all = [...view.queue, ...view.vault];
  const found = all.find((one) => one.id === asked) ?? all.find((one) => one.title.toLowerCase() === wanted) ?? all.find((one) => one.title.toLowerCase().includes(wanted));
  if (!found) throw new Error(`no title "${asked}" in ${view.cinema.name}`);
  return found.id;
}

export const pin = (id: string, titleId: string | null, options: NightOptions = {}): Promise<CinemaView> => nightApi<CinemaView>(`/cinemas/${id}/pick`, options, "POST", { titleId });
export const vote = (id: string, titleId: string, yes: boolean, options: NightOptions = {}): Promise<CinemaView> => nightApi<CinemaView>(`/cinemas/${id}/votes`, options, "POST", { titleId, yes });
export const logNight = async (id: string, input: Record<string, unknown>, options: NightOptions = {}): Promise<CinemaView> => (await nightApi<{ view: CinemaView }>(`/cinemas/${id}/nights`, options, "POST", input)).view;
export const rate = (id: string, nightId: string, stars: number, note: string, options: NightOptions = {}): Promise<CinemaView> => nightApi<CinemaView>(`/cinemas/${id}/nights/${nightId}/rating`, options, "POST", { stars, note });
export const nudge = (id: string, options: NightOptions = {}): Promise<{ nudged: string }> => nightApi(`/cinemas/${id}/nudge`, options, "POST", {});
export const numbersOf = (id: string, options: NightOptions = {}): Promise<CinemaView["numbers"]> => nightApi(`/cinemas/${id}/numbers`, options);

// ---------------------------------------------------------------- text

const runtime = (minutes: number | null): string => (minutes ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : "");
const stars = (n: number | null): string => (n ? "★".repeat(Math.round(n)) + "☆".repeat(5 - Math.round(n)) : "");

export function tonightText(view: CinemaView): string {
  const t = view.tonight;
  const pick = t.pick
    ? `Pinned: ${t.pick.title}${t.pick.year ? ` (${t.pick.year})` : ""}  ${[runtime(t.pick.runtime), t.pick.rating ? `★ ${t.pick.rating}/10` : "", t.pick.genres.join(", ")].filter(Boolean).join(" · ")}\n  where to watch: ${t.pick.watch.length ? t.pick.watch.join(", ") : "unknown"}${t.pick.playable ? " · playable on nixamp (Watch together)" : ""}${t.pick.note ? `\n  note: ${t.pick.note}` : ""}`
    : "Nothing pinned: `nixamp night pick TITLE`";
  return [
    `${view.cinema.name}  ·  ${view.members.map((m) => (m.you ? `${m.handle} (you)` : m.handle)).join(", ")}`,
    `Movie night: ${DAYS[view.cinema.weekday]} ${view.cinema.time} ${view.cinema.timezone}  ·  ${t.next.inProgress ? "on now" : `in ${t.next.countdown}`}`,
    pick,
    `${t.picker ? (t.picker.you ? "Your turn to pick" : `${t.picker.handle}'s turn to pick`) : ""}  ·  ${t.counts.queued} queued, ${t.counts.watched} watched${t.milestone.label ? `  ·  ${t.milestone.label}` : ""}`,
    t.suggestion ? `From the queue: ${t.suggestion.title} (${t.suggestion.reason})` : "",
    t.memory?.night.title ? `On this night ${t.memory.yearsAgo} year(s) ago: ${t.memory.night.title.title}` : "",
    `Invite: ${view.cinema.invite}`,
  ].filter(Boolean).join("\n");
}

export function queueText(view: CinemaView): string {
  if (view.queue.length === 0) return "The queue is empty: `nixamp night add TITLE`";
  return view.queue.map((t, i) => `${String(i + 1).padStart(2)}. ${t.title}${t.year ? ` (${t.year})` : ""}${t.pinned ? "  [pinned]" : ""}${view.matches.includes(t.id) ? "  [match]" : ""}  yes ${t.votes.yes} / no ${t.votes.no}  ${t.id}`).join("\n");
}

export function vaultText(view: CinemaView): string {
  if (view.vault.length === 0) return "Nothing watched yet.";
  return view.vault.map((t) => `${t.lastWatched ?? ""}  ${t.title}${t.year ? ` (${t.year})` : ""}  ${t.average ? `${stars(t.average)} ${t.average}` : "unrated"}\n${t.nights.map((n) => `    picked by ${n.picker?.handle ?? "?"}${n.guests.length ? `, guests ${n.guests.join(", ")}` : ""}; ${n.ratings.map((r) => `${r.handle} ${stars(r.stars)}${r.note ? ` "${r.note}"` : ""}`).join("; ") || "no stars yet"}  (night ${n.id})`).join("\n")}`).join("\n");
}

export function nightsText(view: CinemaView): string {
  if (view.nights.length === 0) return "No nights logged yet.";
  return view.nights.map((n) => `${n.date}  ${n.title?.title ?? ""}  picked by ${n.picker?.handle ?? "?"}  with ${n.attendees.map((a) => a.handle).join(", ")}${n.guests.length ? ` + ${n.guests.join(", ")}` : ""}${n.average ? `  ${n.average}★` : ""}${n.note ? `  "${n.note}"` : ""}  (${n.id})`).join("\n");
}

export function numbersText(numbers: CinemaView["numbers"]): string {
  const y = numbers.year;
  return [
    `${numbers.films} films · ${numbers.hours} hours · streak ${numbers.streakWeeks} week(s) (longest ${numbers.longestStreakWeeks})`,
    numbers.topGenres.length ? `Top genres: ${numbers.topGenres.map((g) => `${g.genre} ${g.films}`).join(", ")}` : "",
    `Members: ${numbers.members.map((m) => `${m.handle} avg ${m.average ?? "-"} (${m.rated} rated, ${m.picks} picks)`).join("; ")}`,
    numbers.byMonth.length ? `By month: ${numbers.byMonth.map((m) => `${m.month} ${m.films}`).join(", ")}` : "",
    `${y.year} in review: ${y.films} films, ${y.hours} hours${y.topGenre ? `, mostly ${y.topGenre}` : ""}${y.best ? `, best ${y.best.title} (${y.best.average}★)` : ""}${y.topPicker ? `, ${y.topPicker.handle} picked most` : ""}`,
  ].filter(Boolean).join("\n");
}
