# Replay Theater

A Claude Code mod that lets you step through the file edits Claude made in the last turn, one diff at a time. We're sharing it as an example of a mod that records tool calls without changing them and gives you a pane with buttons to review them afterwards.

## The restyle (this fork, v0.4.1)

This fork restyles Replay Theater. How it records edits, groups them by turn and opens with `/replay` is unchanged; what changed is how it looks. Where the sections below describe the original look, this section wins.

**The card above the prompt.** After a turn that edits files, a card replaces the one-line hint:

- a pink play icon, a small `REPLAY THEATER` label and a heading such as "4 edits ready to replay"
- a `Claude:` line with the first sentence of Claude's reply that turn
- the edited file names, then a **Replay edits** button (or press `r`) and an "or type /replay" hint

**The pane.** Docked beside the chat in the desktop app, or inline in the terminal:

- totals at the top: "4 edits in 4 files", with lines added and removed in green and red
- **The edits, in order**: a numbered timeline, one row per edit, with its file, its folder ("in src") and its +/− counts. The current edit is highlighted; click a row or press `1`–`9` to jump to it
- **Edit 1 of 4**: the file, where it sits and the tool, then the diff. A changed line is shown as a removed row and an added row, and the words that changed are highlighted inside them
- a legend (Removed, Added, Changed word, Unchanged), then **Previous edit** and **Next edit** (`p` and `n`). On the last edit, Next edit becomes **Done**, which closes the pane; `Escape` closes it at any time

**Colors.** In a dark theme: a pink accent (`#d965a2`), green and rose red for added and removed (`#95d09e`, `#d97587`), and dark maroon and green rows for the diff (`#37201f`, `#233226`). In a light theme, text uses a darker palette, and the fills are translucent tints that turn pale on white. They're set at the top of `hooks/replay-theater.mjs`: `DARK`, `LIGHT`, and `TINT` for the fills.

**Light or dark.** A mod can't ask Claude Code which theme is on, so the **Color theme** option (`theme` under `pluginConfigs` in settings) decides: `auto`, the default, follows the Windows or macOS app theme, so it matches when Claude follows your system theme; `dark` or `light` always uses that palette. In `auto` it checks once when a card appears and once when the pane opens, and runs nothing in between. Terminals always get the dark colors.
