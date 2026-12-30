/**
 * Can somebody outside open this server? Asked by nixamp.com before a server
 * goes on the directory, and again while it stays there.
 *
 * A server publishes the address it believes in. Behind a home router, or on a
 * host whose provider drops inbound traffic, that address answers nobody, and
 * the list filled up with servers no listener could open. So the address is
 * tried from here, the way a browser would: over TLS with a certificate that
 * is valid today. Any HTTP answer counts, a 401 included; the key is never sent.
 *
 * The address comes from the publisher, so the connection goes to the address
 * that was checked, not to whatever the name says a moment later, only to the
 * public internet, and nothing of the answer is read.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { isPrivateAddress } from "./destinations.ts";

/** A verdict is used this long before the server is tried again. */
export const RECHECK_MS = 10 * 60 * 1000;
/** A server that did not answer is tried again sooner: somebody may be fixing it. */
export const RETRY_MS = 60 * 1000;
/** A listed server is dropped on the second miss in a row, not on one lost packet. */
const MISSES = 2;
const MAX_KNOWN = 5000;

export type Knock = (url: URL) => Promise<boolean>;

/** One try. True when anything answers HTTP at that origin. */
export const knock: Knock = async (url) => {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  let addresses: { address: string; family: number }[];
  try {
    addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await dnsLookup(host, { all: true });
  } catch {
    return false;
  }
  if (addresses.length === 0 || addresses.some((one) => isPrivateAddress(one.address))) return false;
  const to = addresses.find((one) => one.family === 4) ?? addresses[0]!;
  return await new Promise<boolean>((done) => {
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    const request = send(
      {
        host: to.address,
        port: url.port || (url.protocol === "https:" ? 443 : 80),
        path: "/api/health",
        method: "GET",
        headers: { host: url.host, "user-agent": "nixamp.com directory" },
        ...(url.protocol === "https:" && !isIP(host) ? { servername: host } : {}),
        agent: false,
        signal: AbortSignal.timeout(8000),
      },
      (response) => {
        response.destroy();
        done(true);
      },
    );
    request.on("error", () => done(false));
    request.end();
  });
};

export class Reach {
  private readonly known = new Map<string, { ok: boolean; misses: number; at: number }>();
  private readonly asking = new Map<string, Promise<boolean>>();
  private readonly knock: Knock;
  private readonly now: () => number;

  constructor(options: { knock?: Knock; now?: () => number } = {}) {
    this.knock = options.knock ?? knock;
    this.now = options.now ?? Date.now;
  }

  /** May this address be listed? Waits for the answer the first time; after that the last one stands while it is asked again. */
  async listable(raw: string): Promise<boolean> {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return false;
    }
    const last = this.known.get(url.origin);
    if (last && this.now() - last.at < (last.ok && last.misses === 0 ? RECHECK_MS : RETRY_MS)) return last.ok;
    const asked = this.ask(url);
    return last?.ok ? true : await asked;
  }

  private ask(url: URL): Promise<boolean> {
    const running = this.asking.get(url.origin);
    if (running) return running;
    const asked = this.knock(url)
      .catch(() => false)
      .then((answered) => {
        const before = this.known.get(url.origin);
        const misses = answered ? 0 : (before?.misses ?? 0) + 1;
        const ok = answered || (before?.ok === true && misses < MISSES);
        this.known.delete(url.origin);
        this.known.set(url.origin, { ok, misses, at: this.now() });
        if (this.known.size > MAX_KNOWN) this.known.delete(this.known.keys().next().value!);
        return ok;
      })
      .finally(() => this.asking.delete(url.origin));
    this.asking.set(url.origin, asked);
    return asked;
  }
}
