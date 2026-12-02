/**
 * `nixamp night`: Movie Night (nixamp.com/night) from the terminal.
 */
import {
  addTitle, cinema, cinemas, createCinema, joinCinema, logNight, nightsText, nudge, numbersOf, numbersText, pin, queueText, rate, resolveCinema, search,
  titleIn, tonightText, vaultText, vote,
} from "./night-client.ts";

export const NIGHT_USAGE = `nixamp night: a shared movie night for 2-8 nixamp accounts (nixamp.com/night)

  nixamp night [tonight]                       the pick, the countdown, whose turn it is
  nixamp night list                            your cinemas
  nixamp night create NAME [--day fri] [--time 20:00] [--tz America/Los_Angeles]
  nixamp night join LINK|CODE                  take a seat with an invite link
  nixamp night search QUERY                    films and shows (nichedb)
  nixamp night add QUERY [--n N]               add the best match (or the Nth) to the queue
  nixamp night queue                           the queue, with the yes/no round
  nixamp night pick TITLE|none                 pin a queued title for movie night
  nixamp night vote TITLE yes|no               your yes or no in the round
  nixamp night watched [TITLE] [--stars 1-5] [--note TEXT] [--guests "Sam,Jo"] [--date YYYY-MM-DD]
  nixamp night rate NIGHT_ID STARS [NOTE]      your stars for a night
  nixamp night vault | nights | numbers        what you have watched, every night, the numbers
  nixamp night nudge                           tell whoever's turn it is to pick

  --cinema NAME|ID picks a cinema when you are in more than one. --json prints the API answer.
`;

function flag(argv: string[], name: string): string | undefined {
  const at = argv.indexOf(name);
  return at === -1 ? undefined : argv[at + 1];
}

/** Positional words, without --flags and their values. */
function words(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const word = argv[i]!;
    if (word === "--json") continue;
    if (word.startsWith("--")) { i += 1; continue; }
    out.push(word);
  }
  return out;
}

export async function night(argv: string[]): Promise<number> {
  const [sub = "tonight", ...rest] = words(argv);
  const json = argv.includes("--json");
  const print = (value: unknown, text: string): void => console.log(json ? JSON.stringify(value, null, 2) : text);
  try {
    if (sub === "help" || argv.includes("--help")) {
      console.log(NIGHT_USAGE);
      return 0;
    }
    if (sub === "list") {
      const all = await cinemas();
      print(all, all.length ? all.map((c) => `${c.id}  ${c.name}  (${c.members} seats${c.youOwn ? ", yours" : ""})`).join("\n") : "No cinemas yet: nixamp night create NAME");
      return 0;
    }
    if (sub === "create") {
      const name = rest.join(" ");
      if (!name) { console.error("nixamp night create needs a NAME"); return 2; }
      const zone = flag(argv, "--tz") ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC";
      const view = await createCinema({ name, weekday: flag(argv, "--day") ?? "fri", time: flag(argv, "--time") ?? "20:00", timezone: zone });
      print(view, `${tonightText(view)}\n\nShare the invite link to fill the seats.`);
      return 0;
    }
    if (sub === "join") {
      if (!rest[0]) { console.error("nixamp night join needs an invite link or code"); return 2; }
      const view = await joinCinema(rest[0]);
      print(view, tonightText(view));
      return 0;
    }
    if (sub === "search") {
      const hits = await search(rest.join(" "));
      print(hits, hits.length ? hits.map((h, i) => `${i}. ${h.title}${h.year ? ` (${h.year})` : ""}  ${[h.runtime ? `${h.runtime} min` : "", h.rating ? `★ ${h.rating}` : "", h.genres.join(", ")].filter(Boolean).join(" · ")}`).join("\n") : "Nothing found.");
      return 0;
    }
    const id = await resolveCinema(flag(argv, "--cinema"));
    if (sub === "tonight") {
      const view = await cinema(id);
      print(view, tonightText(view));
      return 0;
    }
    if (sub === "add") {
      if (!rest.length) { console.error("nixamp night add needs a title to search for"); return 2; }
      const made = await addTitle(id, rest.join(" "), {}, Number(flag(argv, "--n") ?? 0));
      print(made, `Added ${made.added.title}${made.added.year ? ` (${made.added.year})` : ""}.\n\n${queueText(made.view)}`);
      return 0;
    }
    if (sub === "queue") {
      const view = await cinema(id);
      print(view.queue, queueText(view));
      return 0;
    }
    if (sub === "pick") {
      if (!rest.length) { console.error("nixamp night pick needs a TITLE (or none)"); return 2; }
      const asked = rest.join(" ");
      const view = asked === "none" ? await pin(id, null) : await pin(id, titleIn(await cinema(id), asked));
      print(view, tonightText(view));
      return 0;
    }
    if (sub === "vote") {
      const answer = rest[rest.length - 1]?.toLowerCase();
      if (rest.length < 2 || (answer !== "yes" && answer !== "no")) { console.error("nixamp night vote TITLE yes|no"); return 2; }
      const view = await vote(id, titleIn(await cinema(id), rest.slice(0, -1).join(" ")), answer === "yes");
      print(view.queue, queueText(view));
      return 0;
    }
    if (sub === "watched") {
      const current = await cinema(id);
      const stars = flag(argv, "--stars");
      const view = await logNight(id, {
        ...(rest.length ? { titleId: titleIn(current, rest.join(" ")) } : {}),
        ...(stars ? { stars: Number(stars) } : {}),
        ...(flag(argv, "--note") ? { note: flag(argv, "--note") } : {}),
        ...(flag(argv, "--date") ? { date: flag(argv, "--date") } : {}),
        ...(flag(argv, "--guests") ? { guests: flag(argv, "--guests")!.split(",").map((g) => g.trim()).filter(Boolean) } : {}),
      });
      print(view, `Logged.\n\n${nightsText(view)}`);
      return 0;
    }
    if (sub === "rate") {
      const [nightId, stars, ...note] = rest;
      if (!nightId || !stars) { console.error("nixamp night rate NIGHT_ID STARS [NOTE]"); return 2; }
      const view = await rate(id, nightId, Number(stars), note.join(" "));
      print(view.vault, vaultText(view));
      return 0;
    }
    if (sub === "vault") {
      const view = await cinema(id);
      print(view.vault, vaultText(view));
      return 0;
    }
    if (sub === "nights") {
      const view = await cinema(id);
      print(view.nights, nightsText(view));
      return 0;
    }
    if (sub === "numbers" || sub === "stats") {
      const numbers = await numbersOf(id);
      print(numbers, numbersText(numbers));
      return 0;
    }
    if (sub === "nudge") {
      const done = await nudge(id);
      print(done, `Nudged ${done.nudged}.`);
      return 0;
    }
    console.error(`nixamp night: no command "${sub}".\n\n${NIGHT_USAGE}`);
    return 2;
  } catch (error) {
    console.error(`nixamp night: ${(error as Error).message}`);
    return 1;
  }
}
