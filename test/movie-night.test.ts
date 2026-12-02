import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import {
  cleanPlayUrl, countdown, matches, mergeScreen, milestone, MovieNights, nextNight, numbers, onThisNight, ordinal, parseTime, parseWeekday, pickerIndex,
  streak, suggest, tallies, validTimeZone, WEEK_MS, zonedInstant,
} from "../src/movie-night.ts";
import { NIGHT_TOOLS } from "../src/night-mcp.ts";
import { unannotated } from "../src/mcp-annotations.ts";
import { isNightPath } from "../src/night-routes.ts";
import { nightCsp, nightPage, NIGHT_CSP } from "../src/night-page.ts";
import { Accounts } from "../src/accounts.ts";
import { Handles } from "../src/handles.ts";
import { createServer, EmptyEngine } from "../src/server.ts";

// ------------------------------------------------------------ countdown

test("the next night is the coming weekday at the group's own wall-clock time", () => {
  // Monday 2026-11-30 12:00 UTC = 04:00 in Los Angeles. Friday 20:00 LA is Saturday 04:00 UTC.
  const now = Date.UTC(2026, 10, 30, 12, 0);
  const night = nextNight(now, 5, "20:00", "America/Los_Angeles");
  assert.equal(new Date(night.at).toISOString(), "2026-12-05T04:00:00.000Z");
  assert.equal(night.date, "2026-12-04");
  assert.equal(night.inProgress, false);
  // The same instant in Tokyo is already Monday 21:00, so a Monday 20:00 night there is on now.
  const tokyo = nextNight(now, 1, "20:00", "Asia/Tokyo");
  assert.equal(tokyo.inProgress, true);
  assert.equal(new Date(tokyo.at).toISOString(), "2026-11-30T11:00:00.000Z");
  // Five hours after it started, it is next week's.
  const later = nextNight(now + 5 * 3600_000, 1, "20:00", "Asia/Tokyo");
  assert.equal(new Date(later.at).toISOString(), "2026-12-07T11:00:00.000Z");
});

test("a night across the DST change keeps its local time", () => {
  // US clocks go back 2026-11-01. Friday 2026-10-30 20:00 PDT = 03:00Z; Friday 2026-11-06 20:00 PST = 04:00Z.
  assert.equal(new Date(zonedInstant(2026, 10, 30, 20, 0, "America/Los_Angeles")).toISOString(), "2026-10-31T03:00:00.000Z");
  assert.equal(new Date(nextNight(Date.UTC(2026, 10, 2, 12), 5, "20:00", "America/Los_Angeles").at).toISOString(), "2026-11-07T04:00:00.000Z");
});

test("countdown, times, weekdays and zones parse the way people type them", () => {
  assert.equal(countdown(0, (3 * 86400 + 4 * 3600 + 5 * 60 + 6) * 1000), "3d 04:05:06");
  assert.equal(countdown(0, 59_000), "00:00:59");
  assert.equal(countdown(10, 5), "now");
  assert.deepEqual(parseTime("8:30"), [8, 30]);
  assert.equal(parseTime("25:00"), null);
  assert.equal(parseWeekday("Wed"), 3);
  assert.equal(parseWeekday("friday"), 5);
  assert.equal(parseWeekday(0), 0);
  assert.equal(parseWeekday("fr"), null);
  assert.equal(validTimeZone("Europe/Berlin"), "Europe/Berlin");
  assert.equal(validTimeZone("Mars/Olympus"), "");
});

// ------------------------------------------------------------ rotation

test("the pick rotates through the members one week at a time, DST weeks included", () => {
  const anchor = Date.UTC(2026, 0, 2, 4);
  const picks = [0, 1, 2, 3, 4].map((week) => pickerIndex(anchor, anchor + week * WEEK_MS, 3));
  assert.deepEqual(picks, [0, 1, 2, 0, 1]);
  // An hour short (spring forward) is still one week on.
  assert.equal(pickerIndex(anchor, anchor + WEEK_MS - 3600_000, 3), 1);
  // A shift keeps whose turn it was when the night moves.
  assert.equal(pickerIndex(anchor, anchor, 3, 2), 2);
  assert.equal(pickerIndex(anchor, anchor, 0), -1);
});

