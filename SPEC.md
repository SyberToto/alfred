# Alfred: Spec

> Living spec for Alfred. Update it at the end of every working session: decisions, current state, open questions.
> Last updated: 2026-12-22 (session 1: initial build through the v0.1.0 release)

## 1. Goal

A personal learning system built on [pi](https://pi.dev):

1. **Talk freely** with pi about anything I'm learning or working on.
2. **Keep raw sessions** reliably, so no conversation is lost.
3. **Distill** conversations into long-term memory: durable, self-contained knowledge.
4. **Recall, on request**: when I ask, the current session brings up relevant past knowledge step by step and builds on it. Memory is never loaded automatically into learning or normal pi sessions.

## 2. Architecture

Alfred is a **pi extension** that pi loads at startup. Pi compiles the TypeScript itself, so there's no build step. The repo is a pi package (`package.json` → `pi.extensions`).

```
 talk with pi ──► raw session (JSONL) ──/alfred distill──► memory notes (Markdown)
      ▲                                                   │
      └──────── /alfred recall (opt-in, progressive) ◄─────────────┘
```

| File | Responsibility |
|---|---|
| `extensions/alfred/index.ts` | Hooks, commands and tools (the pi integration) |
| `extensions/alfred/store.ts` | Note read/write/search, session archive copy |
| `extensions/alfred/complete.ts` | Argument completion: existing tags and note titles |
| `extensions/alfred/config.ts` | Path/option resolution (flags → env → project → global → defaults) |
| `package.json` | Pi package manifest (version is the release version) |
| `CHANGELOG.md` | Release notes; pi shows new entries after a package update |
| `README.md` | User-facing usage docs |
| `SPEC.md` | This file |

### 2.1 Raw sessions
- Pi itself writes every session as append-only JSONL to `~/.pi/agent/sessions/`. Alfred doesn't change that.
- Alfred **copies** the session file to `<sessionsDir>` on `agent_settled` (after each run) and on `session_shutdown`. The latest copy overwrites the previous one. That's safe because the file only grows.
- Purpose: the copy survives deleting the session in `/resume` and keeps all raw sessions in one place.

### 2.2 Distill (`/alfred distill [focus]`)
1. Take the **active branch** (`sessionManager.getBranch()`). Abandoned `/tree` branches are ignored.
2. Keep only entries **after the last `alfred-distill` marker**, so repeated distills don't duplicate notes. The marker is a custom session entry the model never sees.
3. Serialize with pi's `convertToLlm` + `serializeConversation`. Compaction summaries are included. The transcript is capped at the last ~200k chars.
4. Run a **separate one-off model call** (`modelRegistry.complete`) with:
   - a curator prompt that extracts only durable items, in six kinds, as a JSON array,
   - the **existing note list**, so the model can return `update: <id>` instead of a duplicate,
   - the transcript and an optional focus.
5. **Review step** (TUI only): the draft JSON opens in an editor. Edit or delete notes; cancel discards everything.
6. Save: new notes are created, or text is appended to an existing note under `### Update <date>`. Then a marker is written.

### 2.3 Recall (opt-in, progressive)
- **Off by default.** With recall off, no memory tools are active (`defaultActive: false`) and nothing about memory is in the system prompt. Normal pi sessions are unaffected.
- **`/alfred recall` turns it on for the current session**, and it stays on. There is no off switch, by design (D17). The first `/alfred recall` writes an `alfred-recall-state` custom entry on the branch. On `session_start` and `session_tree`, recall is on if that entry is on the active branch, so `/resume` keeps it on and `/tree` back to before the first `/alfred recall` turns it off.
- **Progressive exposure levels:**

| Level | Model sees | Trigger |
|---|---|---|
| 0 | nothing | default |
| 1 | overview: note count, kinds, top 30 tags | `/alfred recall` |
| 2 | titles + snippets of matches | `/alfred recall <topic>`, `memory_search` |
| 3 | full note bodies, only for notes the model chose | `memory_read` |

- `/alfred recall` output is injected as a visible custom message (`alfred-recall`), so it becomes part of the conversation context.
- While recall is on, a short `alfred_memory` system-prompt section tells the model to expose memory progressively: search, then read only the few notes that matter, never bulk-load, and cite which note it used. The section is removed when recall is off. It contains no note titles.
- **Tools** (active only while recall is on):
  - `memory_search`: keyword scoring (title ×3, tag ×2, body ×1); returns titles and snippets only
  - `memory_read`: full notes by id
- Writing to memory is never a model tool. It only happens through `/alfred distill` and `/alfred remember`.

### 2.4 Commands
All commands are subcommands of **`/alfred`**: one registered pi command with a small router (D18).

| Command | Purpose |
|---|---|
| `/alfred recall [topic]` | Turn memory on for this session (overview, or topic matches); it stays on |
| `/alfred distill [focus]` | Distill the new part of the conversation into notes (with review) |
| `/alfred remember [hint]` | Exactly one note: about the hint if given (vague references like "that" are resolved from context), otherwise the key takeaway of the most recent exchange. Last 30 branch entries as context, same review step, no distill marker. Refuses with no hint and no assistant reply yet. |
| `/alfred memory [query]` | Browse or search notes yourself; nothing is sent to the model |
| `/alfred config` | Show resolved paths/options and where each came from. Re-reads config without `/reload`. |
| `/alfred` / `/alfred help` | TUI: pick a subcommand from a list. Print mode: help text. Unknown subcommands show an error and the help. |

- Subcommand names tab-complete with descriptions (`getArgumentCompletions`).
- **Topic completion** (D20): after `recall `, `remember ` and `memory `, suggestions are existing **tags** (with note counts) and **note titles** (with kind and date).
  - Matching: every typed word must be a prefix of a word in the candidate (scores higher) or a substring of it. Best match first; tags before titles; then by tag popularity.
  - Up to 20 suggestions. Picking one replaces the text after the subcommand.
  - Notes are re-read at most every 3s (completion runs on each keystroke). Saving notes clears the cache.
  - Free text still works; completion only offers choices.
- In print/JSON mode, command output goes to stdout, because `ctx.ui.notify` prints nothing there.

## 3. Data model

One Markdown file per note in `<memoryDir>`:

```markdown
---
id: 2026-12-17-why-tcp-uses-a-3-way-handshake-instead-of-2-way
title: Why TCP uses a 3-way handshake instead of 2-way
kind: concept            # concept | insight | question | preference | fact | howto
tags: networking, tcp
created: <ISO>
updated: <ISO>
sources: <session-id>, … # sessions that contributed; trace back to the raw JSONL
---
Self-contained Markdown body…

### Update <date>
Appended content from later distills…
```

- id = `<date>-<slugified title>`, with `-2`, `-3`… on collision. Ids are validated (`[\w.-]+`) to prevent path traversal.
- Organization today: **flat**. Kind (fixed list) and tags (free-form) describe meaning; time and source are metadata.

## 4. Configuration

Each setting is resolved separately. The first source that defines it wins:

1. CLI flags: `--alfred-home`, `--alfred-memory-dir`, `--alfred-sessions-dir`
2. Env: `ALFRED_HOME`, `ALFRED_MEMORY_DIR`, `ALFRED_SESSIONS_DIR`, `ALFRED_DISTILL_MODEL`
3. Project file: `<project>/.pi/alfred.json`, read only if `ctx.isProjectTrusted()`
4. Global file: `$XDG_CONFIG_HOME/alfred/config.json`
5. Defaults: `home = $XDG_CONFIG_HOME/alfred` (fallback `~/.config/alfred`), `memoryDir = <home>/memory`, `sessionsDir = <home>/sessions`, distill with the current model

Rules:
- A relative `XDG_CONFIG_HOME` is ignored, per the XDG spec.
- In config files, `~` expands to `$HOME` and relative paths resolve from the file's directory. Relative flag/env paths resolve from cwd.
- Pi's `settings.json` drops unknown keys (`pi.getSettings()` doesn't return them), so Alfred has its own config file.

