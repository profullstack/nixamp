/**
 * Movie Night on nixamp.com (movie-night.ts): the page and the API.
 *
 *   GET    /night                                       the app (Tonight, Queue, Vault, Nights, Numbers)
 *   GET    /night/join/<code>                           an invite link: join a cinema
 *   GET    /api/v1/night/search?q=                      films and shows from nichedb (screen), merged per title
 *   GET    /api/v1/night/cinemas                        your cinemas
 *   POST   /api/v1/night/cinemas                        {name, weekday, time, timezone} -> a cinema, you its owner
 *   GET    /api/v1/night/cinemas/<id>                   everything a member sees (one answer for every tab)
 *   PATCH  /api/v1/night/cinemas/<id>                   {name?, weekday?, time?, timezone?} (owner), {pickNote?} (anyone)
 *   DELETE /api/v1/night/cinemas/<id>                   the owner deletes it, and everything in it
 *   POST   /api/v1/night/join                           {code}
 *   POST   /api/v1/night/cinemas/<id>/leave             {handle?} leave, or the owner removes a member
 *   POST   /api/v1/night/cinemas/<id>/invite            {handle} tell an account (by its public handle) about the invite link
 *   POST   /api/v1/night/cinemas/<id>/invite/reset      a new invite link (owner)
 *   POST   /api/v1/night/cinemas/<id>/titles            a search hit (or {title, year, ...}), optional playUrl
 *   PATCH  /api/v1/night/cinemas/<id>/titles/<tid>      {playUrl}
 *   DELETE /api/v1/night/cinemas/<id>/titles/<tid>
 *   POST   /api/v1/night/cinemas/<id>/order             {ids: [...]}
 *   POST   /api/v1/night/cinemas/<id>/pick              {titleId|null}
 *   POST   /api/v1/night/cinemas/<id>/votes             {titleId, yes} ; DELETE clears your round
 *   POST   /api/v1/night/cinemas/<id>/nights            {titleId?, date?, attendees?: handles, guests?, note?, stars?}
 *   POST   /api/v1/night/cinemas/<id>/nights/<nid>/rating  {stars, note?}
 *   DELETE /api/v1/night/cinemas/<id>/nights/<nid>
 *   POST   /api/v1/night/cinemas/<id>/nudge             tell whoever's turn it is to pick
 *   POST   /api/v1/night/cinemas/<id>/watch             start a room for the pick when the group can play it here
 *   GET    /api/v1/night/cinemas/<id>/numbers           the Numbers tab alone
 *
 * Every /api route wants a signed-in account (session cookie or bearer
 * token); a cinema answers 404 to anybody who is not in it. People are
 * shown by their public handle, never an email.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { MovieNights, NightError, searchScreen, view, type ScreenHit } from "./movie-night.ts";
import { nightCsp, nightPage } from "./night-page.ts";
import type { Notification } from "./notify.ts";
import { adCsp, withPageAd, type GuideAds } from "./station-guide.ts";

const API = "/api/v1/night";
const CINEMA = /^\/api\/v1\/night\/cinemas\/([0-9a-f-]{36})(?:\/(.+))?$/;
const JOIN_PAGE = /^\/night\/join\/([a-z0-9]{6,40})\/?$/;

export function isNightPath(path: string): boolean {
  return path === "/night" || path === "/night/" || JOIN_PAGE.test(path) || path === API || path.startsWith(`${API}/`);
}

export interface NightRoutesContext {
  nights: MovieNights;
  account: () => Promise<{ id: string; email: string } | null>;
  handles?: { many(ids: string[]): Promise<Map<string, string>>; holder(handle: string): Promise<string> };
  fallbackHandle: (id: string) => string;
  json: (response: ServerResponse, status: number, body: unknown) => void;
  readBody: (request: IncomingMessage) => Promise<string>;
  site: string;
  /** Tell one account something, on whatever it asked to be told on. */
  notify?: (accountId: string, note: Notification) => void;
  /** Open a live room playing `playUrl` for the group; its link and the play link. */
  watchTogether?: (ownerId: string, title: string, playUrl: string) => Promise<{ room: string; play: string }>;
  search?: (query: string) => Promise<ScreenHit[]>;
  ads?: GuideAds;
  /** The shared Profullstack footer (and webring row), as every nixamp.com page has it. */
  footer?: (html: string) => string;
  now?: () => number;
}

