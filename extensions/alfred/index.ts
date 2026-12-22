/**
 * Alfred — personal learning layer for pi.
 *
 * 1. Raw sessions:  pi already writes every session to ~/.pi/agent/sessions.
 *                   Alfred also mirrors each session JSONL into <sessionsDir>
 * 2. Distill:       /alfred distill [focus]  → model extracts durable notes from the conversation
 *                   (only the part not yet distilled), you review/edit them, they are saved
 *                   as Markdown files in <memoryDir>.
 * 3. Recall:        OFF by default. /alfred recall [topic] turns it on for the current session with
 *                   progressive exposure: overview → titles/snippets → full notes (memory_read).
 *
 * Commands: /alfred <recall [topic] | distill [focus] | remember [hint] | memory [query] | config | help>
 * Storage locations and options: see config.ts (flags, env, .pi/alfred.json, ~/.config/alfred/config.json)
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { type Message, uuidv7 } from "@earendil-works/pi-ai";
import {
	BorderedLoader,
	CONFIG_DIR_NAME,
	convertToLlm,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	type SessionEntry,
	serializeConversation,
} from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { Type } from "typebox";
import { completeTopic, invalidateCompletionCache } from "./complete.ts";
import { getConfig, globalConfigPath, resolveConfig, setConfig } from "./config.ts";
import {
	appendToNote,
	archiveSession,
	createNote,
	getNote,
	KINDS,
	loadNotes,
	memoryDir,
	type NoteInput,
	searchNotes,
} from "./store.ts";

const DISTILL_MARKER = "alfred-distill";
const RECALL_STATE = "alfred-recall-state";
const MAX_TRANSCRIPT_CHARS = 200_000;

const DISTILL_PROMPT = `You are the memory curator of a personal learning system. You read a conversation between the user and an AI assistant and extract knowledge worth remembering for months.

Extract only durable, reusable items:
- concept: an idea/mechanism the user learned or clarified (explain it so it stands alone)
- insight: a non-obvious conclusion, decision, or "aha" with its reasoning
- question: an open question the user still wants to explore
- preference: how the user likes to learn/work, or opinions they hold
- fact: a specific fact about the user's world (projects, tools, setup)
- howto: a procedure or recipe that worked

Rules:
- Skip chit-chat, transient debugging noise, and anything only meaningful inside this chat.
- Each body must be self-contained Markdown (assume the reader has no access to the conversation). Include examples, code, or sources when they matter. Be concise.
- Prefer few high-quality notes over many shallow ones. Returning [] is fine.
- If an item extends an existing note from the index, set "update" to that note's id instead of creating a duplicate.

Output ONLY a JSON array, no prose, no code fence:
[{"title": "...", "kind": "concept|insight|question|preference|fact|howto", "tags": ["..."], "body": "...", "update": "<existing-id or omit>"}]`;

interface DraftNote extends NoteInput {
	update?: string;
}

function entryToMessage(entry: SessionEntry): AgentMessage | undefined {
	if (entry.type === "message") return entry.message.role === "system" ? undefined : entry.message;
	if (entry.type === "compaction") {
		return {
			role: "compactionSummary",
			summary: entry.summary,
			tokensBefore: entry.tokensBefore,
			timestamp: new Date(entry.timestamp).getTime(),
		} as AgentMessage;
	}
	return undefined;
}

/** Branch entries after the last /alfred distill marker (so repeated distills don't duplicate). */
function undistilledEntries(branch: SessionEntry[]): SessionEntry[] {
	for (let i = branch.length - 1; i >= 0; i--) {
		const e = branch[i];
		if (e.type === "custom" && e.customType === DISTILL_MARKER) return branch.slice(i + 1);
	}
	return branch;
}

function parseDrafts(text: string): DraftNote[] {
	const start = text.indexOf("[");
	const end = text.lastIndexOf("]");
	if (start < 0 || end < start) throw new Error("No JSON array found");
	const arr = JSON.parse(text.slice(start, end + 1));
	if (!Array.isArray(arr)) throw new Error("Expected a JSON array");
	return arr
		.filter((n) => n && typeof n.title === "string" && typeof n.body === "string")
		.map((n) => ({
			title: n.title,
			body: n.body,
			kind: KINDS.includes(n.kind) ? n.kind : "insight",
			tags: Array.isArray(n.tags) ? n.tags.map(String) : [],
			update: typeof n.update === "string" && n.update ? n.update : undefined,
		}));
}