## 5. Decisions log

| # | Decision | Why |
|---|---|---|
| D1 | Build as a pi extension/package, not a fork or wrapper | Pi provides events, commands, tools, session access and model calls |
| D2 | Mirror raw sessions instead of replacing pi's storage | Zero risk to pi; copy guards against deletion |
| D3 | Distill is **manual** with a **review step** | Quality control; notes are curated, not dumped |
| D4 | Incremental distill via a hidden marker entry | No duplicate notes on repeated `/alfred distill` |
| D5 | Plain Markdown + frontmatter, one file per note | Human-editable, git-friendly, no database |
| D6 | ~~Prompt gets an index of the 60 newest note titles~~, replaced by D13 | |
| D7 | Keyword search for now | Enough for small stores; embeddings later |
| D8 | Install scope is the user's choice; **global** recommended | Knowledge should be shared across all projects |
| D9 | Memory store is global, independent of extension scope | One knowledge base; separate stores via config/env |
| D10 | Storage location configurable; default `$XDG_CONFIG_HOME/alfred` (`~/.config/alfred`) | User request; honors XDG |
| D11 | Separate config file instead of pi `settings.json` | Pi strips unknown settings keys |
| D12 | If the repo holds knowledge: commit `memory/`, gitignore `sessions/` | Raw sessions are large and may contain secrets |
| D13 | Recall is **opt-in per session** (`/alfred recall`) with **progressive exposure** (overview → snippets → full notes); off by default everywhere | User request: memory must not be loaded automatically into learning or normal sessions |
| D14 | Recall state persists as a branch entry | Survives `/resume`; follows `/tree` branches |
| D15 | Removed the `memory_save` model tool; `/alfred remember` is a direct one-note distill with review | The model should never write memory on its own; a tool that's always available would leak memory into every session. Also, in print mode, starting an agent run from a command broke (stale ctx). |
| D16 | Removed the `indexLimit` setting | No title index in the prompt anymore |
| D17 | No `recall off`; recall is one-way (off by default, turn on per session) | User request: only an opt-in is needed |
| D18 | All commands grouped under `/alfred <sub>`; old top-level names (`/recall`, `/distill`, `/remember`, `/memory`, `/alfred-config`) removed | User request; one namespace, no clashes with other extensions, discoverable via picker/completion |
| D19 | `remember` takes an optional, possibly vague hint; with none, it saves the latest exchange | User feedback: having to spell out the term yourself is hard |
| D20 | Tab completion of tags and note titles for `recall`/`remember`/`memory` arguments | User request: avoid typos when naming topics |
| D21 | Release as a git-installed pi package, tagged `v<version>`; install globally pinned to the tag | Reproducible installs; `pi update` won't move a pinned ref, so upgrading is a deliberate re-install |

