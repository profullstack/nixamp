/**
 * nixamp.com/night: the Movie Night app, one page drawn from
 * /api/v1/night/cinemas/<id>. Server-rendered shell, a small script, nixamp's
 * own dark-green look; no framework and nothing loaded from elsewhere except
 * posters (https images from nichedb's sources).
 *
 * Interface rules (docs/ux.md): native controls, real tabs with arrow keys,
 * a polite status line for what an action did, and nothing moves focus or
 * scrolls except the user. A redraw after an action puts focus back on the
 * control that had it (preventScroll). The countdown changes text only, in
 * an element that is not a live region.
 */
import { createHash } from "node:crypto";

const escape = (text: string): string => text.replace(/[&<>"']/g, (one) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[one]!);
const hash = (text: string): string => `'sha256-${createHash("sha256").update(text).digest("base64")}'`;

const STYLE = `
:root{--bg:#080c09;--fg:#e8efe9;--muted:#9aa79d;--card:#0e1410;--line:#1f2a22;--accent:#3ddc84;--warn:#ffb86b}
*{box-sizing:border-box}html,body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
a{color:var(--accent)}main{max-width:980px;margin:0 auto;padding:20px 16px 48px}
.top{display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between;margin-bottom:12px}
.brand{font-weight:800;letter-spacing:.08em;color:var(--fg);text-decoration:none}.brand span{color:var(--accent)}
h1{font-size:1.6rem;margin:4px 0}h2{font-size:1.15rem;margin:0 0 8px}h3{font-size:1rem;margin:0 0 4px}
.muted,small{color:var(--muted)}.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px;margin-bottom:14px}
.grid{display:grid;gap:14px;grid-template-columns:repeat(auto-fit,minmax(260px,1fr))}
[role=tablist]{display:flex;flex-wrap:wrap;gap:6px;margin:12px 0 16px;border-bottom:1px solid var(--line);padding-bottom:8px}
[role=tab]{background:transparent;border:1px solid var(--line);color:var(--fg);border-radius:999px;padding:8px 14px;font:inherit;cursor:pointer}
[role=tab][aria-selected=true]{background:var(--accent);color:#06120a;border-color:var(--accent);font-weight:700}
button,.btn{background:var(--accent);color:#06120a;border:0;border-radius:999px;padding:8px 14px;font:inherit;font-weight:700;cursor:pointer;text-decoration:none;display:inline-block}
button.ghost,.btn.ghost{background:transparent;color:var(--fg);border:1px solid var(--line);font-weight:500}
button.small{padding:4px 10px;font-size:.9rem}button:disabled{opacity:.5;cursor:wait}
.row{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
input,select,textarea{background:var(--bg);color:var(--fg);border:1px solid var(--line);border-radius:10px;padding:8px 10px;font:inherit;max-width:100%}
label{display:inline-flex;flex-direction:column;gap:2px;color:var(--muted);font-size:.9rem}
:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
.pick{display:grid;grid-template-columns:minmax(120px,200px) 1fr;gap:16px}
@media (max-width:560px){.pick{grid-template-columns:1fr}}
.poster{width:100%;aspect-ratio:2/3;object-fit:cover;border-radius:10px;background:var(--line);display:block}
.thumb{width:56px;aspect-ratio:2/3;object-fit:cover;border-radius:6px;background:var(--line);flex:none}
.chips{display:flex;flex-wrap:wrap;gap:6px;margin:6px 0}.chip{border:1px solid var(--line);border-radius:999px;padding:1px 10px;font-size:.85rem;color:var(--muted)}
.chip.on{border-color:var(--accent);color:var(--accent)}
.count{font-size:2rem;font-weight:800;color:var(--accent);line-height:1}
.clock{font-variant-numeric:tabular-nums;font-size:1.4rem;font-weight:800}
ul.list{list-style:none;padding:0;margin:0}ul.list>li{display:flex;gap:12px;align-items:flex-start;padding:10px 0;border-top:1px solid var(--line)}
ul.list>li:first-child{border-top:0}.grow{flex:1;min-width:0}
.stars{color:var(--warn);letter-spacing:.05em}
table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:6px 8px;border-top:1px solid var(--line)}th{color:var(--muted);font-weight:500}
meter{width:100%;height:12px}
details>summary{cursor:pointer;color:var(--muted)}
.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
#status{min-height:1.4em;color:var(--muted)}
.ad-unit{margin:0 0 12px}
`;

const SCRIPT = `
(() => {
  const API = "/api/v1/night";
  const root = document.getElementById("night");
  const status = document.getElementById("status");
  const signedIn = document.body.dataset.signedIn === "1";
  const joinCode = document.body.dataset.join || "";
  const DAYS = ["Sunday","Monday","Tuesday","Wednesday","Thursday","Friday","Saturday"];
  const TABS = [["tonight","Tonight"],["queue","Queue"],["vault","Vault"],["nights","Nights"],["numbers","Numbers"]];
  const KIND = { created: "started the cinema", added: "added %s to the queue", removed: "took %s off the queue", pinned: "pinned %s for movie night",
    watched: "logged %s as watched", rated: "rated %s", joined: "took a seat", left: "left", noted: "jotted a note: %s", nudged: "nudged %s to pick",
    invited: "invited %s", started: "opened the room for %s" };
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const stars = (n) => n ? "★".repeat(n) + "☆".repeat(5 - n) : "";
  const runtime = (m) => m ? (m >= 60 ? Math.floor(m / 60) + " h " + (m % 60) + " m" : m + " m") : "";
  const ago = (iso) => { const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000); return s < 3600 ? Math.round(s / 60) + "m ago" : s < 86400 ? Math.round(s / 3600) + "h ago" : s < 86400 * 14 ? Math.round(s / 86400) + "d ago" : Math.round(s / 604800) + "w ago"; };
  const name = (p) => p ? (p.you ? "You" : esc(p.handle)) : "nobody";
  const say = (text) => { status.textContent = text; };
  let state = { cinemas: [], current: null, view: null, tab: "tonight", results: [], asked: "", logging: false };

  async function api(path, method = "GET", body) {
    const r = await fetch(API + path, { method, credentials: "same-origin", headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || ("nixamp.com answered " + r.status));
    return data;
  }

  function poster(t, cls) { return t && t.poster ? '<img class="' + cls + '" src="' + esc(t.poster) + '" alt="Poster for ' + esc(t.title) + '" loading="lazy" referrerpolicy="no-referrer">' : '<span class="' + cls + '" aria-hidden="true"></span>'; }
  function facts(t) {
    const bits = [t.year, runtime(t.runtime), t.rating ? "★ " + t.rating + "/10" : ""].filter(Boolean).map(esc).join(" · ");
    const genres = (t.genres || []).map((g) => '<span class="chip">' + esc(g) + "</span>").join("");
    return '<div class="muted">' + bits + "</div>" + (genres ? '<div class="chips">' + genres + "</div>" : "");
  }
  function where(t) { return t.watch && t.watch.length ? '<div class="chips" aria-label="Where to watch">' + t.watch.map((w) => '<span class="chip on">' + esc(w) + "</span>").join("") + "</div>" : '<p class="muted">Where to watch is not known yet.' + (t.page ? ' <a href="' + esc(t.page) + '" rel="noopener" target="_blank">Details</a>' : "") + "</p>"; }

  function draw() {
    const had = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.key : "";
    root.innerHTML = state.view ? screen() : start();
    if (had) { const again = root.querySelector('[data-key="' + CSS.escape(had) + '"]'); if (again) again.focus({ preventScroll: true }); }
    tick();
  }

  function start() {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    const days = DAYS.map((d, i) => '<option value="' + i + '"' + (i === 5 ? " selected" : "") + ">" + d + "</option>").join("");
    const join = joinCode ? '<section class="card"><h2>You are invited</h2><p>' + esc(document.body.dataset.inviteName || "A cinema") + ' has a seat for you.</p><button data-act="join" data-code="' + esc(joinCode) + '" data-key="join">Take a seat</button></section>' : "";
    const list = state.cinemas.length ? '<section class="card"><h2>Your cinemas</h2><ul class="list">' + state.cinemas.map((c) => '<li><div class="grow"><strong>' + esc(c.name) + '</strong><div class="muted">' + c.members + " seats · " + DAYS[c.weekday] + " " + esc(c.time) + '</div></div><button class="ghost small" data-act="open" data-id="' + c.id + '" data-key="open-' + c.id + '">Open</button></li>').join("") + "</ul></section>" : "";
    return join + list + '<section class="card"><h2>Start a cinema</h2><p class="muted">A private movie night for 2 to 8 nixamp accounts: one shared queue, a weekly night with a countdown, a picker that rotates each week, every night logged with everybody\\'s stars, and the numbers behind it.</p>' +
      '<form data-form="create" class="row"><label>Name<input name="name" required maxlength="80" placeholder="Friday Films" data-key="c-name"></label>' +
      '<label>Movie night<select name="weekday" data-key="c-day">' + days + '</select></label><label>At<input name="time" type="time" value="20:00" required data-key="c-time"></label>' +
      '<label>Timezone<input name="timezone" value="' + esc(zone) + '" required data-key="c-tz"></label><button data-key="c-go">Start it</button></form></section>' +
      '<section class="card"><h2>Join with an invite link</h2><form data-form="joinlink" class="row"><label class="grow">Invite link<input name="code" required placeholder="https://nixamp.com/night/join/..." data-key="j-code"></label><button data-key="j-go">Join</button></form></section>';
  }

  function screen() {
    const v = state.view;
    const choose = state.cinemas.length > 1 ? '<label>Cinema<select data-act="switch" data-key="switch">' + state.cinemas.map((c) => '<option value="' + c.id + '"' + (c.id === v.cinema.id ? " selected" : "") + ">" + esc(c.name) + "</option>").join("") + "</select></label>" : "";
    const tabs = '<div role="tablist" aria-label="Movie night">' + TABS.map(([id, label]) => '<button role="tab" id="tab-' + id + '" aria-controls="panel-' + id + '" aria-selected="' + (state.tab === id) + '" tabindex="' + (state.tab === id ? 0 : -1) + '" data-act="tab" data-tab="' + id + '" data-key="tab-' + id + '">' + label + "</button>").join("") + "</div>";
    const panel = { tonight, queue, vault, nights, numbers }[state.tab]();
    return '<div class="top"><div><h1>' + esc(v.cinema.name) + '</h1><div class="muted">' + v.members.map((m) => name(m) + (m.owner ? " (owner)" : "")).join(", ") + " · " + v.cinema.seats.taken + "/" + v.cinema.seats.max + ' seats</div></div><div class="row">' + choose + '<button class="ghost small" data-act="new" data-key="new">New cinema</button></div></div>' +
      tabs + '<section role="tabpanel" id="panel-' + state.tab + '" aria-labelledby="tab-' + state.tab + '">' + panel + "</section>";
  }

  function tonight() {
    const v = state.view, t = v.tonight, p = t.pick;
    const when = DAYS[v.cinema.weekday] + " at " + esc(v.cinema.time) + " (" + esc(v.cinema.timezone) + ")";
    const clock = t.next.inProgress ? '<span class="clock">On now</span>' : '<span class="clock" data-countdown="' + t.next.ms + '">' + esc(t.next.countdown) + "</span>";
    const logForm = state.logging ? '<form data-form="log" class="card"><h3>Mark ' + esc(p ? p.title : "") + ' watched</h3><div class="row"><label>Date<input type="date" name="date" value="' + esc(t.next.inProgress ? t.next.date : new Date().toISOString().slice(0, 10)) + '" data-key="l-date"></label>' +
      '<label>Your stars<select name="stars" data-key="l-stars"><option value="">Rate later</option>' + [5,4,3,2,1].map((n) => '<option value="' + n + '">' + stars(n) + "</option>").join("") + '</select></label>' +
      '<label>Guests (comma separated)<input name="guests" placeholder="Sam, Jo" data-key="l-guests"></label></div><label>Note<textarea name="note" rows="2" maxlength="1000" data-key="l-note">' + esc(p ? p.note : "") + '</textarea></label><div class="row"><button data-key="l-go">Log the night</button><button type="button" class="ghost" data-act="cancel-log" data-key="l-cancel">Cancel</button></div></form>' : "";
    const pick = p ? '<article class="card pick">' + poster(p, "poster") + '<div><div class="muted">Pinned for movie night</div><h2>' + esc(p.title) + "</h2>" + facts(p) + where(p) +
        '<p>' + when + " · " + clock + "</p>" + (p.summary ? '<p class="muted">' + esc(p.summary) + "</p>" : "") + (p.note ? "<p><strong>Note:</strong> " + esc(p.note) + "</p>" : "") +
        '<div class="row"><button data-act="logging" data-key="t-watched">Mark watched</button><button class="ghost" data-act="tab" data-tab="queue" data-key="t-change">Change pick</button>' +
        '<button class="ghost" data-act="watch" data-key="t-watch">' + (p.playable ? "Watch together" : "Where to watch") + "</button></div>" +
        '<details><summary data-key="t-note">Jot a note</summary><form data-form="note" class="row"><textarea name="note" rows="2" maxlength="500" aria-label="Note on tonight\\'s pick" data-key="t-note-text">' + esc(p.note) + '</textarea><button data-key="t-note-go">Save note</button></form></details></div></article>' + logForm
      : '<section class="card"><h2>Nothing pinned yet</h2><p>' + when + " · " + clock + '</p><p class="muted">Pin something from the queue for the next movie night.</p><button data-act="tab" data-tab="queue" data-key="t-queue">Open the queue</button></section>';
    const picker = t.picker ? '<div class="card"><h3>' + (t.picker.you ? "Your turn to pick" : esc(t.picker.handle) + "'s turn to pick") + '</h3><p class="muted">' + DAYS[v.cinema.weekday] + " is movie night; the pick rotates each week.</p>" + (t.picker.you ? "" : '<button class="ghost" data-act="nudge" data-key="nudge">Nudge ' + esc(t.picker.handle) + "</button>") + "</div>" : "";
    const counts = '<div class="card"><h3>Your cinema now</h3><div class="row"><div><div class="count">' + t.counts.queued + '</div><small>queued</small></div><div><div class="count">' + t.counts.watched + '</div><small>watched</small></div><div><div class="count">' + t.counts.nights + "</div><small>nights</small></div></div>" +
      (t.milestone.label ? '<p>' + esc(t.milestone.label) + (t.milestone.fresh ? " — a round number worth a toast" : "") + "</p>" : "") + (t.milestone.next ? '<p class="muted">Next milestone: film ' + t.milestone.next + "</p>" : "") + "</div>";
    const s = t.suggestion;
    const suggestion = s ? '<div class="card"><h3>From the queue</h3><div class="row">' + poster(s, "thumb") + '<div class="grow"><strong>' + esc(s.title) + "</strong>" + (s.year ? " (" + s.year + ")" : "") + '<div class="muted">' + esc(s.reason) + '</div></div></div><button class="small" data-act="pin" data-id="' + s.id + '" data-key="s-pin">Watch it next</button></div>' : "";
    const m = t.memory;
    const memory = m && m.night.title ? '<div class="card"><h3>On this night, ' + (m.yearsAgo === 1 ? "a year" : m.yearsAgo + " years") + ' ago</h3><div class="row">' + poster(m.night.title, "thumb") + '<div class="grow"><strong>' + esc(m.night.title.title) + '</strong><div class="muted">' + esc(m.night.date) + (m.night.average ? " · " + m.night.average + "★" : "") + "</div>" + (m.night.note ? "<div>" + esc(m.night.note) + "</div>" : "") + "</div></div></div>" : "";
    const feed = t.activity.length ? '<div class="card"><h3>What everyone has been up to</h3><ul class="list">' + t.activity.slice(0, 12).map((a) => "<li><div class=grow>" + name(a) + " " + esc(KIND[a.kind] || a.kind).replace("%s", "<strong>" + esc(a.subject) + "</strong>") + '</div><small>' + ago(a.at) + "</small></li>").join("") + "</ul></div>" : "";
    const members = '<div class="card"><h3>Seats</h3><p class="muted">Invite link (anyone with it can take a seat, up to ' + v.cinema.seats.max + '):</p><div class="row"><input readonly value="' + esc(v.cinema.invite) + '" aria-label="Invite link" class="grow" data-key="inv-link"><button class="ghost small" data-act="copy" data-key="inv-copy">Copy</button>' + (v.cinema.youOwn ? '<button class="ghost small" data-act="reset" data-key="inv-reset">New link</button>' : "") + "</div>" +
      '<form data-form="invite" class="row"><label class="grow">Invite by nixamp handle<input name="handle" required placeholder="handle" data-key="inv-handle"></label><button class="small" data-key="inv-go">Send invite</button></form>' +
      (v.cinema.youOwn ? '<details><summary data-key="set">Movie night settings</summary><form data-form="settings" class="row"><label>Name<input name="name" value="' + esc(v.cinema.name) + '" data-key="set-name"></label><label>Day<select name="weekday" data-key="set-day">' + DAYS.map((d, i) => '<option value="' + i + '"' + (i === v.cinema.weekday ? " selected" : "") + ">" + d + "</option>").join("") + '</select></label><label>At<input type="time" name="time" value="' + esc(v.cinema.time) + '" data-key="set-time"></label><label>Timezone<input name="timezone" value="' + esc(v.cinema.timezone) + '" data-key="set-tz"></label><button data-key="set-go">Save</button></form><button class="ghost small" data-act="delete" data-key="del">Delete this cinema</button></details>'
        : '<button class="ghost small" data-act="leave" data-key="leave">Leave this cinema</button>') + "</div>";
    return pick + '<div class="grid">' + counts + picker + suggestion + memory + "</div>" + feed + members;
  }

  function queue() {
    const v = state.view;
    const results = state.results.length ? '<ul class="list" aria-label="Search results">' + state.results.map((r, i) => "<li>" + poster(r, "thumb") + '<div class="grow"><strong>' + esc(r.title) + "</strong>" + facts(r) + '</div><button class="small" data-act="add" data-i="' + i + '" data-key="add-' + i + '">Add</button></li>').join("") + "</ul>" : "";
    const byName = state.asked ? '<p class="muted">Not the one? <button class="ghost small" data-act="add-name" data-key="add-name">Add "' + esc(state.asked) + '" by name</button></p>' : "";
    const matched = v.queue.filter((t) => v.matches.includes(t.id));
    const matches = '<div class="card"><h3>Yes/no round</h3><p class="muted">Each of you says yes or no to what is queued; a match is a title everybody said yes to.</p>' + (matched.length ? "<p>Matches: " + matched.map((t) => "<strong>" + esc(t.title) + "</strong>").join(", ") + "</p>" : "<p>No matches yet.</p>") + '<button class="ghost small" data-act="clear-votes" data-key="clear-votes">Start my round over</button></div>';
    const items = v.queue.length ? '<ul class="list" aria-label="The queue">' + v.queue.map((t, i) => "<li>" + poster(t, "thumb") + '<div class="grow"><strong>' + esc(t.title) + "</strong>" + (t.pinned ? ' <span class="chip on">Pinned</span>' : "") + (v.matches.includes(t.id) ? ' <span class="chip on">Match</span>' : "") + facts(t) +
        '<div class="muted">Added by ' + name(t.addedBy) + " · yes " + t.votes.yes + " · no " + t.votes.no + " · waiting " + t.votes.waiting + (t.playable ? " · playable on nixamp" : "") + "</div>" +
        '<div class="row"><button class="small' + (t.votes.mine === true ? "" : " ghost") + '" aria-pressed="' + (t.votes.mine === true) + '" data-act="vote" data-yes="1" data-id="' + t.id + '" data-key="y-' + t.id + '">Yes</button><button class="small' + (t.votes.mine === false ? "" : " ghost") + '" aria-pressed="' + (t.votes.mine === false) + '" data-act="vote" data-yes="0" data-id="' + t.id + '" data-key="n-' + t.id + '">No</button>' +
        (t.pinned ? '<button class="ghost small" data-act="unpin" data-key="p-' + t.id + '">Unpin</button>' : '<button class="small" data-act="pin" data-id="' + t.id + '" data-key="p-' + t.id + '">Pin for movie night</button>') +
        '<button class="ghost small" data-act="move" data-dir="-1" data-i="' + i + '" aria-label="Move ' + esc(t.title) + ' up" data-key="u-' + t.id + '"' + (i === 0 ? " disabled" : "") + '>↑</button><button class="ghost small" data-act="move" data-dir="1" data-i="' + i + '" aria-label="Move ' + esc(t.title) + ' down" data-key="d-' + t.id + '"' + (i === v.queue.length - 1 ? " disabled" : "") + '>↓</button>' +
        '<button class="ghost small" data-act="remove" data-id="' + t.id + '" data-key="r-' + t.id + '">Remove</button></div>' +
        '<details><summary data-key="pl-' + t.id + '">Play it on nixamp</summary><form data-form="play" data-id="' + t.id + '" class="row"><label class="grow">A nixamp share or station link, or a direct HTTPS media link<input name="playUrl" type="url" value="' + esc(t.playUrl) + '" data-key="pl-u-' + t.id + '"></label><label class="row"><input type="checkbox" name="rights" required data-key="pl-r-' + t.id + '"> We have the right to play this</label><button class="small" data-key="pl-go-' + t.id + '">Save</button></form></details></div></li>').join("") + "</ul>"
      : '<p class="muted">The queue is empty. Search for something to watch.</p>';
    return '<section class="card"><h2>Add to the queue</h2><form data-form="search" class="row" role="search"><label class="grow">Film or show<input name="q" required value="' + esc(state.asked) + '" placeholder="Dune, Past Lives, The Bear..." data-key="q"></label><button data-key="q-go">Search</button></form>' + results + byName + "</section>" + matches + '<section class="card"><h2>The queue (' + v.queue.length + ")</h2>" + items + "</section>";
  }

  function rateForm(n) { return '<form data-form="rate" data-id="' + n.id + '" class="row"><label>Your stars<select name="stars" data-key="rs-' + n.id + '">' + [5,4,3,2,1].map((s) => '<option value="' + s + '"' + (n.mine === s ? " selected" : "") + ">" + stars(s) + "</option>").join("") + '</select></label><label class="grow">Note<input name="note" maxlength="500" data-key="rn-' + n.id + '"></label><button class="small" data-key="rg-' + n.id + '">' + (n.mine ? "Update" : "Rate") + "</button></form>"; }

  function vault() {
    const v = state.view;
    if (!v.vault.length) return '<p class="muted">Nothing watched yet. Mark tonight\\'s pick watched and it lands here.</p>';
    return '<div class="grid">' + v.vault.map((t) => '<article class="card"><div class="row">' + poster(t, "thumb") + '<div class="grow"><h3>' + esc(t.title) + "</h3>" + facts(t) + (t.average ? '<div><span class="stars">' + stars(Math.round(t.average)) + "</span> " + t.average + "</div>" : "") + "</div></div>" +
      t.nights.map((n) => '<div class="muted">' + esc(n.date) + " · picked by " + name(n.picker) + (n.guests.length ? " · guests: " + n.guests.map(esc).join(", ") : "") + "</div>" + n.ratings.map((r) => "<div>" + name(r) + ' <span class="stars">' + stars(r.stars) + "</span>" + (r.note ? " " + esc(r.note) : "") + "</div>").join("") + (n.note ? "<div><em>" + esc(n.note) + "</em></div>" : "") + rateForm(n)).join("") + "</article>").join("") + "</div>";
  }

  function nights() {
    const v = state.view;
    if (!v.nights.length) return '<p class="muted">No nights logged yet.</p>';
    return '<section class="card"><h2>Every movie night</h2><ul class="list">' + v.nights.map((n) => "<li>" + poster(n.title, "thumb") + '<div class="grow"><strong>' + esc(n.title ? n.title.title : "") + '</strong> <span class="muted">' + esc(n.date) + "</span>" +
      '<div class="muted">Picked by ' + name(n.picker) + " · there: " + n.attendees.map(name).join(", ") + (n.guests.length ? " · guests: " + n.guests.map(esc).join(", ") : "") + "</div>" +
      n.ratings.map((r) => "<div>" + name(r) + ' <span class="stars">' + stars(r.stars) + "</span>" + (r.note ? " " + esc(r.note) : "") + "</div>").join("") + (n.note ? "<div><em>" + esc(n.note) + "</em></div>" : "") +
      '</div><button class="ghost small" data-act="unlog" data-id="' + n.id + '" aria-label="Delete the night of ' + esc(n.date) + '" data-key="x-' + n.id + '">Delete</button></li>').join("") + "</ul></section>";
  }

  function numbers() {
    const s = state.view.numbers, y = s.year;
    const max = Math.max(1, ...s.topGenres.map((g) => g.films));
    const months = Math.max(1, ...s.byMonth.map((m) => m.films));
    return '<div class="grid"><div class="card"><div class="count">' + s.films + '</div><small>films watched</small></div><div class="card"><div class="count">' + s.hours + '</div><small>hours together</small></div><div class="card"><div class="count">' + s.streakWeeks + '</div><small>week streak (longest ' + s.longestStreakWeeks + ")</small></div></div>" +
      '<div class="grid"><section class="card"><h2>Top genres</h2>' + (s.topGenres.length ? s.topGenres.map((g) => "<div>" + esc(g.genre) + " · " + g.films + '<meter min="0" max="' + max + '" value="' + g.films + '" aria-label="' + esc(g.genre) + '"></meter></div>').join("") : '<p class="muted">Log a night to see these.</p>') + "</section>" +
      '<section class="card"><h2>By member</h2><table><thead><tr><th scope="col">Member</th><th scope="col">Average</th><th scope="col">Rated</th><th scope="col">Picks</th></tr></thead><tbody>' + s.members.map((m) => "<tr><td>" + name(m) + "</td><td>" + (m.average ?? "–") + "</td><td>" + m.rated + "</td><td>" + m.picks + "</td></tr>").join("") + "</tbody></table></section></div>" +
      '<section class="card"><h2>By month</h2>' + (s.byMonth.length ? '<table><thead><tr><th scope="col">Month</th><th scope="col">Films</th><th scope="col">Hours</th><th scope="col"><span class="sr-only">Share</span></th></tr></thead><tbody>' + s.byMonth.map((m) => "<tr><td>" + esc(m.month) + "</td><td>" + m.films + "</td><td>" + m.hours + '</td><td><meter min="0" max="' + months + '" value="' + m.films + '" aria-label="' + esc(m.month) + '"></meter></td></tr>').join("") + "</tbody></table>" : '<p class="muted">Nothing yet.</p>') + "</section>" +
      '<section class="card"><h2>' + y.year + ' in review</h2><p><strong>' + y.films + "</strong> films, <strong>" + y.hours + "</strong> hours" + (y.guests ? ", " + y.guests + " guest seats" : "") + ".</p>" + (y.topGenre ? "<p>Most watched genre: <strong>" + esc(y.topGenre) + "</strong></p>" : "") + (y.best ? "<p>Best rated: <strong>" + esc(y.best.title) + "</strong> (" + y.best.average + "★)</p>" : "") + (y.topPicker ? "<p>Picked most: <strong>" + name(y.topPicker) + "</strong></p>" : "") + "</section>";
  }

  function tick() {
    const el = root.querySelector("[data-countdown]");
    if (!el) return;
    const left = Math.max(0, Math.floor((Number(el.dataset.countdown) - Date.now()) / 1000));
    const pad = (n) => String(n).padStart(2, "0");
    const d = Math.floor(left / 86400);
    el.textContent = left === 0 ? "now" : (d ? d + "d " : "") + pad(Math.floor(left % 86400 / 3600)) + ":" + pad(Math.floor(left % 3600 / 60)) + ":" + pad(left % 60);
  }
  setInterval(tick, 1000);

  async function load(id) {
    state.cinemas = (await api("/cinemas")).cinemas;
    const asked = id || new URLSearchParams(location.search).get("c") || localStorage.getItem("nixamp.night") || "";
    const chosen = state.cinemas.find((c) => c.id === asked) || (joinCode ? null : state.cinemas[0]);
    state.view = chosen ? await api("/cinemas/" + chosen.id) : null;
    if (state.view) localStorage.setItem("nixamp.night", state.view.cinema.id);
    draw();
  }

  async function act(work, done) {
    try { const out = await work(); if (out && out.cinema) state.view = out; else if (out && out.view) state.view = out.view; if (done) say(done); draw(); }
    catch (error) { say(error.message); }
  }

  root.addEventListener("click", (event) => {
    const el = event.target.closest("[data-act]");
    if (!el || el.tagName === "SELECT") return;
    const v = state.view, id = el.dataset.id, base = v ? "/cinemas/" + v.cinema.id : "";
    switch (el.dataset.act) {
      case "tab": state.tab = el.dataset.tab; state.logging = false; draw(); break;
      case "open": load(id).catch((e) => say(e.message)); break;
      case "new": state.view = null; draw(); break;
      case "join": act(() => api("/join", "POST", { code: el.dataset.code }), "You took a seat.").then(() => load(state.view && state.view.cinema.id)); break;
      case "logging": state.logging = true; draw(); break;
      case "cancel-log": state.logging = false; draw(); break;
      case "pin": act(() => api(base + "/pick", "POST", { titleId: id }), "Pinned for movie night."); break;
      case "unpin": act(() => api(base + "/pick", "POST", { titleId: null }), "Unpinned."); break;
      case "vote": act(() => api(base + "/votes", "POST", { titleId: id, yes: el.dataset.yes === "1" }), el.dataset.yes === "1" ? "Yes." : "No."); break;
      case "clear-votes": act(() => api(base + "/votes", "DELETE"), "Your round starts over."); break;
      case "remove": if (confirm("Take this off the queue?")) act(() => api(base + "/titles/" + id, "DELETE"), "Removed."); break;
      case "unlog": if (confirm("Delete this night and its ratings?")) act(() => api(base + "/nights/" + id, "DELETE"), "Night deleted."); break;
      case "move": { const ids = v.queue.map((t) => t.id), i = Number(el.dataset.i), j = i + Number(el.dataset.dir); [ids[i], ids[j]] = [ids[j], ids[i]]; act(() => api(base + "/order", "POST", { ids }), "Moved."); break; }
      case "add": { const hit = state.results[Number(el.dataset.i)]; act(() => api(base + "/titles", "POST", hit), "Added " + hit.title + " to the queue."); break; }
      case "add-name": { const title = state.asked; act(() => api(base + "/titles", "POST", { title }), "Added " + title + " to the queue."); break; }
      case "nudge": act(async () => { const r = await api(base + "/nudge", "POST"); say("Nudged " + r.nudged + "."); return api(base); }); break;
      case "watch": act(async () => {
        const p = v.tonight.pick;
        if (!p.playable) { say(p.watch.length ? "Where to watch: " + p.watch.join(", ") : "Where to watch is not known yet."); return null; }
        const r = await api(base + "/watch", "POST"); say("Room open. Everyone was told."); window.open(r.room, "_blank", "noopener"); return null; }); break;
      case "copy": navigator.clipboard.writeText(v.cinema.invite).then(() => say("Invite link copied."), () => say("Copy it from the box.")); break;
      case "reset": act(() => api(base + "/invite/reset", "POST"), "New invite link; the old one no longer works."); break;
      case "leave": if (confirm("Leave this cinema?")) act(async () => { await api(base + "/leave", "POST", {}); localStorage.removeItem("nixamp.night"); await load(); }, "You left."); break;
      case "delete": if (confirm("Delete this cinema, its queue, nights and ratings, for everyone?")) act(async () => { await api(base, "DELETE"); localStorage.removeItem("nixamp.night"); state.view = null; await load(); }, "Deleted."); break;
    }
  });

  root.addEventListener("change", (event) => {
    const el = event.target;
    if (el.dataset && el.dataset.act === "switch") load(el.value).catch((e) => say(e.message));
  });

  root.addEventListener("keydown", (event) => {
    const el = event.target;
    if (el.getAttribute("role") !== "tab" || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const at = TABS.findIndex(([id]) => id === state.tab);
    const next = event.key === "Home" ? 0 : event.key === "End" ? TABS.length - 1 : (at + (event.key === "ArrowRight" ? 1 : -1) + TABS.length) % TABS.length;
    state.tab = TABS[next][0];
    draw();
    root.querySelector("#tab-" + state.tab).focus({ preventScroll: true });
  });

  root.addEventListener("submit", (event) => {
    event.preventDefault();
    const form = event.target, data = Object.fromEntries(new FormData(form).entries()), v = state.view, base = v ? "/cinemas/" + v.cinema.id : "";
    switch (form.dataset.form) {
      case "create": act(async () => { const made = await api("/cinemas", "POST", { ...data, weekday: Number(data.weekday) }); state.tab = "tonight"; await load(made.cinema.id); }, "Your cinema is open. Share the invite link."); break;
      case "joinlink": act(async () => { const joined = await api("/join", "POST", { code: data.code }); await load(joined.cinema.id); }, "You took a seat."); break;
      case "search": state.asked = String(data.q || "").trim(); say("Searching nichedb…"); api("/search?q=" + encodeURIComponent(data.q)).then((r) => { state.results = r.results; say(r.results.length + " found."); draw(); }, (e) => { state.results = []; say(e.message); draw(); }); break;
      case "note": act(() => api(base, "PATCH", { pickNote: data.note }), "Note saved."); break;
      case "settings": act(() => api(base, "PATCH", { ...data, weekday: Number(data.weekday) }), "Saved."); break;
      case "invite": act(async () => { const r = await api(base + "/invite", "POST", { handle: data.handle }); say(r.notified ? "Invite sent." : "Share the link with them."); return api(base); }); break;
      case "play": act(() => api(base + "/titles/" + form.dataset.id, "PATCH", { playUrl: data.playUrl, rights: data.rights === "on" }), "Saved: Watch together will play it."); break;
      case "rate": act(() => api(base + "/nights/" + form.dataset.id + "/rating", "POST", { stars: Number(data.stars), note: data.note }), "Rated."); break;
      case "log": act(async () => { const r = await api(base + "/nights", "POST", { date: data.date, stars: data.stars ? Number(data.stars) : undefined, note: data.note, guests: String(data.guests || "").split(",").map((g) => g.trim()).filter(Boolean) }); state.logging = false; return r; }, "Logged. It is in the Vault."); break;
    }
  });

  if (!signedIn) return;
  load().catch((e) => say(e.message));
})();
`;

export const NIGHT_CSP = ["default-src 'none'", `script-src ${hash(SCRIPT)}`, `style-src ${hash(STYLE)}`, "img-src 'self' https:", "connect-src 'self'", "form-action 'none'", "base-uri 'none'", "frame-ancestors 'none'"].join("; ");

/**
 * The CSP for the page as sent: every inline <script> and <style> in it by
 * hash, so the shared Profullstack footer (its own style, and the script of
 * its subscribe form) runs beside the app and nothing else inline does.
 */
export function nightCsp(page: string): string {
  const scripts = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => hash(m[1]!));
  const styles = [...page.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => hash(m[1]!));
  return ["default-src 'none'", `script-src ${[...new Set(scripts)].join(" ") || "'none'"}`, `style-src ${[...new Set(styles)].join(" ") || "'none'"}`,
    "img-src 'self' https: data:", "connect-src 'self' https:", "form-action 'self' https:", "base-uri 'none'", "frame-ancestors 'none'"].join("; ");
}

export function nightPage(options: { signedIn: boolean; join: string; invite: { name: string; members: number } | null }): string {
  const redirect = encodeURIComponent(options.join ? `/night/join/${options.join}` : "/night");
  const invite = options.join
    ? options.invite
      ? `<section class="card"><h2>You are invited to ${escape(options.invite.name)}</h2><p class="muted">${options.invite.members} of 8 seats taken.</p></section>`
      : `<section class="card"><h2>That invite link is not valid</h2><p class="muted">It may have been reset. Ask for a new one.</p></section>`
    : "";
  const signedOut = `${invite}<section class="card"><h1>Movie Night</h1>
<p>A private movie night for 2 to 8 people on nixamp: one shared queue you all add to, a weekly night with a countdown, a picker that rotates each week, a yes/no round when you cannot agree, every night logged with everybody's stars, and the numbers behind it all.</p>
<div class="row"><a class="btn" href="/?redirect=${redirect}#account-panel">Sign in with nixamp</a><a class="btn ghost" href="/api/v1/coinpay/oauth/start?redirect=${redirect}">Sign in with CoinPay</a></div>
<p class="muted">Also in the terminal (<code>nixamp night</code>) and for agents over MCP.</p></section>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Movie Night · nixamp</title><meta name="description" content="A shared movie night for 2 to 8 friends: one queue, a weekly countdown, rotating picks, ratings and the numbers behind it.">
<link rel="icon" href="/favicon.png" type="image/png"><style>${STYLE}</style></head>
<body data-signed-in="${options.signedIn ? "1" : "0"}" data-join="${escape(options.join)}" data-invite-name="${escape(options.invite?.name ?? "")}">
<main><div class="top"><a class="brand" href="/">NIX<span>AMP</span></a><nav class="row" aria-label="nixamp"><a href="/">Player</a><a href="/music">Music</a><a href="/night" aria-current="page">Movie Night</a></nav></div>
<p id="status" role="status" aria-live="polite"></p>
<div id="night">${options.signedIn ? `<p class="muted">Loading…</p>` : signedOut}</div></main>
<script>${SCRIPT}</script></body></html>`;
}
