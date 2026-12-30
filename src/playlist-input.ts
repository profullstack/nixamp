import { spawn } from "node:child_process";
import { protocolArgs } from "./decoder-policy.ts";
import type { Readable } from "node:stream";
import { codecsOf } from "./audio.ts";

export interface PlaylistInput {
  ffmpeg: string[];
  ffprobe: string[];
  files: string[];
  at: number;
  position: number;
  video: boolean;
  width?: number;
  height?: number;
  /**
   * Back to the top when the end is reached, instead of finishing: a
   * station, which plays until somebody stops it.
   */
  repeat?: boolean;
  /**
   * The order to play a list of this length in, asked at the top of every
   * pass: a station-wide shuffle is one order for everybody listening, drawn
   * again each time round. Unset is the list's own order.
   */
  order?: (length: number, files: readonly string[]) => number[];
  /** Read at every entry boundary, so an edit to the list lands on the next track. */
  current?: () => string[];
  /** Entries already known not to play, passed over without being tried. */
  excluded?: (file: string) => boolean;
  /**
   * Pass over an entry that will not play, instead of failing the stream.
   * For a station, where the next track is what a listener should hear. A
   * folder live leaves it unset: there a missing entry is usually a file
   * still arriving, and the channel redials and waits for it.
   */
  passOver?: boolean;
  /**
   * A break every so often, between entries and never in the middle of one:
   * `next` answers a file to play (an advert, an ident) or null for no break
   * this time. The break is outside the rotation and the station's history.
   */
  breaks?: {
    everySeconds: number | (() => number);
    next: () => Promise<string | null>;
    /**
     * Seconds of airtime since the last break when this stream opens, asked
     * once per open: a station that slept with nobody listening carries its
     * clock across, so breaks come every so often of time on the air.
     */
    sinceBreak?: () => number;
  };
  /** Told when an entry is passed over because it would not play. */
  onFailure?: (event: { at: number; file: string; reason: string }) => void;
}

/**
 * How many entries in a row may fail before the list is given up on. A
 * corrupt file is skipped; a list where nothing plays is an error, said once,
 * not a loop.
 */
export const MAX_FAILURES_IN_A_ROW = 5;

/** An entry that started: where it sits in the stream and in its pass. */
interface Entry {
  at: number;
  file: string;
  start: number;
  position: number;
  list: readonly string[];
  /** The pass's order and how far into it the next entry is, for resumePoint. */
  order: readonly number[];
  step: number;
  /** Where the break clock stood when it started. */
  lastBreak: number;
}

/** Decode each file independently; feed one persistent muxer a fixed stream
 * profile and continuous timestamps. A concat demuxer cannot decode a list
 * whose input codecs differ. Only one entry is encoded at a time, with pipe
 * backpressure bounding read-ahead independently of the directory's size. */
export class PlaylistInputStream {
  private entries: Entry[] = [];
  error: Error | null = null;
  complete = false;
  /**
   * What each entry's own tags say, read when it was probed to be played --
   * so a station can say what is on before the library has got round to
   * reading the file, which on a big library is a while.
   */
  readonly tags = new Map<string, { title: string; artist: string; album: string }>();
  constructor(private readonly options: PlaylistInput) {}

  /** Every entry that has started, in the order it started, with where it sits in the stream. */
  get history(): ReadonlyArray<Entry> {
    return this.entries;
  }

  /**
   * What is on at this point of the stream. `at` indexes `list`, the list as
   * it was when that entry started: a station re-reads its list at every
   * boundary, so after the library changes the index no longer fits the
   * list the channel was dialled with.
   */
  place(seconds: number): { at: number; position: number; list: readonly string[] } {
    const entry = this.entries.findLast(one => seconds >= one.start) ?? this.entries[0];
    return entry ? { at: entry.at, position: Math.max(0, seconds - entry.start + entry.position), list: entry.list }
      : { at: this.options.at, position: this.options.position, list: this.options.files };
  }

  /**
   * Where to pick up after this point of the stream, for a station that
   * sleeps with nobody listening: the file that is on ("" in a break), the
   * rest of this pass in the order it was going to play, and the seconds
   * of airtime since the last break.
   */
  resumePoint(seconds: number): { file: string; upcoming: string[]; sinceBreak: number } | null {
    const entry = this.entries.findLast(one => seconds >= one.start) ?? this.entries[0];
    if (!entry) return null;
    return {
      file: entry.at >= 0 ? entry.file : "",
      upcoming: entry.order.slice(entry.step).map((index) => entry.list[index]).filter((one): one is string => typeof one === "string"),
      sinceBreak: entry.at < 0 ? 0 : Math.max(0, seconds - entry.lastBreak),
    };
  }

  /** The decoder for the entry that is on, so skip() can end it early. */
  private stopCurrent: (() => void) | null = null;
  private skipping = false;

  /** End the entry that is on and go to the next. False when nothing is on. */
  skip(): boolean {
    if (!this.stopCurrent) return false;
    this.skipping = true;
    this.stopCurrent();
    return true;
  }

