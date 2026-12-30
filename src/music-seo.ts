/**
 * nixamp.com/music for crawlers and link previews: the page shell with its
 * head and a plain summary written on the server, per page. The app reads
 * /api/v1/music and replaces the summary when its script runs, so a person
 * sees the app and a crawler, a chat app or a social card sees the title,
 * the artist, the album and its artwork without running anything.
 *
 *   /music                                  the label: genres, artists, stations
 *   /music/genre/<slug>                     a genre's artists
 *   /music/artist/<server>/<artist>         an artist: bio, members, albums
 *   /music/album/<server>/<artist>/<album>  an album: cover, songs
 *   /music/member/<server>/<artist>/<slug>  a band member: photo, job, OpenProfile (JSON at /api/v1/music/member/...json)
 *   /music/station/<server>/<station>       a station a member broadcasts from their own server
 *   /music/me                               the listener's own page: never indexed
 */
import { sizeText, type TorrentOffer } from "./music-torrents.ts";
import type { HubArtist, HubCatalogue, HubMemberStation } from "./music-hub.ts";

const slug = (text: string): string => text.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const escape = (text: string): string => text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const clip = (text: string, max: number): string => {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length <= max ? one : `${one.slice(0, max - 1).replace(/\s+\S*$/, "")}…`;
};
const clock = (seconds: number): string => `${Math.floor(seconds / 60)}:${String(Math.round(seconds % 60)).padStart(2, "0")}`;

const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** What someone does, said as a job: "lead vocals in Hollow Sovereign", "bass in Harbor Lights Society". */
export function memberJob(role: string, band: string): string {
  return `${role || "member"} in ${band}`;
}

/** A band member's OpenProfile, as JSON: the page's fields, with every address absolute. */
export interface MemberProfile {
  openprofile: string;
  type: "person";
  kind: string;
  name: string;
  role: string;
  job: string;
  band: { name: string; url: string };
  avatar: string;
  bio: string;
  look: string;
  voice: string;
  personality: string;
  influences: string;
  parent: string;
  url: string;
  source: string;
}

export function memberProfile(member: { slug: string; name: string; role: string; bio: string; look: string; voice: string; personality: string; influences: string },
  where: { site: string; server: string; artist: string; band: string; holder: string }): MemberProfile {
  const files = `${where.site}/api/v1/music/file/${where.server}/${where.artist}/members/${member.slug}`;
  return {
    openprofile: "1",
    type: "person",
    kind: "fictional musician, made with AI",
    name: member.name,
    role: member.role,
    job: memberJob(member.role, where.band),
    band: { name: where.band, url: `${where.site}/music/artist/${where.server}/${where.artist}` },
    avatar: `${files}.jpg`,
    bio: member.bio,
    look: member.look,
    voice: member.voice,
    personality: member.personality,
    influences: member.influences,
    parent: where.holder,
    url: `${where.site}/music/member/${where.server}/${where.artist}/${member.slug}`,
    source: `${files}.md`,
  };
}

interface Head {
  title: string;
  description: string;
  type: string;
  image?: { url: string; alt: string };
  noindex?: boolean;
  /** og:music:* and similar, as [property, content]. */
  extra?: Array<[string, string]>;
  ld?: Record<string, unknown>;
}

/** What the server writes for a /music address: its head, and a summary for the page body. */
export interface MusicPage { head: Head; body: string; status: number }

