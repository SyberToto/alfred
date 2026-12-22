# Agent instructions for this repo

- `SPEC.md` is the living spec. Before ending a working session, update it to match the latest conversation: architecture changes, the decisions log (append new D-numbers), status, limitations, roadmap/open questions, and the "Last updated" line.
- Keep `README.md` user-facing (install/usage/config). Design rationale goes in `SPEC.md`.
- Test against temp dirs (`XDG_CONFIG_HOME=$(mktemp -d)`, `--session-dir`, `--no-session`). Don't touch the real `~/.config/alfred` or `~/.pi/agent/sessions`.
- Code comments: a file header says only what the file is for. Put examples (sample data, file formats, config) on the type or function they describe, and label them as examples, e.g. "Example file (illustrative values):" in a fenced block.
