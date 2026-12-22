# Changelog

## [0.1.0] - 2026-12-22

First release.

- Raw session archive: every pi session is copied to `sessionsDir` after each run and on exit.
- `/alfred distill [focus]`: turn the new part of a conversation into reviewed long-term memory notes (Markdown + frontmatter). Running it again only covers new messages, and the model can add to existing notes instead of duplicating them.
- `/alfred remember [hint]`: save one note, the latest takeaway or a vaguely described point, with review.
- `/alfred recall [topic]`: opt-in, per-session memory with progressive exposure (overview → titles and snippets → full notes). Off by default; the `memory_search` / `memory_read` tools exist only after recall.
- `/alfred memory [query]` to browse notes, `/alfred config` to inspect configuration.
- Tab completion of subcommands, existing tags, and note titles.
- Configurable storage: flags, env vars, `.pi/alfred.json`, `$XDG_CONFIG_HOME/alfred/config.json`. Defaults to `~/.config/alfred`.