  async *open(signal: AbortSignal): AsyncGenerator<Buffer> {
    const o = this.options;
    const [command, ...prefix] = o.ffmpeg as [string, ...string[]];
    const ratio = Math.min(1, 1280 / (o.width || 1280), 720 / (o.height || 720));
    const width = Math.max(2, Math.floor((o.width || 1280) * ratio / 2) * 2);
    const height = Math.max(2, Math.floor((o.height || 720) * ratio / 2) * 2);
    let offset = 0;
    let failuresInARow = 0;
    let first = true;
    try {
      const orderFor = (list: string[]): number[] =>
        o.order ? o.order(list.length, list).filter((one) => one >= 0 && one < list.length) : list.map((_, index) => index);
      let files = o.current?.() ?? o.files;
      if (files.length === 0) throw new Error("The playlist is empty");
      let order = orderFor(files);
      let step = Math.min(Math.max(0, o.at), order.length);
      let played = 0;
      let last = "";
      // Counted back from 0 by however long it had been, so a clock carried
      // across a sleep comes due when it would have on the air.
      let lastBreak = -Math.max(0, o.breaks?.sinceBreak?.() ?? 0);
      // A film cut for a break, to be picked up where it stopped.
      let resume: { at: number; file: string; position: number } | null = null;
      for (;;) {
        if (signal.aborted) break;
        // Asked at every boundary, so an edit lands on the next track. The
        // list goes on after the file that just played, where the new list
        // has it; a shuffled list draws a new order.
        if (o.current) {
          const fresh = o.current();
          if (fresh.length !== files.length || fresh.some((one, index) => one !== files[index])) {
            if (fresh.length === 0) throw new Error("The playlist is empty");
            files = fresh;
            order = orderFor(files);
            const where = last ? files.indexOf(last) : -1;
            // In the list's own order it goes on from there, so a station that is
            // still being filled does not go back to its first song with every
            // file that lands.
            const inOrder = order.every((one, index) => one === index);
            step = o.order && !inOrder ? 0 : where >= 0 ? where + 1 : o.order ? 0 : Math.min(step, files.length);
            if (o.order && step >= files.length && played === 0) step = 0;
          }
        }
        // A film cut for a break is not the end of the list: it has more to play.
        if (step >= order.length && !resume) {
          if (!o.repeat) break;
          // A pass where everything was passed over is a list with nothing
          // to play, and repeating it would be the loop this exists to avoid.
          if (played === 0) throw new Error("Nothing in this playlist would play");
          played = 0;
          order = orderFor(files);
          step = 0;
          continue;
        }
        {
          // A break, when one is due: in place of the next entry, which stays
          // next. Not at the very start. Never inside a song; a film is cut
          // for one on the clock (below), since waiting out a film is an hour.
          let breakFile: string | null = null;
          const every = typeof o.breaks?.everySeconds === "function" ? o.breaks.everySeconds() : (o.breaks?.everySeconds ?? 0);
          if (o.breaks && every > 0 && !first && offset - lastBreak >= every) {
            lastBreak = offset;
            breakFile = await o.breaks.next().catch(() => null);
            if (signal.aborted) return;
          }
          const isBreak = breakFile !== null;
          const resuming: { at: number; file: string; position: number } | null = isBreak ? null : resume;
          if (resuming) resume = null;
          const at: number = isBreak ? -1 : resuming ? resuming.at : order[step]!;
          if (!isBreak && !resuming) step += 1;
          const file: string = isBreak ? breakFile! : resuming ? resuming.file : files[at]!;
          if (!isBreak && !resuming) last = file;
          if (!isBreak && !resuming && o.excluded?.(file)) continue;
          const position: number = resuming ? resuming.position : first && step - 1 === o.at ? o.position : 0;
          first = false;
          let reached = 0;
          try {
            const codecs = await codecsOf({ ffmpeg: o.ffmpeg, ffprobe: o.ffprobe, play: null }, file, [], AbortSignal.any([signal, AbortSignal.timeout(10_000)]));
            if (signal.aborted) return;
            if (!codecs.audio && !codecs.video) throw new Error(`Cannot decode playlist entry ${at + 1}`);
            if (codecs.tags && (codecs.tags.title || codecs.tags.artist)) {
              this.tags.set(file, { title: codecs.tags.title ?? "", artist: codecs.tags.artist ?? "", album: codecs.tags.album ?? "" });
            }
            const full = (codecs.duration ?? 0) - position;
            if (full <= 0) throw new Error(`No playable duration for playlist entry ${at + 1}`);
            // A film plays up to the next break and is picked up after it;
            // a tail of a few seconds is not worth a cut.
            const room = o.video && !isBreak && o.breaks && every > 0 ? every - (offset - lastBreak) : Infinity;
            const cut = room >= 1 && full - room > 5;
            const duration = cut ? room : full;
            this.entries.push({ at, file, start: offset, position, list: files, order, step, lastBreak });
            const hasVideo = Boolean(codecs.video);
            const extra = o.video && !hasVideo
              ? ["-f", "lavfi", "-i", `color=c=black:s=${width}x${height}:r=30`]
              : o.video && !codecs.audio ? ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"] : [];
            const args = [
              ...prefix, "-hide_banner", "-loglevel", "error", "-nostdin", "-filter_threads", "2",
              // How far this entry got, so an entry cut short -- skipped, or
              // broken halfway -- moves the clock by what was played and the
              // next one starts where this one stopped, not after a gap.
              "-progress", "pipe:3", "-stats_period", "0.5",
              "-threads", "2", ...(position > 0 ? ["-ss", String(position)] : []), ...protocolArgs(file), "-i", file,
              ...extra, "-t", String(duration),
              ...(o.video ? [
                "-map", hasVideo ? "0:v:0" : "1:v:0", "-map", codecs.audio ? "0:a:0" : "1:a:0",
                // Square the pixels first: an anamorphic file (1280x720 at SAR
                // 1707:1280 is a 2.37:1 film) fitted by its stored size and then
                // setsar=1 came out squeezed to 16:9.
                "-vf", `fps=30,scale='trunc(iw*sar/2)*2':ih,setsar=1,scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,setpts=PTS-STARTPTS`,
                "-c:v", "libx264", "-threads", "2", "-preset", "veryfast", "-tune", "zerolatency",
                "-crf", "23", "-pix_fmt", "yuv420p", "-g", "60", "-keyint_min", "60", "-sc_threshold", "0",
              ] : ["-map", "0:a:0", "-vn"]),
              "-af", "aresample=48000,asetpts=PTS-STARTPTS", "-c:a", "aac", "-b:a", "160k", "-ac", "2",
              "-mpegts_flags", "+initial_discontinuity", "-output_ts_offset", String(offset), "-mpegts_copyts", "1", "-muxdelay", "0", "-muxpreload", "0",
              "-f", "mpegts", "pipe:1",
            ];
            const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe", "pipe"] });
            let tail = "";
            child.stderr!.on("data", chunk => { tail = (tail + chunk.toString()).slice(-1500); });
            (child.stdio[3] as Readable | null)?.on("data", (chunk: Buffer) => {
              const found = /out_time_us=(\d+)/g;
              let match: RegExpExecArray | null;
              while ((match = found.exec(chunk.toString())) !== null) reached = Math.max(reached, Number(match[1]) / 1e6);
            });
            const closed = new Promise<number | null>((resolve) => {
              child.once("error", error => { tail = error.message; resolve(-1); });
              child.once("close", code => resolve(code));
            });
            const abort = (): void => { child.kill("SIGKILL"); };
            signal.addEventListener("abort", abort, { once: true });
            this.stopCurrent = abort;
            let skipped = false;
            try {
              for await (const chunk of child.stdout as Readable) {
                if (signal.aborted) return;
                yield chunk as Buffer;
              }
              const code = await closed;
              if (signal.aborted) return;
              skipped = this.skipping;
              if (code !== 0 && !skipped) throw new Error(`Playlist entry ${at + 1} failed: ${tail.trim()}`);
            } finally {
              this.stopCurrent = null;
              this.skipping = false;
              signal.removeEventListener("abort", abort);
              abort();
              await closed;
            }
            if (!isBreak) {
              failuresInARow = 0;
              played += 1;
            }
            // Match the frame grid used above so rounding cannot accumulate a
            // backwards timestamp over hundreds of short files.
            const length = skipped ? Math.min(duration, reached) : duration;
            offset += o.video ? Math.ceil(length * 30) / 30 : length;
            // The next break is counted from the end of this one, so a spot
            // longer than the gap cannot follow itself.
            if (isBreak) lastBreak = offset;
            // Cut for a break, not skipped: the break is due now, and the
            // film carries on from here after it.
            if (cut && !skipped) resume = { at, file, position: position + duration };
          } catch (error) {
            // A break that would not play is simply no break.
            if (isBreak && !signal.aborted) continue;
            if (signal.aborted || !o.passOver) throw error;
            // Passed over, not dialled again: the next entry is what a
            // listener should hear, and a file that will not decode now will
            // not decode in two seconds either.
            const reason = error instanceof Error ? error.message : String(error);
            o.onFailure?.({ at, file, reason });
            if (reached > 0) offset += o.video ? Math.ceil(reached * 30) / 30 : reached;
            failuresInARow += 1;
            if (failuresInARow >= Math.min(MAX_FAILURES_IN_A_ROW, Math.max(1, files.length))) {
              throw new Error(`Nothing in this playlist would play: ${reason}`);
            }
          }
        }
      }
      this.complete = !signal.aborted;
    } catch (error) {
      this.error = error instanceof Error ? error : new Error(String(error));
      throw this.error;
    }
  }
}