/** The head and summary of a /music address, from the catalogue. `site` is https://nixamp.com. */
export function musicPage(path: string, catalogue: HubCatalogue, site: string): MusicPage {
  const at = (rest: string): string => `${site}${rest}`;
  const file = (server: string, rest: string): string => at(`/api/v1/music/file/${server}/${rest}`);
  const artists = catalogue.genres.flatMap((genre) => genre.artists);
  const holder = catalogue.holders[0] ?? "Profullstack, Inc.";
  const parts = path.replace(/\/+$/, "").split("/").slice(2);
  const pictureOf = (artist: HubArtist): Head["image"] => {
    const album = [...artist.albums].reverse().find((one) => one.cover);
    if (album) return { url: file(artist.server, `${artist.key}/${album.key}/cover.jpg`), alt: `${album.title} by ${artist.name}, the cover` };
    const member = artist.members?.[0];
    return member ? { url: file(artist.server, `${artist.key}/members/${member.slug}.jpg`), alt: `${member.name} of ${artist.name}` } : undefined;
  };
  const artistLink = (artist: HubArtist): string => `/music/artist/${artist.server}/${artist.key}`;
  const missing = (what: string): MusicPage => ({
    status: 404,
    head: { title: `No such ${what} · nixamp music`, description: `Nothing by that name is on nixamp music.`, type: "website", noindex: true },
    body: `<h1>No such ${escape(what)}</h1><p><a href="/music">Every artist on nixamp music</a></p>`,
  });

  if (parts[0] === "me") {
    return {
      status: 200,
      head: { title: "My music · nixamp", description: "The songs and albums you bought on nixamp, and the artists you follow.", type: "website", noindex: true },
      body: "<h1>My music</h1><p>Sign in to see what you bought and who you follow.</p>",
    };
  }

  if (parts[0] === "member" && parts[1] && parts[2] && parts[3]) {
    const artist = artists.find((one) => one.server === parts[1] && one.key === parts[2]);
    const member = artist?.members?.find((one) => one.slug === parts[3]);
    if (!artist || !member) return missing("person");
    const job = memberJob(member.role, artist.name);
    const portrait = file(artist.server, `${artist.key}/members/${member.slug}.jpg`);
    const json = `/api/v1/music/member/${artist.server}/${artist.key}/${member.slug}.json`;
    return {
      status: 200,
      head: {
        title: `${member.name} · ${job} · nixamp music`,
        description: clip(member.bio || `${member.name}, ${job}.`, 200),
        type: "profile",
        image: { url: portrait, alt: `${member.name} of ${artist.name}` },
        extra: [["profile:username", member.slug]],
        ld: {
          "@context": "https://schema.org", "@type": "Person", name: member.name, url: at(`/music/member/${artist.server}/${artist.key}/${member.slug}`),
          ...(member.role ? { jobTitle: member.role } : {}),
          ...(member.bio ? { description: member.bio } : {}),
          image: portrait,
          memberOf: { "@type": "MusicGroup", name: artist.name, url: at(artistLink(artist)) },
        },
      },
      body: `<p><a href="/music">Music</a> / <a href="${artistLink(artist)}">${escape(artist.name)}</a></p><h1>${escape(member.name)}</h1>`
        + `<p>${escape(capital(member.role || "member"))} in <a href="${artistLink(artist)}">${escape(artist.name)}</a></p>`
        + (member.bio ? `<p>${escape(member.bio)}</p>` : "")
        + `<p><a href="${json}">OpenProfile as JSON</a></p>`,
    };
  }

  if (parts[0] === "genre" && parts[1]) {
    const genre = catalogue.genres.find((one) => slug(one.genre) === parts[1]);
    if (!genre) return missing("genre");
    const names = genre.artists.map((one) => one.name);
    const lead = genre.artists[0];
    return {
      status: 200,
      head: {
        title: `${genre.genre} · nixamp music`,
        description: clip(`${genre.genre} by AI artists on nixamp: ${names.join(", ")}. Listen free on the live station; follow the artists; buy the songs.`, 200),
        type: "website",
        ...(lead && pictureOf(lead) ? { image: pictureOf(lead)! } : {}),
      },
      body: `<h1>${escape(genre.genre)}</h1><ul>${genre.artists.map((one) => `<li><a href="${artistLink(one)}">${escape(one.name)}</a>${one.bio ? `: ${escape(clip(one.bio, 160))}` : ""}</li>`).join("")}</ul>`,
    };
  }

  if (parts[0] === "artist" && parts[1] && parts[2]) {
    const artist = artists.find((one) => one.server === parts[1] && one.key === parts[2]);
    if (!artist) return missing("artist");
    const image = pictureOf(artist);
    const albums = artist.albums.filter((one) => one.songs.length > 0);
    const members = artist.members ?? [];
    return {
      status: 200,
      head: {
        title: `${artist.name} · ${artist.genre} · nixamp music`,
        description: clip(artist.bio || `${artist.name}, ${artist.genre} on nixamp: ${albums.length} album${albums.length === 1 ? "" : "s"}.`, 200),
        type: "profile",
        ...(image ? { image } : {}),
        ld: {
          "@context": "https://schema.org", "@type": "MusicGroup", name: artist.name, genre: artist.genre, url: at(artistLink(artist)),
          ...(artist.bio ? { description: artist.bio } : {}),
          ...(image ? { image: image.url } : {}),
          ...(members.length ? { member: members.map((one) => ({ "@type": "Person", name: one.name, ...(one.role ? { roleName: one.role } : {}) })) } : {}),
          album: albums.map((one) => ({ "@type": "MusicAlbum", name: one.title, url: at(`/music/album/${artist.server}/${artist.key}/${one.key}`), ...(one.year ? { datePublished: String(one.year) } : {}) })),
          recordLabel: { "@type": "Organization", name: holder },
        },
      },
      body: `<p><a href="/music">Music</a> / <a href="/music/genre/${slug(artist.genre)}">${escape(artist.genre)}</a></p><h1>${escape(artist.name)}</h1>`
        + (artist.bio ? `<p>${escape(artist.bio)}</p>` : "")
        + (members.length ? `<h2>Members</h2><ul>${members.map((one) => `<li>${escape(one.name)}${one.role ? `, ${escape(one.role)}` : ""}</li>`).join("")}</ul>` : "")
        + (albums.length ? `<h2>Albums</h2><ul>${albums.map((one) => `<li><a href="/music/album/${artist.server}/${artist.key}/${one.key}">${escape(one.title)}</a>${one.year ? ` (${one.year})` : ""}</li>`).join("")}</ul>` : ""),
    };
  }

  if (parts[0] === "album" && parts[1] && parts[2] && parts[3]) {
    const artist = artists.find((one) => one.server === parts[1] && one.key === parts[2]);
    const album = artist?.albums.find((one) => one.key === parts[3]);
    if (!artist || !album) return missing("album");
    const image = album.cover ? { url: file(artist.server, `${artist.key}/${album.key}/cover.jpg`), alt: `${album.title} by ${artist.name}, the cover` } : pictureOf(artist);
    const url = at(`/music/album/${artist.server}/${artist.key}/${album.key}`);
    return {
      status: 200,
      head: {
        title: `${album.title} by ${artist.name} · nixamp music`,
        description: clip(album.concept || `${album.title}, ${album.songs.length} songs by ${artist.name} (${artist.genre})${album.year ? `, ${album.year}` : ""}. Listen free on nixamp.`, 200),
        type: "music.album",
        ...(image ? { image } : {}),
        extra: [
          ["music:musician", at(artistLink(artist))],
          ...(album.year ? [["music:release_date", String(album.year)] as [string, string]] : []),
          ...album.songs.slice(0, 30).map((song) => ["music:song", `${url}#${song.n}`] as [string, string]),
        ],
        ld: {
          "@context": "https://schema.org", "@type": "MusicAlbum", name: album.title, url,
          byArtist: { "@type": "MusicGroup", name: artist.name, url: at(artistLink(artist)) },
          genre: artist.genre, numTracks: album.songs.length,
          ...(album.year ? { datePublished: String(album.year) } : {}),
          ...(image ? { image: image.url } : {}),
          ...(album.concept ? { description: album.concept } : {}),
          recordLabel: { "@type": "Organization", name: holder },
          track: album.songs.map((song) => ({ "@type": "MusicRecording", name: song.title, position: song.n, ...(song.seconds ? { duration: `PT${Math.floor(song.seconds / 60)}M${Math.round(song.seconds % 60)}S` } : {}) })),
        },
      },
      body: `<p><a href="/music">Music</a> / <a href="${artistLink(artist)}">${escape(artist.name)}</a></p><h1>${escape(album.title)}</h1>`
        + `<p>by <a href="${artistLink(artist)}">${escape(artist.name)}</a>${album.year ? ` · ${album.year}` : ""} · ${album.songs.length} songs</p>`
        + (album.concept ? `<p>${escape(album.concept)}</p>` : "")
        + `<ol>${album.songs.map((song) => `<li>${escape(song.title)}${song.seconds ? ` <span>${clock(song.seconds)}</span>` : ""}</li>`).join("")}</ol>`,
    };
  }

  if (parts.length > 0) return missing("page");
  const lead = artists.find((one) => pictureOf(one));
  return {
    status: 200,
    head: {
      title: "AI music, live and on demand · nixamp",
      description: clip(`Original bands and artists, written and sung by AI and released by ${holder}: ${catalogue.genres.map((one) => one.genre).join(", ")}. Listen free; follow the artists; buy the songs.`, 200),
      type: "website",
      ...(lead ? { image: pictureOf(lead)! } : {}),
    },
    body: `<h1>AI music, live and on demand</h1>${catalogue.genres.map((genre) => `<h2><a href="/music/genre/${slug(genre.genre)}">${escape(genre.genre)}</a></h2><ul>${genre.artists.map((one) => `<li><a href="${artistLink(one)}">${escape(one.name)}</a></li>`).join("")}</ul>`).join("")}`
      + (catalogue.members?.length ? `<h2>Broadcast by members</h2><ul>${catalogue.members.map((one) => `<li><a href="${escape(one.page)}">${escape(one.name)}</a>${one.artist ? `: ${escape(one.artist)}` : ""}</li>`).join("")}</ul>` : ""),
  };
}