## 6. Status

**Done and verified** (print-mode runs against temp dirs, real data untouched):
- Session archive copy
- `/alfred distill`: creates notes; a second run is a no-op
- Recall off by default: the model has no memory tools and no knowledge of notes
- `/alfred recall`: overview injected; tools activated; state persists across `-c` resume; the model searched + read the right note
- `/alfred remember` with no hint: saved the latest exchange's takeaway (Bloom filter deletion → counting Bloom filters)
- `/alfred remember <vague hint>`: "the first thing you explained" resolved to the earlier Bloom filter explanation
- `/alfred remember` in an empty session: refuses with a clear message
- Topic completion, run through pi-tui's real `CombinedAutocompleteProvider`: suggestions for empty, partial and multi-word input; picking one produces e.g. `/alfred recall bloom-filter`; no suggestions for `config` or unmatched input
- Each config source: defaults, `XDG_CONFIG_HOME`, global file, project file, env, flags
- Custom `memoryDir`/`sessionsDir` end to end

**Not yet verified**:
- The interactive review editor in the TUI

**Released**: v0.1.0, tagged and pushed to `github.com/SyberToto/alfred`, installed globally from git (`git:github.com/SyberToto/alfred@v0.1.0`). See CHANGELOG.md.

**Not yet decided or done**:
- `.gitignore` excludes `sessions/`, but no `memory/` lives in this repo yet (see D12). The real store is `~/.config/alfred`.

## 7. Known limitations

1. No structure above notes (no topics/hierarchy)
2. No links between notes
3. Tags drift (`tcp` vs `TCP-IP` vs `networking`)
4. Recall depends on the model choosing good search keywords. With recall on, nothing lists all notes up front (by design).
5. Keyword search misses synonyms
6. Notes only grow by appending; no rewriting, no learning state
7. Long sessions are truncated to the last ~200k chars when distilling
8. Only the active branch is distilled
9. In this environment, projects are trusted by default, so any project's `.pi/alfred.json` can redirect storage (`--no-approve` disables this)

## 8. Roadmap / open questions

Proposed (awaiting decision):
1. **Topic notes**: `topics/<topic>.md` summary pages linking their notes. This adds a level between overview and snippets (`/alfred recall` → topics → notes). Fixes limitations 1 and 4.
2. **Links between notes**: `[[note-id]]` references added by the distiller; `memory_read` follows them. Fixes limitation 2.
3. **Tag list**: `tags.md`; the distiller reuses existing tags. Fixes limitation 3.
4. `/consolidate`: merge duplicates, rewrite notes with many updates, split large notes, refresh topics. Fixes limitation 6.
5. Meaning-based search (embeddings or ranking by a cheap model) once there are hundreds of notes. Fixes limitation 5.
6. Learning state (`confidence`, `last_reviewed`) and a `/review` quiz using spaced repetition.

Recommendation: do 1–3 now, and 4–6 once real notes exist.

Open questions:
- Which organizing approach to use: the proposed topics + links + tags, or Zettelkasten, PARA, or a structure that mirrors how the user studies?
- Should raw sessions default to `$XDG_DATA_HOME/alfred/sessions` (`~/.local/share/...`) instead of `~/.config`?
- Should the project-level config file be kept at all?
- Should a nudge to `/alfred distill` appear at session end for long sessions that weren't distilled?
- Should the overview (level 1) show tags only, or also the newest few titles?
- Should a plain `/alfred recall` search notes using the recent conversation, so related notes come up without naming a topic?
