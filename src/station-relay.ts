/**
 * Another server's public station, answered here: asked of its server with the
 * token held on this side, passed on as it comes, and with that server's
 * address and token taken out of anything that is text. What /radio/<name>
 * (a guide peer) and nixamp.com/music (a member's broadcast) both play through.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { rewriteResponse, stationRewriter } from "./radio-pages.ts";

export interface RelayedStation { origin: string; id: string; token: string }

const PASSED = ["content-type", "cache-control", "content-length", "content-range", "accept-ranges", "x-accel-buffering", "retry-after"];
/** How long its server may take to begin answering; a sleeping station is held about ten seconds by its own. */
const ANSWER_MS = 25_000;

export async function relayStation(
  request: IncomingMessage,
  response: ServerResponse,
  station: RelayedStation,
  /** stream, state, events, now, art, lyrics or clock: checked by the caller's route. */
  what: string,
  search: string,
  options: { to: string; headers?: Record<string, string>; fetcher?: typeof fetch; json: (response: ServerResponse, status: number, body: unknown) => void },
): Promise<void> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    options.json(response, 405, { error: "a station's link can listen, not drive", code: "method_not_allowed" });
    return;
  }
  const query = new URLSearchParams(search);
  query.delete("t");
  query.set("t", station.token);
  const stop = new AbortController();
  response.on("close", () => stop.abort());
  const late = setTimeout(() => stop.abort(), ANSWER_MS);
  const answer = await (options.fetcher ?? fetch)(`${station.origin}/api/v1/stations/${station.id}/${what}?${query.toString()}`, {
    method: request.method, signal: stop.signal,
    headers: { ...(request.headers.range ? { range: String(request.headers.range) } : {}), accept: String(request.headers.accept ?? "*/*") },
  }).catch(() => null);
  clearTimeout(late);
  if (!answer) {
    if (!response.destroyed) options.json(response, 502, { error: "that station's server did not answer", code: "upstream" });
    return;
  }
  const rewrite = stationRewriter({ id: station.id, listenToken: station.token }, options.to);
  rewriteResponse(response, (text) => rewrite(text).split(station.origin).join(""));
  const headers: Record<string, string> = { ...options.headers };
  for (const name of PASSED) {
    const value = answer.headers.get(name);
    if (value) headers[name] = value;
  }
  response.writeHead(answer.status, headers);
  if (!answer.body || request.method === "HEAD") {
    response.end();
    return;
  }
  try {
    for await (const chunk of answer.body as unknown as AsyncIterable<Uint8Array>) {
      if (response.destroyed) break;
      if (!response.write(chunk)) {
        await new Promise<void>((done) => {
          const on = (): void => { response.off("drain", on); response.off("close", on); done(); };
          response.on("drain", on);
          response.on("close", on);
        });
      }
    }
  } catch {
    // The listener left, or the station's server did.
  }
  response.end();
}