// ------------------------------------------------------------ yes/no

test("a match is a title every member said yes to; the rest are tallied", () => {
  const votes = [
    { titleId: "a", accountId: "x", yes: true }, { titleId: "a", accountId: "y", yes: true },
    { titleId: "b", accountId: "x", yes: true }, { titleId: "b", accountId: "y", yes: false },
    { titleId: "c", accountId: "x", yes: true },
    // Somebody who left does not count.
    { titleId: "c", accountId: "gone", yes: true },
  ];
  assert.deepEqual(matches(["a", "b", "c"], votes, ["x", "y"]), ["a"]);
  const [a, b, c] = tallies(["a", "b", "c"], votes, ["x", "y"], "y");
  assert.deepEqual(a, { titleId: "a", yes: 2, no: 0, waiting: 0, match: true, mine: true });
  assert.deepEqual(b, { titleId: "b", yes: 1, no: 1, waiting: 0, match: false, mine: false });
  assert.deepEqual(c, { titleId: "c", yes: 1, no: 0, waiting: 1, match: false, mine: null });
});

// ------------------------------------------------------------ numbers

test("numbers: hours, streaks, genres, member averages, months and the year in review", () => {
  const titles = [
    { id: "t1", title: "Dune: Part Two", year: 2024, runtime: 166, genres: ["Science Fiction", "Drama"], poster: null },
    { id: "t2", title: "Past Lives", year: 2023, runtime: 106, genres: ["Drama", "Romance"], poster: null },
    { id: "t3", title: "Paddington 2", year: 2017, runtime: 104, genres: ["Comedy"], poster: null },
  ];
  const nights = [
    { id: "n1", titleId: "t1", date: "2026-11-27", pickerId: "x", attendees: ["x", "y"], guests: ["Sam"] },
    { id: "n2", titleId: "t2", date: "2026-11-20", pickerId: "y", attendees: ["x", "y"], guests: [] },
    { id: "n3", titleId: "t3", date: "2026-11-13", pickerId: "x", attendees: ["x"], guests: [] },
    { id: "n4", titleId: "t3", date: "2025-12-01", pickerId: "y", attendees: ["y"], guests: [] },
  ];
  const ratings = [
    { nightId: "n1", accountId: "x", stars: 5 }, { nightId: "n1", accountId: "y", stars: 4 },
    { nightId: "n2", accountId: "x", stars: 3 }, { nightId: "n3", accountId: "x", stars: 4 },
  ];
  const result = numbers({ titles, nights, ratings, memberIds: ["x", "y"], today: "2026-12-02" });
  assert.equal(result.films, 4);
  assert.equal(result.hours, Math.round(((166 + 106 + 104 + 104) / 60) * 10) / 10);
  // Weeks of Nov 9, 16, 23 had nights; this week (Nov 30) has none yet and does not break it.
  assert.equal(result.streakWeeks, 3);
  assert.equal(result.longestStreakWeeks, 3);
  assert.deepEqual(result.topGenres.slice(0, 2), [{ genre: "Comedy", films: 2 }, { genre: "Drama", films: 2 }]);
  assert.deepEqual(result.members, [{ accountId: "x", rated: 3, average: 4, picks: 2 }, { accountId: "y", rated: 1, average: 4, picks: 2 }]);
  assert.deepEqual(result.byMonth.map((m) => [m.month, m.films]), [["2025-12", 1], ["2026-11", 3]]);
  assert.equal(result.year.year, 2026);
  assert.equal(result.year.films, 3);
  assert.equal(result.year.topGenre, "Drama");
  assert.deepEqual(result.year.best, { title: "Dune: Part Two", average: 4.5 });
  assert.equal(result.year.topPicker, "x");
  assert.equal(result.year.guests, 1);
});

test("a streak ends when a whole week goes by without a night", () => {
  assert.deepEqual(streak(["2026-11-02", "2026-11-23"], "2026-12-02"), { current: 1, longest: 1 });
  assert.deepEqual(streak([], "2026-12-02"), { current: 0, longest: 0 });
  assert.deepEqual(streak(["2026-11-30"], "2026-12-02"), { current: 1, longest: 1 });
});

