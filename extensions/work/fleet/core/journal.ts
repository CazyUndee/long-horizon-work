/**
 * Append-only comms journal.
 *
 * One file, one line per event, and a line's **position is its id** (`seq`), so every read
 * is a cursor: unread is `seq > cursor`. No per-agent/per-kind seen sets, no read-marker
 * directory to fall out of sync.
 *
 * Properties this file must keep:
 *
 * - Appending is the only write that matters. A crash can only truncate the last line, and
 *   readers skip a line they cannot parse, so history is never corrupted by an interrupted
 *   append.
 * - Nothing is stored twice. Cursors are a cache derived from `ack` events; delete the cache
 *   and it rebuilds from the journal.
 * - Reading never mutates. "Delivered" is an ack event, not a bookmark moved on read.
 */

import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** One journal event is bounded so a worker cannot append multi-megabyte records. */
export const MAX_JOURNAL_EVENT_BYTES = 256 * 1024;

export type EventKind = "mail" | "post" | "ack" | "note";

export interface JournalEvent {
	/** 1-based line number; assigned by the reader, never stored. */
	seq: number;
	t: EventKind;
	/** Unix ms the writer produced the event. */
	at: number;
	from: string;
	/** mail recipients. */
	to?: string[];
	cc?: string[];
	/** forum board, absent for flat mail. */
	board?: string;
	/** seq of the root event of the thread. */
	thread?: number | null;
	subject?: string;
	body?: string;
	priority?: "low" | "normal" | "urgent";
	tags?: string[];
	/** ack payload. */
	seqs?: number[];
	/** free-form payload for notes (reports, verdicts, merge records). */
	data?: unknown;
}

export interface AppendInput extends Omit<JournalEvent, "seq" | "at"> {
	at?: number;
}

export interface ReadQuery {
	/** Only events with seq > since. */
	since?: number;
	kinds?: EventKind[];
	/** Mail addressed to this agent (to or cc) plus posts on the boards it follows. */
	to?: string;
	boards?: string[];
	tags?: string[];
	/** Keep the result at or below this many events (oldest dropped last). */
	limit?: number;
}

export class Journal {
	readonly root: string;
	readonly file: string;
	readonly cursorDir: string;

	private appendSize = -1;
	private appendLines = 0;
	private appendIno: number | undefined;
	private allCache: { stamp: string; events: JournalEvent[]; skipped: number } | null = null;

	constructor(root: string) {
		this.root = root;
		this.file = join(root, "comms", "events.jsonl");
		this.cursorDir = join(root, "comms", "cursors");
	}

	append(input: AppendInput): JournalEvent {
		const event: JournalEvent = { ...input, seq: 0, at: input.at ?? Date.now() };
		mkdirSync(dirname(this.file), { recursive: true });
		// A crash can leave a line without its trailing newline. Without this guard the next
		// append would be glued onto the broken tail and corrupted with it.
		const separator = this.endsWithNewline() ? "" : "\n";
		const encoded = JSON.stringify(event);
		if (Buffer.byteLength(encoded, "utf8") > MAX_JOURNAL_EVENT_BYTES) {
			throw new Error(`journal event too large (max ${MAX_JOURNAL_EVENT_BYTES} bytes); keep the body concise`);
		}
		const line = separator + encoded + "\n";
		// A single write of a whole line is the atomic unit; O_APPEND never interleaves.
		appendFileSync(this.file, line, { encoding: "utf8", flag: "a" });
		this.allCache = null;
		return { ...event, seq: this.seqAfterAppend(line) };
	}

	/**
	 * Next line position after our append, without rereading the whole journal.
	 *
	 * The fast path is exact only when the file grew by precisely the bytes we appended
	 * and the inode is unchanged. Any other writer, truncation, or replacement falls back
	 * to a full count, so cached positions can never drift under concurrent appends.
	 */
	private seqAfterAppend(line: string): number {
		const stats = statSync(this.file);
		const lineBytes = Buffer.byteLength(line, "utf8");
		if (this.appendSize >= 0 && stats.size === this.appendSize + lineBytes && (this.appendIno === undefined || this.appendIno === stats.ino)) {
			this.appendSize = stats.size;
			this.appendLines += countNonEmptyLines(line);
			return this.appendLines;
		}
		const raw = readFileSync(this.file, "utf8");
		this.appendLines = countNonEmptyLines(raw);
		this.appendSize = Buffer.byteLength(raw, "utf8");
		this.appendIno = statSync(this.file).ino;
		return this.appendLines;
	}

	private endsWithNewline(): boolean {
		if (!existsSync(this.file)) return true;
		const { size } = statSync(this.file);
		if (size === 0) return true;
		const fd = openSync(this.file, "r");
		try {
			const buffer = Buffer.alloc(1);
			readSync(fd, buffer, 0, 1, size - 1);
			return buffer[0] === 0x0a;
		} finally {
			closeSync(fd);
		}
	}

