# alfred

A personal learning system built on [pi](https://pi.dev). You talk freely with pi, the raw sessions are archived, and you distill them into long-term memory that later sessions can recall.

```
 talk with pi ──► raw session (JSONL) ──/alfred distill──► memory notes (Markdown)
      ▲                                                   │
      └────────────── /alfred recall (opt-in) ◄───────────────────┘
```

## Install

```bash
pi install git:github.com/SyberToto/alfred@v0.1.0   # global, all projects
# try it once without installing:
pi -e git:github.com/SyberToto/alfred@v0.1.0
# from a local checkout (edits take effect after /reload):
pi install ./alfred
```

Pinning `@v0.1.0` keeps you on that release. Drop the ref to follow `main`.

## Storage

Default root: `$XDG_CONFIG_HOME/alfred`, or `~/.config/alfred` if `XDG_CONFIG_HOME` is unset.

| Path | What |
|---|---|
| `<home>/config.json` | Global Alfred config (always at `$XDG_CONFIG_HOME/alfred/config.json`) |
| `<memoryDir>` = `<home>/memory` | One Markdown note per file with frontmatter (`id, title, kind, tags, created, updated, sources`). `sources` are session IDs, so a note can be traced back to its raw conversation. |
| `<sessionsDir>` = `<home>/sessions` | Copies of pi session JSONL files, refreshed after every run and on exit. pi's own copy stays in `~/.pi/agent/sessions`. |

Everything is plain files, so you can version `memory/` with git and edit notes by hand.

## Use

Memory is **off by default**. A normal pi session gets no memory tools and nothing in its prompt. You turn recall on per session, and it opens up gradually:

| Level | What the model sees | How it gets there |
|---|---|---|
| 0 | nothing | default |
| 1 | an overview: note count, kinds, top tags | `/alfred recall` |
| 2 | titles and snippets of matching notes | `/alfred recall <topic>` or the model's `memory_search` |
| 3 | full text of the specific notes it picked | the model's `memory_read` |

All commands are under `/alfred`. Type `/alfred` alone to pick one from a list (or see help when pi isn't interactive). Subcommand names tab-complete. After `recall`, `remember` and `memory`, Tab also suggests your existing tags and note titles, filtered as you type (e.g. `blo fil` → `bloom-filter`), so you can pick one instead of typing it.

| Command | |
|---|---|
| `/alfred recall [topic]` | Turn memory on for this session and show an overview, or notes matching a topic. It stays on for the rest of the session, including after `/resume`. Running it again just shows another overview or topic. |
| `/alfred distill [focus]` | Pull durable notes out of the conversation so far (concept, insight, question, preference, fact, howto). You review them as JSON before saving. Only messages since the last distill are processed, and the model can append to an existing note instead of creating a duplicate. |
| `/alfred remember [hint]` | Save exactly one note. With no hint, it captures the latest exchange. A hint can be vague: "that", "the first thing you explained". Recent conversation is used as context. You review it before saving. |
| `/alfred memory [query]` | Browse or search notes yourself. Nothing is sent to the model. |
| `/alfred config` | Show the resolved paths and where each value came from. |

## Config

Each setting is resolved on its own. The first source that defines it wins:

1. CLI flags: `--alfred-home`, `--alfred-memory-dir`, `--alfred-sessions-dir`
2. Environment: `ALFRED_HOME`, `ALFRED_MEMORY_DIR`, `ALFRED_SESSIONS_DIR`, `ALFRED_DISTILL_MODEL`
3. Project file: `<project>/.pi/alfred.json` (only for trusted projects)
4. Global file: `$XDG_CONFIG_HOME/alfred/config.json`
5. Defaults: `home = $XDG_CONFIG_HOME/alfred`, `memoryDir = <home>/memory`, `sessionsDir = <home>/sessions`, distill with the current model

```json
// ~/.config/alfred/config.json: notes in this repo, raw sessions elsewhere
{
  "memoryDir": "~/Projects/sybertoto/mine/alfred/memory",
  "sessionsDir": "~/.local/share/alfred/sessions",
  "distillModel": "github-copilot/claude-haiku-5.5"
}
```

In config files, `~` expands to `$HOME` and relative paths resolve from the file's directory. Run `/alfred config` to see the resolved paths and where each value came from.

## Ideas / next steps

- Embedding search once there are hundreds of notes (keyword scoring works fine for now)
- Spaced-repetition review (`/review` that quizzes you on `concept` notes)
- Auto-distill nudge on `session_shutdown` when a long session wasn't distilled
- Periodic consolidation pass that merges or splits notes and links related ones
