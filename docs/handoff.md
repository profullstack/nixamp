# BitTorrented → Nixamp handoff

PRD section 10. BitTorrented keeps its collections and downloads; Nixamp keeps what it is handed.

## Who may hand over

`POST /api/v1/integrations/bittorrented/handoffs` on a Nixamp server (the person's own,
self-hosted) accepts the control key, the owner's nixamp.com session, or an OAuth access token
from an app the owner granted the **`stations`** scope. Since 0.34.0:

- `GET https://nixamp.com/api/v1/auth/me` reports `grant: {clientId, scope}` for an OAuth token,
  and a server refuses an OAuth token as its owner unless the grant includes `stations`.
- `publish` (below) needs nothing beyond `stations`. The consent screen says that scope lets an
  app "manage the library and stations on servers you run, send them music to play, and put those
  stations on the public air (only music you may broadcast)".
- `GET https://nixamp.com/api/v1/servers` needs `streams` or `stations` from an OAuth token and
  never returns a server's control key to one; an app may not add or change servers.

## Request (version 1)

```json
{
  "version": 1,
  "idempotencyKey": "bt:<user>:<sha256 of host + files>",
  "name": "Late Night",
  "publish": true,
  "rights": { "basis": "permission", "note": "from the band" },
  "source": { "torrentId": "...", "infohash": "...", "collectionId": "..." },
  "files": [
    {
      "fileId": "<bt_torrent_files.id>",
      "name": "01 Song.mp3",
      "size": 8123456,
      "mediaType": "audio/mpeg",
      "complete": true,
      "url": "https://bittorrented.com/api/v1/nixamp/files/<grant>",
      "expiresAt": 1792300000000,
      "metadata": { "title": "Song", "artist": "Band", "album": "LP", "track": 1 }
    }
  ]
}
```

- `url` is a grant for **one file, one audience, until `expiresAt`**; https only; every
  redirect hop must resolve to a public address.
- `publish` (optional, since 0.83.0): put the station on the air, with no further request from
  anybody. See below. Without it the station is a private, stopped draft, as before.
- `rights` (optional, with `publish`): the basis the owner gave for broadcasting it (`owned`,
  `permission`, `licensed` or `public-domain`, with a note). Left out, the station records
  `undeclared`: no basis is made up, and if its owner takes it private and wants it public again
  they are asked, as for any station.
- At most 500 files, 4 GiB each, audio by type or extension.
- `201 {handoff, created: true}`, or `200 {handoff, created: false}` for a key already used by
  the same owner: a retry never makes a second handoff or station. With `publish: true` a handoff
  that was left unpublished (or whose station was stopped, made private or deleted since) is put
  on the air; one that is on is left alone.

## Publish

With `"publish": true`:

- The station is public and listed at once, and starts with the **first** file that is `ready`.
  The rest join the rotation as they land, after the song that is on, without a restart.
- A restart of the server in the middle carries on the copying and brings the station back.
- It is on **https://nixamp.com/music** under "Broadcast by members", by artist, with a page of its
  own (`station.page`). Listeners are played through nixamp.com: neither the page nor its API names
  the server. A private or unlisted station is never there.
- If the server is at its limit of running stations, `station.state` is `error` with the reason and
  it is tried again every 30 seconds.
- Once it has been on, its owner's Stop on the server holds until somebody asks to publish again.

`station.page` is `""` while nixamp.com could not open it: the station is not public, or
nixamp.com's directory does not list this server (no public https address, `--no-publish`, or not
signed in; `nixamp login`).

## Response

`POST`, `retry` and `GET .../handoffs/:id` answer `{handoff}` with, beside the fields of version 1:

```json
"publish": true,
"bytes": { "done": 12345, "total": 67890 },
"files": [ { "fileId": "...", "name": "...", "state": "downloading", "done": 123, "size": 456 } ],
"station": { "id": "...", "name": "...", "state": "on-air", "public": true,
             "page": "https://nixamp.com/music/station/<server>/<station>" }
```

- `bytes.done` and a file's `done` move while a file is arriving. A file's `reason` is there when it
  is `failed`, `expired` or `unsupported`; `retryAt` when it waits for another try.
  (`error` and `bytes` on a file are version 1's own: the last error, and the size once copied.)
- `station.state` is what the player is doing: `waiting` (no file is ready yet), `starting`,
  `on-air` (sound is going out), `stopped`, `error` (with `reason`). A station with nobody listening
  sleeps and is still `on-air`, with `"sleeping": true`: the first listener wakes it.
- `error` is not final. All files `expired` is an `error` until `retry` brings new links.

## What Nixamp does

1. Makes a **private, stopped station draft** with every file's eventual path. Publishing and
   starting are separate, explicit steps, unless `publish` asked for both.
2. Copies each file (two at a time) into `$XDG_STATE_HOME/nixamp/imports/bittorrented/<handoff>/`,
   a managed library source, so a station never depends on peers. The copy must be exactly
   `size` bytes; its SHA-256 is recorded.
3. Probes each copy as it lands; only `ready` files play. BitTorrented's tags fill in where the file has none.

File states: `pending`, `downloading`, `ready`, `failed` (reason kept),
`expired` (the link ran out, or BitTorrented answered 401/403/410), `unsupported`.
A try that fails is made again after 2, 4, 8 ... 60 seconds: 3 tries for an answer that will not
change by itself (a 404, a wrong size), and for at least 10 minutes when BitTorrented is busy or
unreachable (503, 429, 502, 504, a dropped or silent connection).
Handoff status: `importing`, `ready`, `partial`, `failed`. Grant links are never shown back.

| | |
| --- | --- |
| `GET /api/v1/integrations/bittorrented/handoffs` | the owner's handoffs |
| `GET .../handoffs/:id` | status per file |
| `POST .../handoffs/:id/retry` | `{files: [{fileId, url, expiresAt}]}` new links; failed and expired files are tried again |
| `DELETE .../handoffs/:id` | **removes the copies this handoff made** (and nothing else). A station it put on the air goes off it and is deleted, or, if its owner added other music, is stopped, made private and keeps that; a draft just loses those files |

## Retention

Removing or losing the item in BitTorrented does not touch the copy on the Nixamp server.
Deleting the handoff on the Nixamp server is the one Nixamp action that deletes files, and only
its own copies. Removing the imports source from the library forgets the items but leaves the files.
