/**
 * Memory store: reads/writes notes (one Markdown file each) in memoryDir,
 * keyword search over them, and the raw-session archive copy.
 */
import { copyFile, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { getConfig } from "./config.ts";

export const KINDS = ["concept", "insight", "question", "preference", "fact", "howto"] as const;
export type Kind = (typeof KINDS)[number];

/**
 * A memory note. On disk it is `<memoryDir>/<id>.md`: frontmatter, then the Markdown body.
 * Example file (illustrative values):
 *
 * ```markdown
 * ---
 * id: 2026-12-17-why-tcp-uses-a-3-way-handshake
 * title: Why TCP uses a 3-way handshake
 * kind: concept
 * tags: networking, tcp
 * created: 2026-12-17T20:39:36.217Z
 * updated: 2026-12-17T20:39:36.217Z
 * sources: 01a285bb-2db7-76b2-9074-5fddd6b6ddb2
 * ---
 *
 * TCP opens a connection with SYN → SYN-ACK → ACK…
 * ```
 *
 * See parseNote / serializeNote below.
 */
export interface Note {
	/** `<YYYY-MM-DD>-<slug of title>`, plus `-2`, `-3`… on collision. Also the file name. */
	id: string;
	title: string;
	/** One of KINDS. */
	kind: string;
	/** Lowercase, free-form. Stored comma-separated. */
	tags: string[];
	/** ISO timestamp. */
	created: string;
	/** ISO timestamp; bumped when a later distill appends to the note. */
	updated: string;
	/** pi session ids the note came from. Stored comma-separated. */
	sources: string[];
	/** Self-contained Markdown; later updates are appended under `### Update <date>`. */
	body: string;
}

export const memoryDir = () => getConfig().memoryDir;
export const sessionsDir = () => getConfig().sessionsDir;

export function slugify(text: string): string {
	return (
		text
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 60) || "note"
	);
}

const list = (v: string | undefined) =>
	(v ?? "")
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);

function parseNote(raw: string, fallbackId: string): Note {
	const m = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
	const meta: Record<string, string> = {};
	let body = raw;
	if (m) {
		body = m[2];
		for (const line of m[1].split("\n")) {
			const i = line.indexOf(":");
			if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
		}
	}
	return {
		id: meta.id || fallbackId,
		title: meta.title || fallbackId,
		kind: meta.kind || "insight",
		tags: list(meta.tags),
		created: meta.created || "",
		updated: meta.updated || meta.created || "",
		sources: list(meta.sources),
		body: body.trim(),
	};
}

function serializeNote(n: Note): string {
	const oneLine = (s: string) => s.replace(/\n/g, " ");
	return [
		"---",
		`id: ${n.id}`,
		`title: ${oneLine(n.title)}`,
		`kind: ${n.kind}`,
		`tags: ${n.tags.join(", ")}`,
		`created: ${n.created}`,
		`updated: ${n.updated}`,
		`sources: ${n.sources.join(", ")}`,
		"---",
		"",
		n.body.trim(),
		"",
	].join("\n");
}

export async function loadNotes(): Promise<Note[]> {
	const dir = memoryDir();
	let files: string[] = [];
	try {
		files = (await readdir(dir)).filter((f) => f.endsWith(".md"));
	} catch {
		return [];
	}
	const notes = await Promise.all(
		files.map(async (f) => parseNote(await readFile(join(dir, f), "utf8"), basename(f, ".md"))),
	);
	return notes.sort((a, b) => b.updated.localeCompare(a.updated));
}

export async function getNote(id: string): Promise<Note | undefined> {
	if (!/^[\w.-]+$/.test(id)) return undefined; // no path traversal
	try {
		return parseNote(await readFile(join(memoryDir(), `${id}.md`), "utf8"), id);
	} catch {
		return (await loadNotes()).find((n) => n.id === id);
	}
}

export interface NoteInput {
	title: string;
	body: string;
	kind?: string;
	tags?: string[];
	source?: string;
}

/** Create a new note. Returns the saved note. */
export async function createNote(input: NoteInput): Promise<Note> {
	await mkdir(memoryDir(), { recursive: true });
	const now = new Date().toISOString();
	const base = `${now.slice(0, 10)}-${slugify(input.title)}`;
	let id = base;
	for (let i = 2; await exists(join(memoryDir(), `${id}.md`)); i++) id = `${base}-${i}`;
	const note: Note = {
		id,
		title: input.title.trim(),
		kind: input.kind || "insight",
		tags: (input.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean),
		created: now,
		updated: now,
		sources: input.source ? [input.source] : [],
		body: input.body,
	};
	await writeFile(join(memoryDir(), `${id}.md`), serializeNote(note), "utf8");
	return note;
}

/** Append to an existing note (consolidation). */
export async function appendToNote(id: string, input: NoteInput): Promise<Note | undefined> {
	const note = await getNote(id);
	if (!note) return undefined;
	const now = new Date().toISOString();
	note.body = `${note.body}\n\n### Update ${now.slice(0, 10)}\n\n${input.body.trim()}`;
	note.updated = now;
	for (const t of input.tags ?? []) {
		const tag = t.trim().toLowerCase();
		if (tag && !note.tags.includes(tag)) note.tags.push(tag);
	}
	if (input.source && !note.sources.includes(input.source)) note.sources.push(input.source);
	await writeFile(join(memoryDir(), `${note.id}.md`), serializeNote(note), "utf8");
	return note;
}

export interface SearchHit {
	note: Note;
	score: number;
	snippet: string;
}

/** Simple keyword scoring: title x3, tags x2, body x1. Good enough until there are thousands of notes. */
export async function searchNotes(query: string, limit = 8): Promise<SearchHit[]> {
	const terms = query
		.toLowerCase()
		.split(/[^\p{L}\p{N}]+/u)
		.filter((t) => t.length > 1);
	if (terms.length === 0) return [];
	const hits: SearchHit[] = [];
	for (const note of await loadNotes()) {
		const title = note.title.toLowerCase();
		const tags = note.tags.join(" ");
		const body = note.body.toLowerCase();
		let score = 0;
		for (const t of terms) {
			if (title.includes(t)) score += 3;
			if (tags.includes(t)) score += 2;
			if (body.includes(t)) score += 1;
		}
		if (score === 0) continue;
		const idx = Math.max(0, ...terms.map((t) => body.indexOf(t)));
		const snippet = note.body.slice(Math.max(0, idx - 80), idx + 160).replace(/\s+/g, " ");
		hits.push({ note, score, snippet });
	}
	return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}

/** Copy a pi session JSONL into <sessionsDir> (overwrites with latest). */
export async function archiveSession(sessionFile: string | undefined): Promise<string | undefined> {
	if (!sessionFile || !(await exists(sessionFile))) return undefined;
	await mkdir(sessionsDir(), { recursive: true });
	const dest = join(sessionsDir(), basename(sessionFile));
	await copyFile(sessionFile, dest);
	return dest;
}

async function exists(p: string): Promise<boolean> {
	try {
		await stat(p);
		return true;
	} catch {
		return false;
	}
}