test("milestones are the round numbers, fresh on the night they are reached", () => {
  assert.deepEqual(milestone(0), { reached: null, label: null, fresh: false, next: 1 });
  assert.deepEqual(milestone(10), { reached: 10, label: "10th film", fresh: true, next: 25 });
  assert.deepEqual(milestone(12), { reached: 10, label: "10th film", fresh: false, next: 25 });
  assert.equal(milestone(1).label, "First film");
  assert.equal(ordinal(22), "22nd");
  assert.equal(ordinal(13), "13th");
});

test("from the queue: the title in the genres this group rates highest, not AI", () => {
  const queue = [
    { id: "q1", genres: ["Horror"], rating: 8.5 },
    { id: "q2", genres: ["Drama", "Romance"], rating: 7.8 },
    { id: "q3", genres: [], rating: null },
  ];
  const watched = [{ genres: ["Drama"], average: 4.8 }, { genres: ["Horror"], average: 2 }];
  assert.deepEqual(suggest(queue, watched), { titleId: "q2", reason: "You rate Drama 4.8★ on average" });
  // The pinned pick is not suggested again.
  assert.equal(suggest(queue, watched, new Map(), "q2")?.titleId, "q3");
  // Yes votes count when nothing is rated yet.
  assert.deepEqual(suggest(queue, [], new Map([["q3", 2]])), { titleId: "q3", reason: "2 yes in the yes/no round" });
  assert.equal(suggest([], watched), null);
});

test("on this night: a night from a past year within three days of today", () => {
  const nights = [{ date: "2025-12-04", id: "a" }, { date: "2024-12-02", id: "b" }, { date: "2026-12-01", id: "c" }, { date: "2025-06-01", id: "d" }];
  assert.deepEqual(onThisNight(nights, "2026-12-02"), { night: { date: "2024-12-02", id: "b" }, yearsAgo: 2 });
  assert.deepEqual(onThisNight(nights.slice(0, 1), "2026-12-02"), { night: { date: "2025-12-04", id: "a" }, yearsAgo: 1 });
  assert.equal(onThisNight([{ date: "2026-12-02" }], "2026-12-02"), null);
});

// ------------------------------------------------------------ nichedb + input

test("nichedb's rows for one title merge: IMDb's rating, TMDB's poster and where it streams", () => {
  const hits = mergeScreen([
    { id: 1, title: "Oppenheimer", image_url: null, data: { provider: "imdb", imdbId: "tt15398776", rating: 8.2, runtimeMin: 180, genres: ["Biography", "Drama"], year: 2023, form: "movie" } },
    { id: 2, title: "Oppenheimer", image_url: "https://image.tmdb.org/p.jpg", summary: "The story of J. Robert Oppenheimer.", page: "https://nichedb.dev/i/2",
      data: { provider: "tmdb", imdbId: "tt15398776", rating: 8.022, runtimeMin: 181, genres: ["drama", "history"], year: 2023, watch: ["Peacock Premium"], streaming: { service: "Peacock" } } },
    { id: 3, title: "Oppenheimer", data: { imdbId: "tt0078037", year: 1980, form: "series", rating: 8.1 } },
  ]);
  assert.equal(hits.length, 2);
  const [film] = hits;
  assert.equal(film!.rating, 8.2);
  assert.equal(film!.runtime, 180);
  assert.equal(film!.poster, "https://image.tmdb.org/p.jpg");
  assert.deepEqual(film!.genres, ["Biography", "Drama"]);
  assert.deepEqual(film!.watch, ["Peacock Premium", "Peacock"]);
  assert.equal(film!.summary, "The story of J. Robert Oppenheimer.");
});

test("a play link must be one a live room would take: no admin links, no arbitrary pages", () => {
  assert.equal(cleanPlayUrl(""), "");
  assert.equal(cleanPlayUrl("https://media.example.com/film.mp4"), "https://media.example.com/film.mp4");
  assert.throws(() => cleanPlayUrl("https://example.com/watch?v=1"), /direct HTTPS media/);
  assert.throws(() => cleanPlayUrl("javascript:alert(1)"));
});