	/** Every parseable event, in order, with seq assigned from position. */
	all(): { events: JournalEvent[]; skipped: number } {
		let stamp: string;
		try {
			const stats = statSync(this.file, { bigint: true });
			stamp = `${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
		} catch {
			this.allCache = null;
			return { events: [], skipped: 0 };
		}
		if (this.allCache?.stamp === stamp) {
			return { events: [...this.allCache.events], skipped: this.allCache.skipped };
		}
		const raw = readFileSync(this.file, "utf8");
		const events: JournalEvent[] = [];
		let skipped = 0;
		let seq = 0;
		for (const line of raw.split("\n")) {
			if (!line.trim()) continue;
			seq += 1;
			let parsed: Partial<JournalEvent>;
			try {
				parsed = JSON.parse(line) as Partial<JournalEvent>;
			} catch {
				// Truncated tail or a hand edit: skip it, keep the sequence honest.
				skipped += 1;
				continue;
			}
			if (!parsed || typeof parsed !== "object" || typeof parsed.t !== "string") {
				skipped += 1;
				continue;
			}
			events.push({ ...(parsed as JournalEvent), seq });
		}
		this.allCache = { stamp, events, skipped };
		return { events: [...events], skipped };
	}

	/** Number of lines ever written, valid or not: the next seq is `length() + 1`. */
	length(): number {
		if (!existsSync(this.file)) return 0;
		return countNonEmptyLines(readFileSync(this.file, "utf8"));
	}

	read(query: ReadQuery = {}): JournalEvent[] {
		const { events } = this.all();
		const since = query.since ?? 0;
		const boards = query.boards ? new Set(query.boards) : undefined;
		const tags = query.tags ? new Set(query.tags) : undefined;
		const selected = events.filter((event) => {
			if (event.seq <= since) return false;
			if (query.kinds && !query.kinds.includes(event.t)) return false;
			if (query.to) {
				const addressed = event.to?.includes(query.to) || event.cc?.includes(query.to);
				const onBoard = event.board !== undefined && boards?.has(event.board) === true;
				if (!addressed && !onBoard) return false;
			}
			if (boards && event.t === "post" && event.board !== undefined && !boards.has(event.board)) return false;
			if (tags && event.t === "post" && !(event.tags ?? []).some((tag) => tags.has(tag))) return false;
			return true;
		});
		return query.limit !== undefined && selected.length > query.limit
			? selected.slice(selected.length - query.limit)
			: selected;
	}

	bySeq(seq: number): JournalEvent | undefined {
		return this.all().events.find((event) => event.seq === seq);
	}

	thread(rootSeq: number): JournalEvent[] {
		return this.all({}).events.filter((event) => event.seq === rootSeq || event.thread === rootSeq);
	}

	// -------------------------------------------------------------------------
	// Cursors: derived from ack events, cached on disk, rebuildable.
	// -------------------------------------------------------------------------

	private cursorFile(agent: string): string {
		return join(this.cursorDir, `${agent.replace(/[^\w.-]+/g, "_")}.json`);
	}

	/** Highest seq this agent has acknowledged, rebuilt from the journal when the cache is gone. */
	cursor(agent: string): number {
		const cached = this.readCursorCache(agent);
		const fromJournal = this.ackedFromJournal(agent);
		return Math.max(cached, fromJournal);
	}

	private readCursorCache(agent: string): number {
		try {
			const parsed = JSON.parse(readFileSync(this.cursorFile(agent), "utf8")) as { seq?: number };
			return typeof parsed.seq === "number" ? parsed.seq : 0;
		} catch {
			return 0;
		}
	}

	private ackedFromJournal(agent: string): number {
		let highest = 0;
		for (const event of this.all().events) {
			if (event.t !== "ack" || event.from !== agent) continue;
			for (const seq of event.seqs ?? []) if (seq > highest) highest = seq;
		}
		return highest;
	}

	/** Record delivery: append one ack event and refresh the cursor cache. */
	ack(agent: string, seqs: number[]): void {
		if (seqs.length === 0) return;
		this.append({ t: "ack", from: agent, seqs });
		const highest = seqs.reduce((max, seq) => (seq > max ? seq : max), this.cursor(agent));
		this.writeCursorCache(agent, highest);
	}

	private writeCursorCache(agent: string, seq: number): void {
		mkdirSync(this.cursorDir, { recursive: true });
		const file = this.cursorFile(agent);
		const temp = `${file}.${process.pid}.tmp`;
		writeFileSync(temp, JSON.stringify({ seq, at: Date.now() }), { encoding: "utf8", mode: 0o600 });
		renameSync(temp, file);
	}

	/** Mail and posts this agent has not acknowledged yet, oldest first. */
	unread(agent: string, boards: string[] = []): JournalEvent[] {
		return this.read({ since: this.cursor(agent), to: agent, boards, kinds: ["mail", "post"] });
	}
}

function countNonEmptyLines(raw: string): number {
	let count = 0;
	for (const line of raw.split("\n")) {
		if (line.trim() !== "") count += 1;
	}
	return count;
}

export function openJournal(root: string): Journal {
	return new Journal(root);
}