async function body(request: IncomingMessage, ctx: NightRoutesContext): Promise<Record<string, unknown>> {
  const raw = await ctx.readBody(request);
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    throw new NightError("send JSON", 400);
  }
}

export async function handleNightRoutes(request: IncomingMessage, response: ServerResponse, path: string, url: URL, ctx: NightRoutesContext): Promise<boolean> {
  if (!isNightPath(path)) return false;
  const method = request.method ?? "GET";
  const now = ctx.now ?? Date.now;

  if (!path.startsWith(API)) {
    if (method !== "GET" && method !== "HEAD") {
      response.writeHead(405, { allow: "GET, HEAD" });
      response.end();
      return true;
    }
    const me = await ctx.account();
    const join = JOIN_PAGE.exec(path)?.[1] ?? "";
    const invite = join ? await ctx.nights.preview(join).catch(() => null) : null;
    // Signed out, this is an inner page like any other: one text link. Signed in, none.
    const ads = me ? {} : ctx.ads ?? {};
    const page = (ctx.footer ?? ((html: string) => html))(withPageAd(nightPage({ signedIn: Boolean(me), join, invite: invite ? { name: invite.name, members: invite.members } : null }), ads));
    response.writeHead(join && !invite ? 404 : 200, {
      "content-type": "text/html; charset=utf-8", "content-security-policy": adCsp(nightCsp(page), ads), "cache-control": "no-store",
      "referrer-policy": "no-referrer", "x-content-type-options": "nosniff",
    });
    response.end(method === "HEAD" ? undefined : page);
    return true;
  }

  try {
    const me = await ctx.account();
    if (!me) {
      ctx.json(response, 401, { error: "sign in to nixamp.com (a session, or a nixamp token as the bearer)" });
      return true;
    }
    const handlesFor = async (ids: string[]): Promise<Map<string, string>> => {
      const found = ctx.handles ? await ctx.handles.many(ids) : new Map<string, string>();
      for (const id of ids) if (!found.get(id)) found.set(id, ctx.fallbackHandle(id));
      return found;
    };
    const idOf = async (handle: unknown): Promise<string> => {
      const asked = typeof handle === "string" ? handle.trim().replace(/^@/, "") : "";
      const id = asked && ctx.handles ? await ctx.handles.holder(asked) : "";
      if (!id) throw new NightError(`no nixamp account goes by "${asked}"`, 404);
      return id;
    };
    const full = async (cinemaId: string) => {
      const data = await ctx.nights.data(cinemaId, me.id);
      const ids = [...new Set([...data.members.map((m) => m.accountId), ...data.titles.map((t) => t.addedBy), ...data.nights.flatMap((n) => [n.pickerId, n.loggedBy, ...n.attendees]), ...data.activity.map((a) => a.accountId)].filter(Boolean))];
      return view(data, { now: now(), me: me.id, handles: await handlesFor(ids), site: ctx.site });
    };

    if (path === `${API}/search` && method === "GET") {
      const q = url.searchParams.get("q") ?? "";
      ctx.json(response, 200, { query: q, results: await (ctx.search ?? ((query: string) => searchScreen(query)))(q) });
      return true;
    }
    if (path === `${API}/cinemas` && method === "GET") {
      const mine = await ctx.nights.mine(me.id);
      ctx.json(response, 200, { cinemas: mine.map((one) => ({ id: one.id, name: one.name, members: one.members, weekday: one.weekday, time: one.time, timezone: one.timezone, youOwn: one.ownerId === me.id })) });
      return true;
    }
    if (path === `${API}/cinemas` && method === "POST") {
      const made = await ctx.nights.create(me.id, await body(request, ctx));
      ctx.json(response, 201, await full(made.id));
      return true;
    }
    if (path === `${API}/join` && method === "POST") {
      const input = await body(request, ctx);
      const code = String(input["code"] ?? "").trim().replace(/^.*\/night\/join\//, "").replace(/\/+$/, "");
      const joined = await ctx.nights.join(code, me.id);
      const owner = joined.ownerId;
      if (owner !== me.id) {
        const handle = (await handlesFor([me.id])).get(me.id)!;
        ctx.notify?.(owner, { title: `${handle} joined ${joined.name}`, body: `${handle} took a seat in your movie night.`, url: `${ctx.site}/night?c=${joined.id}` });
      }
      ctx.json(response, 200, await full(joined.id));
      return true;
    }

    const match = CINEMA.exec(path);
    if (!match) {
      ctx.json(response, 404, { error: "no such movie night route" });
      return true;
    }
    const cinemaId = match[1]!;
    const rest = match[2] ?? "";
    const parts = rest.split("/");

    if (!rest && method === "GET") {
      ctx.json(response, 200, await full(cinemaId));
      return true;
    }
    if (!rest && method === "PATCH") {
      await ctx.nights.update(cinemaId, me.id, await body(request, ctx));
      ctx.json(response, 200, await full(cinemaId));
      return true;
    }
    if (!rest && method === "DELETE") {
      await ctx.nights.remove(cinemaId, me.id);
      ctx.json(response, 200, { deleted: cinemaId });
      return true;
    }
    if (rest === "numbers" && method === "GET") {
      ctx.json(response, 200, (await full(cinemaId)).numbers);
      return true;
    }
    if (rest === "leave" && method === "POST") {
      const input = await body(request, ctx);
      const member = input["handle"] ? await idOf(input["handle"]) : me.id;
      await ctx.nights.leave(cinemaId, me.id, member);
      ctx.json(response, 200, member === me.id ? { left: cinemaId } : await full(cinemaId));
      return true;
    }
    if (rest === "invite" && method === "POST") {
      const input = await body(request, ctx);
      const target = await idOf(input["handle"]);
      const current = await full(cinemaId);
      if (current.members.some((member) => member.handle === (input["handle"] as string).trim().replace(/^@/, ""))) throw new NightError("already a member", 409);
      const from = (await handlesFor([me.id])).get(me.id)!;
      ctx.notify?.(target, { title: `${from} invited you to ${current.cinema.name}`, body: `A shared movie night on nixamp: one queue, a weekly night, and everybody's stars. Take a seat:`, url: current.cinema.invite });
      await ctx.nights.activity(cinemaId, me.id, "invited", (await handlesFor([target])).get(target)!);
      ctx.json(response, 200, { invited: true, link: current.cinema.invite, notified: Boolean(ctx.notify) });
      return true;
    }
    if (rest === "invite/reset" && method === "POST") {
      await ctx.nights.resetInvite(cinemaId, me.id);
      ctx.json(response, 200, await full(cinemaId));
      return true;
    }
    if (rest === "titles" && method === "POST") {
      const title = await ctx.nights.addTitle(cinemaId, me.id, await body(request, ctx));
      ctx.json(response, 201, { added: title.id, view: await full(cinemaId) });
      return true;
    }
    if (parts[0] === "titles" && parts[1] && !parts[2]) {
      if (method === "PATCH") {
        const input = await body(request, ctx);
        if (input["playUrl"] && input["rights"] !== true) throw new NightError("say the group has the right to play it (rights: true)", 422);
        await ctx.nights.setPlayUrl(cinemaId, me.id, parts[1], input["playUrl"] ?? "");
        ctx.json(response, 200, await full(cinemaId));
        return true;
      }
      if (method === "DELETE") {
        await ctx.nights.removeTitle(cinemaId, me.id, parts[1]);
        ctx.json(response, 200, await full(cinemaId));
        return true;
      }
    }
    if (rest === "order" && method === "POST") {
      await ctx.nights.reorder(cinemaId, me.id, (await body(request, ctx))["ids"]);
      ctx.json(response, 200, await full(cinemaId));
      return true;
    }
    if (rest === "pick" && method === "POST") {
      const input = await body(request, ctx);
      await ctx.nights.pin(cinemaId, me.id, typeof input["titleId"] === "string" && input["titleId"] ? input["titleId"] : null);
      ctx.json(response, 200, await full(cinemaId));
      return true;
    }
    if (rest === "votes" && method === "POST") {
      const input = await body(request, ctx);
      await ctx.nights.vote(cinemaId, me.id, String(input["titleId"] ?? ""), input["yes"]);
      ctx.json(response, 200, await full(cinemaId));
      return true;
    }
    if (rest === "votes" && method === "DELETE") {
      await ctx.nights.clearVotes(cinemaId, me.id);
      ctx.json(response, 200, await full(cinemaId));
      return true;
    }
    if (rest === "nights" && method === "POST") {
      const input = await body(request, ctx);
      const attendees = Array.isArray(input["attendees"]) ? await Promise.all((input["attendees"] as unknown[]).slice(0, 8).map(idOf)) : [];
      const picker = input["picker"] ? await idOf(input["picker"]) : "";
      const night = await ctx.nights.logNight(cinemaId, me.id, {
        titleId: input["titleId"], date: input["date"], guests: input["guests"], note: input["note"], stars: input["stars"],
        ...(attendees.length ? { attendees } : {}), ...(picker ? { pickerId: picker } : {}),
      });
      ctx.json(response, 201, { logged: night.id, view: await full(cinemaId) });
      return true;
    }
    if (parts[0] === "nights" && parts[1] && parts[2] === "rating" && method === "POST") {
      const input = await body(request, ctx);
      await ctx.nights.rate(cinemaId, me.id, parts[1], input["stars"], input["note"]);
      ctx.json(response, 200, await full(cinemaId));
      return true;
    }
    if (parts[0] === "nights" && parts[1] && !parts[2] && method === "DELETE") {
      await ctx.nights.removeNight(cinemaId, me.id, parts[1]);
      ctx.json(response, 200, await full(cinemaId));
      return true;
    }
    if (rest === "nudge" && method === "POST") {
      const current = await full(cinemaId);
      const picker = current.tonight.picker;
      if (!picker) throw new NightError("nobody's turn yet", 409);
      if (picker.you) throw new NightError("it is your turn: pin a pick from the queue", 409);
      const data = await ctx.nights.data(cinemaId, me.id);
      const handles = await handlesFor(data.members.map((m) => m.accountId));
      const pickerId = data.members.map((m) => m.accountId).find((id) => handles.get(id) === picker.handle) ?? "";
      const from = handles.get(me.id)!;
      ctx.notify?.(pickerId, { title: `Your turn to pick for ${current.cinema.name}`, body: `${from} nudged you: movie night is ${current.cinema.day} at ${current.cinema.time} (${current.cinema.timezone}). Pin something from the queue.`, url: `${ctx.site}/night?c=${cinemaId}` });
      await ctx.nights.activity(cinemaId, me.id, "nudged", picker.handle);
      ctx.json(response, 200, { nudged: picker.handle, notified: Boolean(ctx.notify) });
      return true;
    }
    if (rest === "watch" && method === "POST") {
      const current = await full(cinemaId);
      const pick = current.tonight.pick;
      if (!pick) throw new NightError("pin a pick first", 409);
      if (!pick.playUrl || !ctx.watchTogether) {
        ctx.json(response, 409, { error: "nixamp cannot play this one for your group; watch it where it streams", where: pick.watch, page: pick.page });
        return true;
      }
      const room = await ctx.watchTogether(me.id, `Movie night: ${pick.title}`, pick.playUrl);
      await ctx.nights.activity(cinemaId, me.id, "started", pick.title);
      const data = await ctx.nights.data(cinemaId, me.id);
      const from = (await handlesFor([me.id])).get(me.id)!;
      for (const member of data.members) {
        if (member.accountId !== me.id) ctx.notify?.(member.accountId, { title: `${pick.title} is starting`, body: `${from} opened the room for ${current.cinema.name}.`, url: room.room });
      }
      ctx.json(response, 200, room);
      return true;
    }
    ctx.json(response, 404, { error: "no such movie night route" });
    return true;
  } catch (error) {
    if (error instanceof NightError) {
      ctx.json(response, error.status, { error: error.message });
      return true;
    }
    console.error(`  movie night: ${(error as Error).stack ?? error}`);
    ctx.json(response, 500, { error: "the movie night service failed" });
    return true;
  }
}