// ------------------------------------------------------------ surfaces

test("every movie night MCP tool is annotated, and the routes are what the page calls", () => {
  assert.deepEqual(unannotated(NIGHT_TOOLS), []);
  for (const path of ["/night", "/night/", "/night/join/abc23def45", "/api/v1/night/cinemas", "/api/v1/night/search"]) assert.ok(isNightPath(path), path);
  assert.ok(!isNightPath("/nightly"));
  assert.ok(!isNightPath("/night/join/../../etc"));
});

test("the page carries its script and style by hash, and signed out it asks to sign in", () => {
  const out = nightPage({ signedIn: false, join: "", invite: null });
  assert.match(out, /Sign in with nixamp/);
  assert.match(out, /redirect=%2Fnight#account-panel/);
  assert.match(NIGHT_CSP, /script-src 'sha256-/);
  assert.doesNotMatch(out, / style="/);
  assert.doesNotMatch(out, / on[a-z]+="/);
  const invited = nightPage({ signedIn: false, join: "abc23def45", invite: { name: "<Friday>", members: 3 } });
  assert.match(invited, /You are invited to &lt;Friday&gt;/);
  // The shared footer brings its own style and script: both are allowed by hash, nothing else is.
  const footed = out.replace("</body>", "<footer><style>.f{}</style><script>void 0</script></footer></body>");
  const csp = nightCsp(footed);
  assert.equal(csp.match(/sha256-/g)?.length, 4);
  assert.match(csp, /default-src 'none'/);
});

// ------------------------------------------------------------ the whole thing, over HTTP, on PostgreSQL

test("movie night over HTTP: create, join, queue, yes/no, pick, nudge, watch, rate, numbers, leave, delete", { skip: !process.env["NIXAMP_TEST_DATABASE_URL"] }, async () => {
  const schema = "night_" + randomUUID().replaceAll("-", "");
  const admin = new pg.Pool({ connectionString: process.env["NIXAMP_TEST_DATABASE_URL"] });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const db = new pg.Pool({ connectionString: process.env["NIXAMP_TEST_DATABASE_URL"], options: `-c search_path=${schema}` });
  const users = ["ana", "ben", "cy", "d4", "e5", "f6", "g7", "h8", "i9", "stranger"];
  const accounts = new Accounts({ connectionString: "", secret: "", system: {
    register: async () => ({}), login: async () => ({}),
    validateToken: async (token: string) => (users.includes(token) ? { userId: `id-${token}`, email: `${token}@example.com` } : null),
  } });
  const handles = new Handles(db);
  for (const user of users) await handles.claim(`id-${user}`, user);
  const told: { to: string; title: string }[] = [];
  const movieNights = new MovieNights(db);
  const server = createServer(new EmptyEngine(), {
    accounts, handles, movieNights, nightNotify: (to, note) => told.push({ to, title: note.title }),
    media: false, web: null, version: "test", load: async () => [],
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = async (path: string, method = "GET", body?: unknown, user = "ana") => {
    const response = await fetch(base + "/api/v1/night" + path, { method, headers: { "content-type": "application/json", ...(user ? { authorization: `Bearer ${user}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as any };
  };
  try {
    assert.equal((await call("/cinemas", "GET", undefined, "")).status, 401);
    const made = await call("/cinemas", "POST", { name: "Friday Films", weekday: "fri", time: "20:00", timezone: "America/Los_Angeles" });
    assert.equal(made.status, 201);
    const id = made.body.cinema.id as string;
    assert.equal(made.body.cinema.youOwn, true);
    assert.equal(made.body.tonight.picker.handle, "ana");
    assert.doesNotMatch(JSON.stringify(made.body), /@example\.com/);
    const code = (made.body.cinema.invite as string).split("/night/join/")[1]!;

    // A stranger learns nothing; the invite link seats people up to eight.
    assert.equal((await call(`/cinemas/${id}`, "GET", undefined, "stranger")).status, 404);
    const joined = await call("/join", "POST", { code: made.body.cinema.invite }, "ben");
    assert.equal(joined.status, 200);
    assert.deepEqual(joined.body.members.map((m: any) => m.handle), ["ana", "ben"]);
    assert.ok(told.some((one) => one.to === "id-ana" && /ben joined/.test(one.title)));
    for (const user of ["cy", "d4", "e5", "f6", "g7", "h8"]) assert.equal((await call("/join", "POST", { code }, user)).status, 200);
    assert.equal((await call("/join", "POST", { code }, "i9")).status, 409);
    for (const user of ["cy", "d4", "e5", "f6", "g7", "h8"]) assert.equal((await call(`/cinemas/${id}/leave`, "POST", {}, user)).status, 200);
    assert.equal((await call(`/cinemas/${id}/leave`, "POST", {}, "ana")).status, 409);

    // The page itself, signed in and out.
    const page = await fetch(base + "/night");
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy") ?? "", /script-src 'sha256-/);
    assert.equal((await fetch(base + "/night/join/zzzzzzzzzz")).status, 404);

    // The queue: two titles, the same one twice is one entry.
    const dune = { title: "Dune: Part Two", year: 2024, runtime: 166, rating: 8.5, genres: ["Science Fiction", "Drama"], watch: ["Max"], imdbId: "tt15239678", poster: "https://image.tmdb.org/d.jpg" };
    const lives = { title: "Past Lives", year: 2023, runtime: 106, rating: 7.8, genres: ["Drama", "Romance"], imdbId: "tt13238346" };
    const a = await call(`/cinemas/${id}/titles`, "POST", dune);
    assert.equal(a.status, 201);
    const b = await call(`/cinemas/${id}/titles`, "POST", lives, "ben");
    assert.equal((await call(`/cinemas/${id}/titles`, "POST", dune, "ben")).body.added, a.body.added);
    assert.deepEqual(b.body.view.queue.map((t: any) => t.title), ["Dune: Part Two", "Past Lives"]);
    assert.equal(b.body.view.queue[1].addedBy.handle, "ben");
    assert.equal((await call(`/cinemas/${id}/titles`, "POST", { title: "x", playUrl: "https://evil.example/page" })).status, 422);

    // Reorder, then the yes/no round: one match.
    const reordered = await call(`/cinemas/${id}/order`, "POST", { ids: [b.body.added] });
    assert.deepEqual(reordered.body.queue.map((t: any) => t.title), ["Past Lives", "Dune: Part Two"]);
    await call(`/cinemas/${id}/votes`, "POST", { titleId: a.body.added, yes: true });
    await call(`/cinemas/${id}/votes`, "POST", { titleId: b.body.added, yes: false });
    const voted = await call(`/cinemas/${id}/votes`, "POST", { titleId: a.body.added, yes: true }, "ben");
    assert.deepEqual(voted.body.matches, [a.body.added]);

    // Pin, note, nudge whoever's turn it is (not yourself).
    const pinned = await call(`/cinemas/${id}/pick`, "POST", { titleId: a.body.added }, "ben");
    assert.equal(pinned.body.tonight.pick.title, "Dune: Part Two");
    assert.deepEqual(pinned.body.tonight.pick.watch, ["Max"]);
    assert.ok(pinned.body.tonight.next.ms > Date.now() - 4 * 3600_000);
    assert.equal((await call(`/cinemas/${id}`, "PATCH", { pickNote: "Bring snacks" }, "ben")).body.tonight.pick.note, "Bring snacks");
    assert.equal((await call(`/cinemas/${id}`, "PATCH", { weekday: "sat" }, "ben")).status, 403);
    const picker = pinned.body.tonight.picker.handle as string;
    const nudger = picker === "ana" ? "ben" : "ana";
    assert.equal((await call(`/cinemas/${id}/nudge`, "POST", {}, picker)).status, 409);
    assert.equal((await call(`/cinemas/${id}/nudge`, "POST", {}, nudger)).body.nudged, picker);
    assert.ok(told.some((one) => one.to === `id-${picker}` && /Your turn to pick/.test(one.title)));
    // Nothing nixamp can play: watch together says where to watch instead.
    const watch = await call(`/cinemas/${id}/watch`, "POST", {});
    assert.equal(watch.status, 409);
    assert.deepEqual(watch.body.where, ["Max"]);

    // Watched: the vault, the night, both members' stars, the numbers.
    const logged = await call(`/cinemas/${id}/nights`, "POST", { stars: 5, guests: ["Sam"], date: "2026-11-27" });
    assert.equal(logged.status, 201);
    const view = logged.body.view;
    assert.equal(view.tonight.pick, null);
    assert.equal(view.tonight.counts.watched, 1);
    assert.equal(view.tonight.milestone.label, "First film");
    assert.equal(view.vault[0].title, "Dune: Part Two");
    assert.equal(view.nights[0].note, "Bring snacks");
    assert.deepEqual(view.nights[0].guests, ["Sam"]);
    assert.equal(view.nights[0].picker.handle, picker);
    assert.deepEqual(view.matches, []);
    const rated = await call(`/cinemas/${id}/nights/${logged.body.logged}/rating`, "POST", { stars: 4, note: "Loud" }, "ben");
    assert.equal(rated.body.vault[0].average, 4.5);
    assert.equal((await call(`/cinemas/${id}/nights/${logged.body.logged}/rating`, "POST", { stars: 9 }, "ben")).status, 422);
    const stats = await call(`/cinemas/${id}/numbers`);
    assert.equal(stats.body.films, 1);
    assert.equal(stats.body.hours, 2.8);
    assert.deepEqual(stats.body.members.map((m: any) => [m.handle, m.average]), [["ana", 5], ["ben", 4]]);
    assert.ok(rated.body.tonight.activity.some((one: any) => one.kind === "watched" && one.subject === "Dune: Part Two"));
    assert.equal(rated.body.tonight.suggestion.title, "Past Lives");

    // A played link makes Watch together a room: refused without saying the group may play it.
    assert.equal((await call(`/cinemas/${id}/titles/${b.body.added}`, "PATCH", { playUrl: "https://media.example.com/past-lives.mp4" })).status, 422);
    assert.equal((await call(`/cinemas/${id}/titles/${b.body.added}`, "PATCH", { playUrl: "https://media.example.com/past-lives.mp4", rights: true })).body.queue[0].playable, true);

    // Undo a night: the title goes back to the queue. Then the owner deletes the lot.
    assert.equal((await call(`/cinemas/${id}/nights/${logged.body.logged}`, "DELETE", undefined, "stranger")).status, 404);
    const undone = await call(`/cinemas/${id}/nights/${logged.body.logged}`, "DELETE");
    assert.equal(undone.body.queue.length, 2);
    assert.equal((await call(`/cinemas/${id}`, "DELETE", undefined, "ben")).status, 403);
    assert.equal((await call(`/cinemas/${id}`, "DELETE")).status, 200);
    assert.deepEqual((await call("/cinemas", "GET", undefined, "ben")).body.cinemas, []);
    const left = await db.query(`SELECT (SELECT count(*) FROM night_titles)::int + (SELECT count(*) FROM night_nights)::int + (SELECT count(*) FROM night_activity)::int AS n`);
    assert.equal(left.rows[0].n, 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});

test("a slow nichedb answers the person in time, and the search lands in the cache for the next ask", async () => {
  const { searchScreen } = await import("../src/movie-night.ts");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const fetcher = (async () => {
    await gate;
    return new Response(JSON.stringify({ items: [{ id: 9, title: "Slow Film", data: { year: 2020, imdbId: "tt0000009" } }] }), { status: 200 });
  }) as unknown as typeof fetch;
  await assert.rejects(searchScreen("slow film", { fetcher, timeoutMs: 20 }), /nichedb is slow/);
  release();
  await new Promise((resolve) => setTimeout(resolve, 10));
  const hits = await searchScreen("slow film", { fetcher: (async () => { throw new Error("not asked again"); }) as unknown as typeof fetch });
  assert.equal(hits[0]?.title, "Slow Film");
});
