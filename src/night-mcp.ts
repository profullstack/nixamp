/**
 * Movie Night (nixamp.com/night) as MCP tools: what `nixamp night` does, for an agent.
 * Every tool needs the account's token; a cinema is only its members'.
 */
import {
  addTitle, cinema, cinemas, createCinema, joinCinema, logNight, nightsText, numbersOf, numbersText, pin, queueText, resolveCinema, search, titleIn,
  tonightText, vaultText, vote, type NightOptions,
} from "./night-client.ts";

const STRING = { type: "string" } as const;
const CINEMA = { ...STRING, description: "A cinema's id or name; leave out for your first (or only) one." };
const TITLE = { ...STRING, description: "A title in the cinema's queue, by its id or (part of) its name." };

export const NIGHT_TOOLS = [
  {
    name: "night_cinemas",
    description: "The movie night groups (cinemas) this account is in: 2-8 nixamp accounts sharing one queue and a weekly night.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "night_tonight",
    description: "A cinema's next movie night: the pinned pick (year, runtime, rating, genres, where to watch), the countdown, whose turn it is to pick, counts, milestone, a suggestion from the queue, and the invite link.",
    inputSchema: { type: "object", properties: { cinema: CINEMA, tab: { type: "string", enum: ["tonight", "queue", "vault", "nights"], description: "Which list to show; tonight by default." } } },
  },
  {
    name: "night_create",
    description: "Start a cinema (you are its owner) with a weekly movie night. Returns its invite link for the others.",
    inputSchema: {
      type: "object",
      properties: {
        name: STRING,
        weekday: { ...STRING, description: "Day of the week: sun, mon, tue, wed, thu, fri, sat." },
        time: { ...STRING, description: "HH:MM, 24-hour, in the timezone." },
        timezone: { ...STRING, description: "IANA zone, e.g. America/Los_Angeles." },
      },
      required: ["name"],
    },
  },
  {
    name: "night_join",
    description: "Take a seat in a cinema with its invite link (nixamp.com/night/join/<code>) or code.",
    inputSchema: { type: "object", properties: { invite: STRING }, required: ["invite"] },
  },
  {
    name: "night_search",
    description: "Search films and shows (nichedb's screen collection): poster, year, runtime, IMDb rating, genres, where it streams.",
    inputSchema: { type: "object", properties: { query: STRING }, required: ["query"] },
  },
  {
    name: "night_add",
    description: "Add the best match for a title (or the nth search result) to a cinema's shared queue.",
    inputSchema: { type: "object", properties: { cinema: CINEMA, query: STRING, n: { type: "integer", description: "Which search result, from 0." } }, required: ["query"] },
  },
  {
    name: "night_pick",
    description: "Pin a queued title as the pick for the next movie night (or unpin with title \"none\").",
    inputSchema: { type: "object", properties: { cinema: CINEMA, title: TITLE }, required: ["title"] },
  },
  {
    name: "night_vote",
    description: "Say yes or no to a queued title in the yes/no round; a title everybody says yes to is a match.",
    inputSchema: { type: "object", properties: { cinema: CINEMA, title: TITLE, yes: { type: "boolean" } }, required: ["title", "yes"] },
  },
  {
    name: "night_watched",
    description: "Log a movie night: the title (the pinned pick by default) moves to the vault, with your stars, a note and any guests.",
    inputSchema: {
      type: "object",
      properties: {
        cinema: CINEMA, title: TITLE,
        stars: { type: "integer", minimum: 1, maximum: 5 },
        note: STRING,
        guests: { type: "array", items: STRING },
        date: { ...STRING, description: "YYYY-MM-DD; today in the group's timezone by default." },
      },
    },
  },
  {
    name: "night_numbers",
    description: "A cinema's numbers: films, hours, week streak, top genres, average stars per member, by month, and this year in review.",
    inputSchema: { type: "object", properties: { cinema: CINEMA } },
  },
] as const;

export function isNightTool(name: string): boolean {
  return NIGHT_TOOLS.some((tool) => tool.name === name);
}

type Result = { content: { type: "text"; text: string }[]; isError?: boolean };
const say = (text: string, isError = false): Result => ({ content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) });
const str = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined);

export async function callNightTool(name: string, args: Record<string, unknown>, options: NightOptions = {}): Promise<Result> {
  try {
    if (name === "night_cinemas") {
      const all = await cinemas(options);
      return say(all.length ? all.map((c) => `${c.name} (${c.members} seats${c.youOwn ? ", yours" : ""})  ${c.id}`).join("\n") : "In no cinema yet: night_create or night_join.");
    }
    if (name === "night_create") {
      const view = await createCinema({ name: args["name"], ...(str(args["weekday"]) ? { weekday: args["weekday"] } : {}), ...(str(args["time"]) ? { time: args["time"] } : {}), ...(str(args["timezone"]) ? { timezone: args["timezone"] } : {}) }, options);
      return say(tonightText(view));
    }
    if (name === "night_join") return say(tonightText(await joinCinema(String(args["invite"] ?? ""), options)));
    if (name === "night_search") {
      const hits = await search(String(args["query"] ?? ""), options);
      return say(hits.length ? hits.map((h, i) => `${i}. ${h.title}${h.year ? ` (${h.year})` : ""} ${[h.runtime ? `${h.runtime} min` : "", h.rating ? `★ ${h.rating}` : "", h.genres.join(", "), h.watch.length ? `on ${h.watch.join(", ")}` : ""].filter(Boolean).join(" · ")}`).join("\n") : "Nothing found.");
    }
    const id = await resolveCinema(str(args["cinema"]), options);
    if (name === "night_tonight") {
      const view = await cinema(id, options);
      const tab = str(args["tab"]) ?? "tonight";
      return say(tab === "queue" ? queueText(view) : tab === "vault" ? vaultText(view) : tab === "nights" ? nightsText(view) : tonightText(view));
    }
    if (name === "night_add") {
      const made = await addTitle(id, String(args["query"] ?? ""), options, typeof args["n"] === "number" ? args["n"] : 0);
      return say(`Added ${made.added.title}${made.added.year ? ` (${made.added.year})` : ""}.\n\n${queueText(made.view)}`);
    }
    if (name === "night_pick") {
      const asked = String(args["title"] ?? "");
      const view = asked === "none" ? await pin(id, null, options) : await pin(id, titleIn(await cinema(id, options), asked), options);
      return say(tonightText(view));
    }
    if (name === "night_vote") {
      if (typeof args["yes"] !== "boolean") return say("yes: true or false", true);
      const view = await vote(id, titleIn(await cinema(id, options), String(args["title"] ?? "")), args["yes"], options);
      return say(queueText(view));
    }
    if (name === "night_watched") {
      const current = await cinema(id, options);
      const view = await logNight(id, {
        ...(str(args["title"]) ? { titleId: titleIn(current, str(args["title"])!) } : {}),
        ...(typeof args["stars"] === "number" ? { stars: args["stars"] } : {}),
        ...(str(args["note"]) ? { note: args["note"] } : {}),
        ...(str(args["date"]) ? { date: args["date"] } : {}),
        ...(Array.isArray(args["guests"]) ? { guests: args["guests"] } : {}),
      }, options);
      return say(`Logged.\n\n${nightsText(view)}`);
    }
    if (name === "night_numbers") return say(numbersText(await numbersOf(id, options)));
    return say(`no tool ${name}`, true);
  } catch (error) {
    return say((error as Error).message, true);
  }
}
