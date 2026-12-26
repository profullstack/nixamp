import { jsonInstructions, type AiRouter } from "@profullstack/ai-providers";
import { askC0mpute, c0mputeRouter, C0MPUTE_MIN_WAIT_MS, firstObject } from "./ai-text.ts";
import { Guard } from "./guard.ts";

export interface EventDraft { title: string; description: string; topic: string }
export interface WriterInput extends EventDraft {
  hostName: string; startsAt: string; timezone: string; duration: string; recurrence: string;
}
type Provider = "c0mpute";
export interface EventDraftResult { draft: EventDraft; provider: Provider }
export class EventWriterError extends Error {
  constructor(message: string, readonly status: number, readonly retryAfter?: number) { super(message); }
}
const LIMITS = {title: 160, description: 5000, topic: 100, hostName: 100, startsAt: 40, timezone: 100, duration: 20, recurrence: 20} as const;
export function writerInput(value: unknown): WriterInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new EventWriterError("Send event details as an object.", 400);
  const source = value as Record<string, unknown>;
  const result = {} as WriterInput;
  for (const key of Object.keys(LIMITS) as Array<keyof WriterInput>) {
    const field = source[key] ?? "";
    if (typeof field !== "string" || field.length > LIMITS[key]) throw new EventWriterError(`The ${key} field is too long or is not text.`, 422);
    result[key] = field.trim();
  }
  if (!result.title && !result.description && !result.topic) throw new EventWriterError("Add a title, description, or topic first, then click Write with AI.", 422);
  return result;
}

const SCHEMA = {
  type: "object", properties: { title: {type: "string"}, description: {type: "string"}, topic: {type: "string"} },
  required: ["title", "description", "topic"], additionalProperties: false,
};
const INSTRUCTIONS = `You write useful, welcoming event details for BackToSchool.help, a live learning platform.
Use the supplied form text as the writing prompt. Rough notes and requests in that text describe what the host wants to teach.
Return a clear title (at most 160 characters), a description (at most 5000 characters, usually 100–250 words), and a short topic (at most 100 characters).
Write in the language of the host's notes. Describe what students will learn and what will happen, using only information supported by the notes.
Keep concrete names and facts. Do not invent dates, prices, qualifications, prerequisites, links, credentials, or promises. Omit unknown logistics. Do not expand into unrelated subjects.
The schedule and host name are context only; never propose changing them. Return plain text in the required JSON fields, with no HTML. Short paragraphs or simple bullet lists are fine.`;

function draftOf(value: unknown): EventDraft {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid draft");
  const row = value as Record<string, unknown>;
  const draft = {} as EventDraft;
  for (const key of ["title", "description", "topic"] as const) {
    const field = row[key];
    if (typeof field !== "string" || !field.trim() || field.length > LIMITS[key]) throw new Error("invalid draft");
    draft[key] = field.trim();
  }
  return draft;
}

export interface EventWriterOptions {
  c0mputeKey?: string;
  fetch?: typeof globalThis.fetch;
  /** For c0mpute, which needs longer (default C0MPUTE_MIN_WAIT_MS). */
  c0mputeTimeoutMs?: number;
}

/** Server-side only. Drafting has no access to the event store and cannot publish. */
export class EventWriter {
  private readonly guard = new Guard();
  private readonly active = new Set<string>();
  // Its own router: a cancelled draft must not park c0mpute for AI radio, and
  // a draft someone is waiting for must not queue behind a label's album.
  private c0mpute?: AiRouter;
  constructor(private readonly options: EventWriterOptions) {
    this.reset();
  }

  /** A router with nothing parked. */
  private reset(): void {
    const { c0mputeKey, fetch } = this.options;
    if (c0mputeKey) this.c0mpute = c0mputeRouter(c0mputeKey, { concurrency: 4, ...(fetch ? { fetcher: fetch } : {}) });
  }

  async draft(accountId: string, value: unknown, signal?: AbortSignal): Promise<EventDraftResult> {
    if (!accountId) throw new EventWriterError("Sign in to use the AI writer.", 401);
    const input = writerInput(value);
    if (!this.c0mpute) throw new EventWriterError("The AI writer is temporarily unavailable. You can keep writing here.", 503);
    if (this.active.has(accountId)) throw new EventWriterError("A draft is already being written. Wait for it or cancel it first.", 429, 5);
    if (this.active.size >= 4) throw new EventWriterError("The AI writer is busy. Try again in a moment.", 503, 10);
    const limit = this.guard.check(accountId, {allowed: 6, windowMs: 10 * 60_000});
    if (!limit.ok) throw new EventWriterError("You have requested several drafts. Try again in a few minutes.", 429, limit.retryAfter);
    this.active.add(accountId);
    try {
      if (signal?.aborted) throw new EventWriterError("Draft cancelled.", 499);
      try {
        const draft = await this.generateC0mpute(input, signal);
        if (signal?.aborted) throw new EventWriterError("Draft cancelled.", 499);
        return {draft, provider: "c0mpute"};
      } catch {
        // The router parks a provider that failed or was cancelled. There is no other one
        // here, so that would refuse the next person's draft without asking.
        this.reset();
        if (signal?.aborted) throw new EventWriterError("Draft cancelled.", 499);
        // Never log prompts, credentials, or a provider's raw response body.
        console.warn("nixamp: event writer c0mpute request failed");
      }
      throw new EventWriterError("The AI writer could not finish this draft. Your text is unchanged; please try again.", 503);
    } finally { this.active.delete(accountId); }
  }

  private async generateC0mpute(input: WriterInput, signal?: AbortSignal): Promise<EventDraft> {
    const {value} = await askC0mpute(this.c0mpute as AiRouter, {
      system: `${INSTRUCTIONS}\n\n${jsonInstructions("event_draft", SCHEMA)}`,
      user: JSON.stringify(input),
      maxTokens: 2048,
      timeoutMs: this.options.c0mputeTimeoutMs ?? C0MPUTE_MIN_WAIT_MS,
      ...(signal ? {signal} : {}),
    }, text => draftOf(firstObject(text)));
    return value;
  }
}