/** One station's page: its name, who the music is by, what is on. Null is "no such station". */
export function stationPage(station: HubMemberStation | null, site: string): MusicPage {
  if (!station) {
    return {
      status: 404,
      head: { title: "No such station · nixamp music", description: "That station is not on nixamp music.", type: "website", noindex: true },
      body: `<h1>No such station</h1><p><a href="/music">Everything on nixamp music</a></p>`,
    };
  }
  const by = station.artist ? ` · ${station.artist}` : "";
  const description = clip(station.description || `${station.name}${station.artist ? `, music by ${station.artist}` : ""}: a live station on nixamp. Free to listen.`, 200);
  return {
    status: 200,
    head: {
      title: `${station.name}${by} · nixamp music`, description, type: "music.radio_station",
      ld: { "@context": "https://schema.org", "@type": "RadioStation", name: station.name, url: `${site}${station.page}`, description },
    },
    body: `<p><a href="/music">Music</a></p><h1>${escape(station.name)}</h1><p>${escape(description)}</p>`
      + (station.nowPlaying ? `<p>On now: ${escape([station.nowPlaying.title, station.nowPlaying.artist].filter(Boolean).join(" · "))}</p>` : ""),
  };
}

/**
 * The page's music as torrents, and the offer to be paid for seeding it. The
 * amounts live on the seeding page only: they are small, shared by everybody
 * who seeds, and change. web/src/music.ts draws the same section in the app.
 */
