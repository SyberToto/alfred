/**
 * Argument completion for `/alfred <sub> <text>`: suggests existing tags and note titles,
 * so topics/hints can be picked instead of typed (no typos).
 */
import { loadNotes, type Note } from "./store.ts";

export interface Completion {
	value: string;
	label: string;
	description?: string;
}

// Completion runs on every keystroke; re-read the notes folder at most every few seconds.
const CACHE_MS = 3000;
let cache: { at: number; notes: Note[] } | undefined;

async function cachedNotes(): Promise<Note[]> {
	if (!cache || Date.now() - cache.at > CACHE_MS) cache = { at: Date.now(), notes: await loadNotes() };
	return cache.notes;
}

/** Call after saving notes so new tags/titles show up immediately. */
export function invalidateCompletionCache() {
	cache = undefined;
}

/**
 * Score how well `query` matches `candidate` (0 = no match).
 * Each query word must be a prefix of a candidate word, or a substring of the candidate.
 */
export function matchScore(candidate: string, query: string): number {
	const words = query.toLowerCase().split(/\s+/).filter(Boolean);
	if (words.length === 0) return 1;
	const cand = candidate.toLowerCase();
	const candWords = cand.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
	let score = 0;
	for (const w of words) {
		if (candWords.some((c) => c.startsWith(w))) score += 2;
		else if (cand.includes(w)) score += 1;
		else return 0;
	}
	return score;
}

/**
 * Suggestions for the text after `/alfred <sub> `. Every `value` includes `<sub> `,
 * because pi replaces the whole argument text with the chosen value.
 */
export async function completeTopic(sub: string, query: string, limit = 20): Promise<Completion[] | null> {
	const notes = await cachedNotes();
	if (notes.length === 0) return null;

	const tagCounts = new Map<string, number>();
	for (const n of notes) for (const t of n.tags) tagCounts.set(t, (tagCounts.get(t) ?? 0) + 1);

	const ranked: Array<Completion & { score: number; weight: number }> = [];
	for (const [tag, count] of tagCounts) {
		const score = matchScore(tag, query);
		if (score) ranked.push({ value: `${sub} ${tag}`, label: tag, description: `tag · ${count} note${count === 1 ? "" : "s"}`, score, weight: count });
	}
	for (const n of notes) {
		const score = matchScore(n.title, query);
		if (score) ranked.push({ value: `${sub} ${n.title}`, label: n.title, description: `${n.kind} · ${n.updated.slice(0, 10)}`, score, weight: 0 });
	}
	if (ranked.length === 0) return null;

	// Best match first; among equals, tags before titles, and popular tags first.
	ranked.sort((a, b) => b.score - a.score || b.weight - a.weight || a.label.localeCompare(b.label));
	return ranked.slice(0, limit).map(({ value, label, description }) => ({ value, label, description }));
}