async function memoryIndex(limit: number): Promise<string> {
	const notes = await loadNotes();
	if (notes.length === 0) return "";
	const lines = notes
		.slice(0, limit)
		.map((n) => `- [${n.id}] (${n.kind}) ${n.title}${n.tags.length ? ` #${n.tags.join(" #")}` : ""}`);
	const more = notes.length > limit ? `\n(${notes.length - limit} older notes not listed — use memory_search)` : "";
	return lines.join("\n") + more;
}

function pickModel(ctx: ExtensionContext) {
	const spec = getConfig().distillModel;
	if (spec?.includes("/")) {
		const [provider, ...rest] = spec.split("/");
		const m = ctx.modelRegistry.find(provider, rest.join("/"));
		if (m) return m;
		ctx.ui.notify(`distillModel ${spec} not found, using current model`, "warning");
	}
	return ctx.model;
}

/** Show info in the TUI, or print it in print/json mode where notify is a no-op. */
function say(ctx: ExtensionContext, text: string) {
	if (ctx.hasUI) ctx.ui.notify(text, "info");
	else console.log(text);
}

async function saveDrafts(drafts: DraftNote[], source: string): Promise<string[]> {
	const saved: string[] = [];
	for (const d of drafts) {
		const input = { ...d, source };
		const note = (d.update && (await appendToNote(d.update, input))) || (await createNote(input));
		saved.push(note.id);
	}
	return saved;
}

export default function alfred(pi: ExtensionAPI) {
	// ---------- 0. Configuration ----------
	pi.registerFlag("alfred-home", { description: "Alfred storage root (memory/ and sessions/)", type: "string" });
	pi.registerFlag("alfred-memory-dir", { description: "Alfred memory notes directory", type: "string" });
	pi.registerFlag("alfred-sessions-dir", { description: "Alfred raw session archive directory", type: "string" });

	// All commands live under /alfred <sub> [args]; see the router at the bottom.
	interface Sub {
		description: string;
		usage?: string;
		/** Complete the argument text with existing tags and note titles. */
		completeTopics?: boolean;
		handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> | void;
	}
	const subs = new Map<string, Sub>();
	const sub = (name: string, def: Sub) => void subs.set(name, def);

	const loadConfig = (ctx: ExtensionContext) => {
		const flag = (name: string) => {
			const v = pi.getFlag(name);
			return typeof v === "string" && v ? v : undefined;
		};
		setConfig(
			resolveConfig({
				flags: {
					home: flag("alfred-home"),
					memoryDir: flag("alfred-memory-dir"),
					sessionsDir: flag("alfred-sessions-dir"),
				},
				projectConfigPath: ctx.isProjectTrusted() ? join(ctx.cwd, CONFIG_DIR_NAME, "alfred.json") : undefined,
				cwd: ctx.cwd,
			}),
		);
	};
	pi.on("session_start", async (_e, ctx) => loadConfig(ctx));

	sub("config", {
		usage: "",
		description: "Show where Alfred stores memory and sessions (and why)",
		handler: async (_args, ctx) => {
			loadConfig(ctx); // pick up config file edits without /reload
			const c = getConfig();
			const s = c.sources;
			say(
				ctx,
				[
					`home:         ${c.home}  [${s.home}]`,
					`memoryDir:    ${c.memoryDir}  [${s.memoryDir}]`,
					`sessionsDir:  ${c.sessionsDir}  [${s.sessionsDir}]`,
					`distillModel: ${c.distillModel ?? "(current model)"}  [${s.distillModel ?? "default"}]`,
					`global config: ${globalConfigPath()}`,
				].join("\n"),
			);
		},
	});

	// ---------- 1. Raw session archive ----------
	const archive = async (ctx: ExtensionContext) => {
		try {
			await archiveSession(ctx.sessionManager.getSessionFile());
		} catch (err) {
			console.error("[alfred] archive failed:", err);
		}
	};
	pi.on("agent_settled", async (_e, ctx) => archive(ctx));
	pi.on("session_shutdown", async (_e, ctx) => archive(ctx));

	// ---------- 3. Recall: opt-in, progressive ----------
	// Off by default: no memory tools, nothing in the prompt. /alfred recall turns it on for this
	// session (persisted as a branch entry so /resume and /tree restore it). Exposure levels:
	//   L0 overview (counts, kinds, tags)  → /alfred recall
	//   L1 titles + snippets               → /alfred recall <topic>, memory_search
	//   L2 full notes                      → memory_read, only for notes the model picks
	const RECALL_TOOLS = ["memory_search", "memory_read"];
	let recallOn = false;

	// Once on, recall stays on for the rest of the session (there is no off switch).
	const enableRecall = () => {
		recallOn = true;
		pi.setActiveTools([...new Set([...pi.getActiveTools(), ...RECALL_TOOLS])]);
	};
	const restoreRecall = (ctx: ExtensionContext) => {
		recallOn = ctx.sessionManager
			.getBranch()
			.some((e) => e.type === "custom" && e.customType === RECALL_STATE);
		if (recallOn) enableRecall();
		else pi.setActiveTools(pi.getActiveTools().filter((t) => !RECALL_TOOLS.includes(t)));
	};
	pi.on("session_start", async (_e, ctx) => restoreRecall(ctx));
	pi.on("session_tree", async (_e, ctx) => restoreRecall(ctx));

	pi.on("before_agent_start", async (event) => {
		const sections = event.systemPromptOptions.sections;
		if (!recallOn) {
			delete sections.alfred_memory; // e.g. /tree back to a point before /alfred recall
			return;
		}
		sections.alfred_memory = [
			"The user turned on long-term memory (notes distilled from their past sessions) for this session.",
			"Expose it progressively: memory_search returns titles and snippets only; call memory_read just for the few notes that matter right now.",
			"Do not bulk-load notes. When you use memory, say which note it came from and connect new material to what the user already knows.",
		].join("\n");
	});

	sub("recall", {
		completeTopics: true,
		usage: "[topic]",
		description: "Turn on memory for this session (optionally show notes on a topic)",
		handler: async (args, ctx) => {
			const arg = args.trim();
			if (!recallOn) {
				enableRecall();
				pi.appendEntry(RECALL_STATE, { on: true });
			}
			const notes = await loadNotes();
			let content: string;
			if (!arg) {
				const kinds = new Map<string, number>();
				const tags = new Map<string, number>();
				for (const n of notes) {
					kinds.set(n.kind, (kinds.get(n.kind) ?? 0) + 1);
					for (const t of n.tags) tags.set(t, (tags.get(t) ?? 0) + 1);
				}
				const top = [...tags].sort((a, b) => b[1] - a[1]).slice(0, 30);
				content = [
					`Memory overview: ${notes.length} notes.`,
					`Kinds: ${[...kinds].map(([k, c]) => `${k} ${c}`).join(", ") || "none"}`,
					`Top tags: ${top.map(([t, c]) => `${t}(${c})`).join(" ") || "none"}`,
					"Use memory_search to look up a topic when it becomes relevant.",
				].join("\n");
			} else {
				const hits = await searchNotes(arg, 8);
				content = hits.length
					? [
							`Memory notes related to "${arg}" (titles and snippets only; memory_read for details):`,
							...hits.map((h) => `- [${h.note.id}] (${h.note.kind}) ${h.note.title}\n  …${h.snippet}…`),
						].join("\n")
					: `No memory notes match "${arg}". memory_search can try other keywords.`;
			}
			pi.sendMessage({ customType: "alfred-recall", content, display: true });
			if (!ctx.hasUI) console.log(content);
		},
	});

	pi.registerTool({
		name: "memory_search",
		label: "Memory Search",
		description: "Keyword search over the user's long-term memory notes. Returns titles and snippets, not full notes.",
		promptSnippet: "Search long-term memory notes (titles and snippets)",
		defaultActive: false,
		parameters: Type.Object({
			query: Type.String({ description: "Keywords" }),
			limit: Type.Optional(Type.Number({ description: "Max results (default 8)" })),
		}),
		async execute(_id, params) {
			const hits = await searchNotes(params.query, params.limit ?? 8);
			const text = hits.length
				? hits.map((h) => `[${h.note.id}] (${h.note.kind}) ${h.note.title}\n  …${h.snippet}…`).join("\n\n")
				: "No matching notes.";
			return { content: [{ type: "text", text }], details: { ids: hits.map((h) => h.note.id) } };
		},
	});

	pi.registerTool({
		name: "memory_read",
		label: "Memory Read",
		description: "Read full long-term memory notes by id. Read only the notes relevant to the current question.",
		promptSnippet: "Read full memory notes by id",
		defaultActive: false,
		parameters: Type.Object({ ids: Type.Array(Type.String()) }),
		async execute(_id, params) {
			const parts: string[] = [];
			for (const id of params.ids) {
				const n = await getNote(id);
				parts.push(
					n
						? `# ${n.title}\nid: ${n.id} | kind: ${n.kind} | tags: ${n.tags.join(", ")} | updated: ${n.updated}\nsources: ${n.sources.join(", ")}\n\n${n.body}`
						: `# ${id}\n(not found)`,
				);
			}
			return { content: [{ type: "text", text: parts.join("\n\n---\n\n") }], details: {} };
		},
	});

	// ---------- 2. Distill ----------
	interface DistillOptions {
		/** Entries to read; defaults to everything since the last /alfred distill marker. */
		entries: SessionEntry[];
		focus?: string;
		/** /alfred remember: exactly one note, about `focus` (a hint) or else the latest exchange. */
		single?: boolean;
		/** Write a distill marker afterwards (only distill does). */
		mark: boolean;
	}

	const distill = async (ctx: ExtensionContext, opts: DistillOptions) => {
		const model = pickModel(ctx);
		if (!model) return ctx.ui.notify("No model selected", "error");

		const messages = opts.entries.map(entryToMessage).filter((m): m is AgentMessage => !!m);
		if (!opts.single && !messages.some((m) => m.role === "user")) {
			return say(ctx, "Nothing new to distill since the last /alfred distill");
		}

		let transcript = serializeConversation(convertToLlm(messages)) || "(no conversation yet)";
		if (transcript.length > MAX_TRANSCRIPT_CHARS) {
			transcript = `[…earlier part truncated…]\n${transcript.slice(-MAX_TRANSCRIPT_CHARS)}`;
		}
		const index = (await memoryIndex(500)) || "(empty)";
		const focus = opts.focus?.trim();
		const task = opts.single
			? focus
				? `\n\n## Task\nCreate exactly ONE note (an array with one item) capturing what the user asked to remember: "${focus}". The request may be vague or refer back ("that", "the second point", "the trick you showed"); resolve it from the conversation, usually the most recent exchange. Use the rest of the conversation only as context to make the note self-contained and accurate.`
				: `\n\n## Task\nCreate exactly ONE note (an array with one item) capturing the key takeaway of the MOST RECENT exchange (the last user question and the assistant's answer). Use earlier conversation only as context to make the note self-contained and accurate.`
			: focus
				? `\n\n## User's focus for this distillation\n${focus}`
				: "";
		const userText = `## Existing memory index\n${index}\n\n## Conversation\n${transcript}${task}`;

		const run = async (signal?: AbortSignal) => {
			const res = await ctx.modelRegistry.complete(
				model,
				{
					systemPrompt: DISTILL_PROMPT,
					messages: [{ role: "user", content: [{ type: "text", text: userText }], timestamp: Date.now() } as Message],
				},
				{ signal, cacheRetention: "none", sessionId: uuidv7(), maxTokens: 8192 },
			);
			if (res.stopReason === "aborted") return null;
			if (res.stopReason === "error") throw new Error(res.errorMessage ?? "model error");
			return res.content
				.filter((c): c is { type: "text"; text: string } => c.type === "text")
				.map((c) => c.text)
				.join("\n");
		};

		let raw: string | null;
		try {
			raw =
				ctx.mode === "tui"
					? await ctx.ui.custom<string | null>((tui, theme, _kb, done) => {
							const loader = new BorderedLoader(tui, theme, `Distilling with ${model.id}…`);
							loader.onAbort = () => done(null);
							run(loader.signal).then(done, (err) => {
								ctx.ui.notify(`Distill failed: ${err.message}`, "error");
								done(null);
							});
							return loader;
						})
					: await run();
		} catch (err) {
			return ctx.ui.notify(`Distill failed: ${(err as Error).message}`, "error");
		}
		if (raw == null) return say(ctx, "Distill cancelled");

		let drafts: DraftNote[];
		try {
			drafts = parseDrafts(raw);
		} catch (err) {
			return ctx.ui.notify(`Could not parse distill output: ${(err as Error).message}`, "error");
		}
		if (drafts.length === 0) {
			if (opts.mark) pi.appendEntry(DISTILL_MARKER, { noteIds: [], at: new Date().toISOString() });
			return say(ctx, "Nothing worth remembering found");
		}

		// Review step: edit/delete notes in the JSON before saving.
		if (ctx.hasUI) {
			for (;;) {
				const edited = await ctx.ui.editor(
					`Review ${drafts.length} memory note(s) — edit or delete entries, save to keep`,
					JSON.stringify(drafts, null, 2),
				);
				if (edited === undefined) return say(ctx, "Discarded");
				try {
					drafts = parseDrafts(edited);
					break;
				} catch (err) {
					ctx.ui.notify(`Invalid JSON: ${(err as Error).message}`, "error");
				}
			}
		}

		const ids = await saveDrafts(drafts, ctx.sessionManager.getSessionId());
		invalidateCompletionCache();
		if (opts.mark) pi.appendEntry(DISTILL_MARKER, { noteIds: ids, at: new Date().toISOString() });
		await archive(ctx);
		say(ctx, `Saved ${ids.length} note(s) to ${memoryDir()}:\n${ids.join("\n")}`);
	};

	sub("distill", {
		usage: "[focus]",
		description: "Distill this conversation into long-term memory notes (review before saving)",
		handler: async (args, ctx) =>
			distill(ctx, { entries: undistilledEntries(ctx.sessionManager.getBranch()), focus: args, mark: true }),
	});

	sub("remember", {
		completeTopics: true,
		usage: "[hint]",
		description: "Save the latest takeaway as one note (optional hint, e.g. \"that trick\")",
		handler: async (args, ctx) => {
			const branch = ctx.sessionManager.getBranch();
			if (!args.trim() && !branch.some((e) => e.type === "message" && e.message.role === "assistant")) {
				return say(ctx, "Nothing to remember yet. Have a conversation first, or give a hint.");
			}
			// Recent context only: enough to make the note self-contained.
			await distill(ctx, { entries: branch.slice(-30), focus: args, single: true, mark: false });
		},
	});

	sub("memory", {
		completeTopics: true,
		usage: "[query]",
		description: "Browse or search notes yourself (nothing is sent to the model)",
		handler: async (args, ctx) => {
			const q = args.trim();
			const lines = q
				? (await searchNotes(q, 20)).map((h) => `[${h.note.id}] ${h.note.title}`)
				: (await loadNotes()).slice(0, 30).map((n) => `[${n.id}] (${n.kind}) ${n.title}`);
			say(ctx, lines.length ? lines.join("\n") : "No notes.");
		},
	});

	// ---------- /alfred router ----------
	const ORDER = ["recall", "distill", "remember", "memory", "config"];
	const ordered = () => [...subs].sort(([a], [b]) => ORDER.indexOf(a) - ORDER.indexOf(b));
	const help = () =>
		[
			"Alfred commands:",
			...ordered().map(([n, d]) => `  /alfred ${n}${d.usage ? ` ${d.usage}` : ""}  — ${d.description}`),
		].join("\n");

	pi.registerCommand("alfred", {
		description: `Alfred learning memory: ${ORDER.join(" | ")}`,
		getArgumentCompletions: async (prefix) => {
			// After "<sub> ": complete topics for subcommands that take one.
			const space = prefix.indexOf(" ");
			if (space >= 0) {
				const name = prefix.slice(0, space);
				return subs.get(name)?.completeTopics ? completeTopic(name, prefix.slice(space + 1)) : null;
			}
			const items = ordered()
				.filter(([n]) => n.startsWith(prefix))
				.map(([n, d]) => ({ value: `${n} `, label: n, description: d.description }));
			return items.length ? items : null;
		},
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			let [name, ...rest] = trimmed.split(/\s+/);
			if (!name) {
				if (ctx.mode !== "tui") return say(ctx, help());
				const labels = ordered().map(([n, d]) => `${n} — ${d.description}`);
				const choice = await ctx.ui.select("Alfred", labels);
				if (!choice) return;
				name = choice.split(" — ")[0];
			}
			const target = subs.get(name);
			if (!target) {
				if (name !== "help") ctx.ui.notify(`Unknown subcommand "${name}"`, "error");
				return say(ctx, help());
			}
			await target.handler(rest.join(" "), ctx);
		},
	});
}