export function torrentSection(offer: TorrentOffer | null): string {
  if (!offer) return "";
  const rows = offer.torrents.map((one) => `<li><strong>${escape(one.name)}</strong> ${one.songs} songs, ${sizeText(one.sizeBytes)}<br>`
    + `<a href="${escape(one.magnet)}">Magnet link</a><br>Infohash: <code>${one.infohash}</code></li>`).join("");
  return (offer.seedUrl ? `<h2>Earn cash seeding ${escape(offer.subject)}</h2>`
    + `<p>Keep this music in your torrent client and get paid in USDC for the time you seed it. It is pocket money: one small monthly pool, shared by everyone who seeds.</p>`
    + `<p><a href="${escape(offer.seedUrl)}">See what it pays and start seeding</a></p>` : "")
    + (rows ? `<h2>${offer.radio ? "The music on this station, as torrents" : "Torrents"}</h2><ul>${rows}</ul>` : "");
}

/** The shell with a page's head and summary written in. */
export function renderMusicPage(shell: string, page: MusicPage, url: string): string {
  const { head } = page;
  const meta: string[] = [
    `<title>${escape(head.title)}</title>`,
    `<meta name="description" content="${escape(head.description)}" />`,
    `<link rel="canonical" href="${escape(url)}" />`,
    ...(head.noindex ? [`<meta name="robots" content="noindex" />`] : []),
    `<meta property="og:site_name" content="nixamp" />`,
    `<meta property="og:title" content="${escape(head.title.replace(/ · nixamp( music)?$/, ""))}" />`,
    `<meta property="og:description" content="${escape(head.description)}" />`,
    `<meta property="og:type" content="${escape(head.type)}" />`,
    `<meta property="og:url" content="${escape(url)}" />`,
    ...(head.image ? [
      `<meta property="og:image" content="${escape(head.image.url)}" />`,
      `<meta property="og:image:alt" content="${escape(head.image.alt)}" />`,
      `<meta name="twitter:card" content="summary_large_image" />`,
      `<meta name="twitter:image" content="${escape(head.image.url)}" />`,
    ] : [`<meta name="twitter:card" content="summary" />`]),
    `<meta name="twitter:title" content="${escape(head.title)}" />`,
    `<meta name="twitter:description" content="${escape(head.description)}" />`,
    ...(head.extra ?? []).map(([property, content]) => `<meta property="${escape(property)}" content="${escape(content)}" />`),
    ...(head.ld ? [`<script type="application/ld+json">${JSON.stringify(head.ld).replace(/</g, "\\u003c")}</script>`] : []),
  ];
  return shell
    .replace(/<title>[^<]*<\/title>/, "")
    .replace(/<meta name="description"[^>]*>/, "")
    .replace("</head>", `    ${meta.join("\n    ")}\n  </head>`)
    .replace(/(<main id="view"[^>]*>)(<\/main>)/, (_all, open: string, close: string) => `${open}${page.body}${close}`);
}
