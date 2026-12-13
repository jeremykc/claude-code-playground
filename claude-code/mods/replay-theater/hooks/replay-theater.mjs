// Copyright 2026 Anthropic PBC
// SPDX-License-Identifier: Apache-2.0
//
// Replay Theater: records the file edits Claude makes in a turn, then lets you
// step through them in a pane, one diff at a time.
//
// Restyled: a card above the prompt, and a pane with a timeline of edits and
// word-level diffs, in a softer dark palette.
//
// Claude Code 2.1.280 function hooks. Load with --plugin-dir.

const PANE_ID = "replay-theater";
const MAX_DIFF_LINES = 12;
const MAX_LCS_LINES = 400;
const MAX_WORD_TOKENS = 240;
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit"]);

// ---------- the palette ----------
//
// Dark values are sampled from the reference video. Backgrounds are
// translucent tints, picked to land on those exact values over the dark pane
// (#171714) and to come out as pale tints on a light one. Text colors can't be
// shared, and a mod can't ask Claude Code which theme is on, so the `theme`
// option picks the text palette: `auto` follows the Windows or macOS app
// theme, `dark` and `light` force one. Terminals always get the dark values.

// Text and accents, dark theme.
const DARK = {
  pink: "#d965a2", title: "#f5f2f1", text: "#dbd8d6", summary: "#bdbebb", detail: "#a8a7a6",
  section: "#7d7c7a", faint: "#8a8a88", where: "#797976", hint: "#a3a3a3", legendText: "#a8a9a7",
  green: "#95d09e", red: "#d97587", codeText: "#f2ece9", contextText: "#a8a7a6",
};
// Text and accents, light theme.
const LIGHT = {
  pink: "#c2427f", title: "#1f1e1c", text: "#2e2d2a", summary: "#4a4946", detail: "#6b6965",
  section: "#8a8884", faint: "#7c7a76", where: "#8f8d89", hint: "#8a8884", legendText: "#6b6965",
  green: "#2e8540", red: "#c23a55", codeText: "#1f1e1c", contextText: "#6b6965",
};
// Translucent fills and lines: right on both themes.
const TINT = {
  rowCurrent: "rgba(217, 101, 162, 0.15)",
  playBg: "rgba(217, 101, 162, 0.16)",
  remRow: "rgba(200, 60, 70, 0.18)",
  addRow: "rgba(83, 158, 110, 0.2)",
  remWord: "rgba(205, 91, 96, 0.5)",
  addWord: "rgba(112, 187, 129, 0.45)",
  cardBg: "rgba(128, 128, 128, 0.08)",
  cardBorder: "rgba(128, 128, 128, 0.28)",
  rule: "rgba(128, 128, 128, 0.2)",
  diffBorder: "rgba(128, 128, 128, 0.25)",
};
// The same fills as solid dark colors, for terminals.
const TINT_SOLID = {
  rowCurrent: "#331f2b", playBg: "#3e2a33", remRow: "#37201f", addRow: "#233226",
  remWord: "#72393a", addWord: "#3f6145", cardBg: "#1f201d", cardBorder: "#333333",
  rule: "#2a2a27", diffBorder: "#3d3d3a",
};

// The colors one surface draws with.
function palette(e) {
  if (e.surface === "terminal") return { ...DARK, ...TINT_SOLID };
  return { ...(state.scheme === "light" ? LIGHT : DARK), ...TINT };
}

// Which theme the system's apps use: Windows' AppsUseLightTheme, or macOS'
// AppleInterfaceStyle. Anything else, or a failure, counts as dark.
async function systemScheme($) {
  try {
    const r = await $.process.run(
      ["reg", "query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize", "/v", "AppsUseLightTheme"],
      { timeoutMs: 5000 });
    if (r.exitCode === 0) return /AppsUseLightTheme\s+REG_DWORD\s+0x0*1\b/i.test(r.stdout) ? "light" : "dark";
  } catch { /* not Windows */ }
  try {
    const r = await $.process.run(["defaults", "read", "-g", "AppleInterfaceStyle"], { timeoutMs: 5000 });
    return r.exitCode === 0 && /dark/i.test(r.stdout) ? "dark" : "light";
  } catch { /* not macOS */ }
  return "dark";
}

// Brings `state.scheme` up to date, and redraws when it changed.
async function refreshScheme($) {
  const next = state.themeOption === "dark" || state.themeOption === "light" ? state.themeOption : await systemScheme($);
  if (next !== state.scheme) {
    state.scheme = next;
    $.ui.invalidate("ui.render");
  }
}

// SVG fills (one set for both themes): the pink and the tints,
// which read on both themes.
const SVG = {
  pink: "#d965a2", ring: "#8a8884", ringText: "#9e9e9e", check: "#9a9496",
  checkFill: "rgba(128, 128, 128, 0.24)", line: "rgba(128, 128, 128, 0.3)",
  remFill: "rgba(200, 60, 70, 0.18)", remBorder: "rgba(200, 90, 100, 0.65)",
  addFill: "rgba(83, 158, 110, 0.2)", addBorder: "rgba(100, 160, 115, 0.65)",
  noneBorder: "rgba(128, 128, 128, 0.55)",
  remWord: "rgba(205, 91, 96, 0.6)", addWord: "rgba(112, 187, 129, 0.55)",
};

// Module state. `pending` fills during a turn; `replay` is the last finished
// turn's steps, the ones the pane shows.
const state = {
  pending: [], replay: [], summary: "", index: 0, isOpen: false, inBand: false, turns: 0,
  themeOption: "auto", scheme: "dark",
};

// Where a file sits: its name, its folder ("src", "project root"), and its
// path relative to the project. Handles Windows paths.
function locate(cwd, path) {
  if (!path) return { name: "(unknown file)", where: "", file: "(unknown file)" };
  const full = String(path).replace(/\\/g, "/");
  const root = String(cwd || "").replace(/\\/g, "/").replace(/\/$/, "");
  const parts = full.split("/");
  const name = parts[parts.length - 1] || full;
  if (root && full.toLowerCase().startsWith(root.toLowerCase() + "/")) {
    const file = full.slice(root.length + 1);
    return { name, where: file.split("/").slice(0, -1).join("/") || "project root", file };
  }
  return { name, where: parts[parts.length - 2] || "", file: full };
}

function splitLines(text) {
  if (text === undefined || text === null || text === "") return [];
  const lines = String(text).replace(/\r\n/g, "\n").split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

// A longest-common-subsequence walk over two lists.
function lcs(a, b) {
  const n = a.length, m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { out.push({ op: " ", t: a[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) out.push({ op: "-", t: a[i++] });
    else out.push({ op: "+", t: b[j++] });
  }
  while (i < n) out.push({ op: "-", t: a[i++] });
  while (j < m) out.push({ op: "+", t: b[j++] });
  return out;
}

// A line diff. Small inputs get an LCS diff, so unchanged lines show as
// context; large ones fall back to all-removed then all-added.
function diffLines(oldText, newText) {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  if (a.length > MAX_LCS_LINES || b.length > MAX_LCS_LINES) {
    return [...a.map((t) => ({ op: "-", t })), ...b.map((t) => ({ op: "+", t }))];
  }
  return markWords(trimContext(lcs(a, b)));
}

// Keep one line of context around each change, so a long file's Write shows
// the changed lines, not the whole file.
function trimContext(lines) {
  if (!lines.some((l) => l.op !== " ")) return lines.slice(0, MAX_DIFF_LINES);
  const keep = lines.map((l, k) =>
    l.op !== " " || lines[k - 1]?.op && lines[k - 1].op !== " " || lines[k + 1]?.op && lines[k + 1].op !== " ");
  const out = [];
  let skipped = false;
  lines.forEach((l, k) => {
    if (keep[k]) { if (skipped && out.length) out.push({ op: "~", t: "⋯" }); out.push(l); skipped = false; }
    else skipped = true;
  });
  return out;
}

// Pairs each run of removed lines with the added lines after it, and marks
// the words that changed, so the diff can highlight them.
function markWords(lines) {
  const tokens = (s) => s.split(/(\s+|[A-Za-z0-9_$]+)/).filter((t) => t !== "");
  const out = lines.map((l) => ({ ...l }));
  let k = 0;
  while (k < out.length) {
    if (out[k].op !== "-") { k++; continue; }
    const delStart = k;
    while (k < out.length && out[k].op === "-") k++;
    const addStart = k;
    while (k < out.length && out[k].op === "+") k++;
    for (let n = 0; n < Math.min(addStart - delStart, k - addStart); n++) {
      const del = out[delStart + n], add = out[addStart + n];
      const a = tokens(del.t), b = tokens(add.t);
      if (a.length > MAX_WORD_TOKENS || b.length > MAX_WORD_TOKENS) continue;
      const ops = lcs(a, b);
      if (!ops.some((o) => o.op === " " && o.t.trim() !== "")) continue;
      const push = (list, t, isChanged) => {
        const last = list[list.length - 1];
        if (last && last.isChanged === isChanged) last.t += t; else list.push({ t, isChanged });
      };
      del.words = []; add.words = [];
      for (const o of ops) {
        if (o.op !== "+") push(del.words, o.t, o.op === "-");
        if (o.op !== "-") push(add.words, o.t, o.op === "+");
      }
    }
  }
  return out;
}

function countChanges(diff) {
  let add = 0, del = 0;
  for (const l of diff) { if (l.op === "+") add++; else if (l.op === "-") del++; }
  return { add, del };
}

// Turns one tool call into one or more steps.
async function stepsFor($, e) {
  let cwd = "";
  try { cwd = await $.session.cwd(); } catch { /* keep the full path */ }
  const at = locate(cwd, e.file_path);
  if (e.tool === "Edit") {
    return [{ tool: "Edit", ...at, diff: diffLines(e.old_string, e.new_string), note: e.replace_all ? "replace all" : "" }];
  }
  if (e.tool === "MultiEdit" && Array.isArray(e.edits)) {
    return e.edits.map((ed, k) => ({
      tool: "MultiEdit", ...at, diff: diffLines(ed.old_string, ed.new_string), note: `edit ${k + 1} of ${e.edits.length}`,
    }));
  }
  if (e.tool === "Write") {
    let before = "";
    let isNew = true;
    try {
      if (e.file_path && (await $.fs.exists(e.file_path))) {
        before = await $.fs.read(e.file_path);
        isNew = false;
      }
    } catch { /* unreadable: show it as a new file */ }
    return [{ tool: "Write", ...at, diff: diffLines(before, e.content), note: isNew ? "new file" : "rewrite" }];
  }
  return [];
}

// The first sentence of Claude's answer, as plain text, for the card.
function summarize(answer) {
  const para = String(answer || "").replace(/```[\s\S]*?```/g, " ").split(/\n\s*\n/)
    .map((s) => s.trim()).find((s) => s && !s.startsWith("#")) || "";
  const plain = para.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/[`*_]+/g, "")
    .replace(/^\s*[-•]\s+/gm, "").replace(/\s+/g, " ").trim();
  const first = (/^(.+?[.!?])(\s|$)/.exec(plain)?.[1] || plain).replace(/:$/, ".");
  return first.length > 180 ? first.slice(0, 177).trimEnd() + "…" : first;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// ---------- drawings, for surfaces with Svg ----------

const playIcon = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 40 40"><circle cx="20" cy="20" r="20" fill="${TINT.playBg}"/><path d="M16 12.5 L28 20 L16 27.5 Z" fill="${SVG.pink}" stroke="${SVG.pink}" stroke-width="1.5" stroke-linejoin="round"/></svg>`;

// A timeline dot, with the line above and below it: a check for a step
// already seen, pink for the current one, a ring for the ones to come.
function numberDot(n, kind, isFirst, isLast) {
  const font = `font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="13" font-weight="600"`;
  const face = kind === "done"
    ? `<circle cx="13" cy="18" r="12.5" fill="${SVG.checkFill}"/><path d="M8.5 18.2 L11.8 21.4 L17.6 15" fill="none" stroke="${SVG.check}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>`
    : kind === "current"
      ? `<circle cx="13" cy="18" r="12.5" fill="${SVG.pink}"/><text x="13" y="22.6" text-anchor="middle" ${font} fill="#ffffff">${n}</text>`
      : `<circle cx="13" cy="18" r="11.5" fill="none" stroke="${SVG.ring}" stroke-width="1.5"/><text x="13" y="22.6" text-anchor="middle" ${font} fill="${SVG.ringText}">${n}</text>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="26" height="36" viewBox="0 0 26 36">` +
    (isFirst ? "" : `<rect x="12.25" y="0" width="1.5" height="5" fill="${SVG.line}"/>`) +
    (isLast ? "" : `<rect x="12.25" y="31" width="1.5" height="5" fill="${SVG.line}"/>`) +
    face + `</svg>`;
}

const rule = `<svg xmlns="http://www.w3.org/2000/svg" width="2000" height="1" viewBox="0 0 2000 1" preserveAspectRatio="none"><rect width="2000" height="1" fill="${TINT.rule}"/></svg>`;

function swatch(kind) {
  const box = (fill, stroke) => `<rect x="1" y="1" width="16" height="16" rx="3.5" fill="${fill}" stroke="${stroke}" stroke-width="1.25"/>`;
  const body = kind === "removed" ? box(SVG.remFill, SVG.remBorder)
    : kind === "added" ? box(SVG.addFill, SVG.addBorder)
    : kind === "unchanged" ? box("none", SVG.noneBorder)
    : `<clipPath id="l"><rect x="1" y="1" width="8" height="16"/></clipPath><rect x="1" y="1" width="16" height="16" rx="2" fill="${SVG.addWord}"/><rect x="1" y="1" width="16" height="16" rx="2" fill="${SVG.remWord}" clip-path="url(#l)"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 18 18">${body}</svg>`;
}

async function openReplay($) {
  if (!state.replay.length) return false;
  state.index = 0;
  state.isOpen = true;
  await refreshScheme($);
  // The pane only takes the keyboard while nothing else holds it. Hide the
  // band first (it held the keys if its button was pressed), then open.
  $.ui.invalidate("ui.render");
  await $.clock.sleep(200);
  const placed = await $.ui.open({ id: PANE_ID, title: "Replay Theater", focus: true, closeOnEscape: true, rows: 30, columns: 64 });
  // No room for a pane (a narrow terminal): draw the replay in the band.
  state.inBand = placed?.isPlaced === false;
  $.ui.invalidate("ui.render");
  return true;
}

// The replay view: a timeline of every edit, then the current one's diff.
// Drawn in the Pane, or in the band above the prompt when the surface can't
// place a pane.
function replayView($, e, inBand) {
  const C = palette(e);
  const els = $.ui.resolve(e);
  const { Box, Text, Button } = els;
  const Svg = els.Svg;
  const total = state.replay.length;
  if (!total) return Text({ color: C.faint, children: "No edits to replay." });
  const isTerminal = e.surface === "terminal";
  const k = Math.max(0, Math.min(state.index, total - 1));
  const step = state.replay[k];
  const maxDiff = inBand ? Math.max(3, Math.min(MAX_DIFF_LINES, (e.maxRows || 20) - 7)) : isTerminal ? 14 : 60;

  const go = (to) => { state.index = Math.max(0, Math.min(to, total - 1)); $.ui.invalidate("ui.render"); };
  const close = () => {
    state.isOpen = false;
    if (!state.inBand) $.ui.close({ id: PANE_ID });
    state.inBand = false;
    $.ui.invalidate("ui.render");
  };

  // A minimized pane in the desktop app: a glance.
  if (e.props?.placement === "widget") {
    return Box({ flexDirection: "column", children: [
      Text({ key: "l", size: "caption", weight: "bold", color: C.pink, children: `EDIT ${k + 1} OF ${total}` }),
      Text({ key: "n", weight: "semibold", color: C.title, wrap: "truncate-end", children: step.name }),
    ] });
  }

  const files = new Set(state.replay.map((s) => s.file)).size;
  let added = 0, removed = 0;
  for (const s of state.replay) { const c = countChanges(s.diff); added += c.add; removed += c.del; }

  const timeline = state.replay.map((s, n) => {
    const isCurrent = n === k;
    const { add, del } = countChanges(s.diff);
    return Button({
      key: `step-${n}`, plain: true, label: `Edit ${n + 1}: ${s.name}`, hotkey: isTerminal && n < 9 ? String(n + 1) : undefined,
      onPress: () => go(n),
      children: Box({
        flexDirection: "row", alignItems: "center", gap: "sm", paddingX: "sm",
        backgroundColor: isCurrent ? C.rowCurrent : undefined,
        children: [
          Svg
            ? Svg({ key: "dot", source: numberDot(n + 1, n < k ? "done" : isCurrent ? "current" : "next", n === 0, n === total - 1), alt: String(n + 1), width: 26, height: 36 })
            : Text({ key: "dot", color: isCurrent ? C.title : C.text, backgroundColor: isCurrent ? C.pink : undefined, children: n < k && !isCurrent ? " ✓ " : ` ${n + 1} ` }),
          Text({ key: "name", color: isCurrent ? C.title : C.text, weight: isCurrent ? "semibold" : "regular", bold: isCurrent && isTerminal, wrap: "truncate-end", children: s.name }),
          s.where && s.where !== "project root"
            ? Text({ key: "where", color: C.where, size: "footnote", wrap: "truncate-end", children: `in ${s.where}` })
            : null,
          Box({ key: "gap", flexGrow: 1 }),
          Text({ key: "add", color: C.green, tabular: true, children: `+${add}` }),
          Text({ key: "del", color: C.red, tabular: true, children: `−${del}` }),
        ].filter(Boolean),
      }),
    });
  });

  const shown = step.diff.slice(0, maxDiff);
  const diffRows = shown.map((l, n) => {
    if (l.op === "~") return Text({ key: `d${n}`, color: C.section, mono: true, children: "  ⋯" });
    const bg = l.op === "+" ? C.addRow : l.op === "-" ? C.remRow : undefined;
    const wordBg = l.op === "+" ? C.addWord : C.remWord;
    const marker = l.op === "+" ? "+" : l.op === "-" ? "−" : " ";
    const markColor = l.op === "+" ? C.green : l.op === "-" ? C.red : undefined;
    const body = l.words
      ? l.words.map((w, j) => (w.isChanged ? Text({ key: `w${j}`, backgroundColor: wordBg, children: w.t }) : w.t))
      : [l.t === "" ? " " : l.t];
    return Box({ key: `d${n}`, flexDirection: "row", paddingX: "sm", backgroundColor: bg, children:
      Text({ mono: true, wrap: isTerminal ? "truncate-end" : "wrap", color: l.op === " " ? C.contextText : C.codeText, children: [
        Text({ key: "m", color: markColor, children: `${marker} ` }), ...body,
      ] }),
    });
  });
  if (step.diff.length > maxDiff) diffRows.push(Text({ key: "more", color: C.section, mono: true, children: `  … ${step.diff.length - maxDiff} more lines` }));
  if (!shown.length) diffRows.push(Text({ key: "empty", color: C.section, mono: true, children: "  (no line changes)" }));

  const detail = [step.where === "project root" ? `${step.name}, project root` : step.file, step.tool, step.note].filter(Boolean).join(" · ");
  const legend = (kind, label, glyph) => Box({ key: kind, flexDirection: "row", gap: "xs", alignItems: "center", children: [
    Svg ? Svg({ key: "s", source: swatch(kind), alt: "", width: 18, height: 18 })
      : Text({ key: "s", color: kind === "added" ? C.green : kind === "removed" ? C.red : C.section, children: glyph }),
    Text({ key: "t", size: "footnote", color: C.legendText, children: label }),
  ] });
  const isLast = k === total - 1;

  return Box({
    flexDirection: "column", gap: "md", paddingX: isTerminal ? 1 : "sm",
    children: [
      Box({ key: "head", flexDirection: "column", children: [
        Text({ key: "t", size: "heading", weight: "semibold", bold: true, color: C.title, children: `${plural(total, "edit")} in ${plural(files, "file")}` }),
        Text({ key: "c", children: [
          Text({ key: "a", color: C.green, children: `${plural(added, "line")} added, ` }),
          Text({ key: "r", color: C.red, children: `${removed} removed` }),
        ] }),
      ] }),
      Box({ key: "list", flexDirection: "column", gap: "xs", children: [
        Text({ key: "h", size: "caption", weight: "bold", color: C.section, children: "THE EDITS, IN ORDER" }),
        Box({ key: "steps", flexDirection: "column", children: timeline }),
      ] }),
      Svg ? Svg({ key: "rule", source: rule, alt: "", height: 1 })
        : Text({ key: "rule", color: C.rule, children: "─".repeat(Math.max(10, (e.props?.bodyColumns || 40) - 2)) }),
      Box({ key: "step", flexDirection: "column", gap: "xs", children: [
        Text({ key: "l", size: "caption", weight: "bold", color: C.pink, children: `EDIT ${k + 1} OF ${total}` }),
        Text({ key: "n", size: "heading", weight: "semibold", bold: true, color: C.title, children: step.name }),
        Text({ key: "d", size: "footnote", color: C.detail, wrap: "truncate-start", children: detail }),
      ] }),
      Box({ key: "diff", flexDirection: "column", borderStyle: "round", borderColor: C.diffBorder, overflow: "hidden", paddingY: isTerminal ? 0 : "xs", children: diffRows }),
      Box({ key: "legend", flexDirection: "row", gap: "md", flexWrap: "wrap", children: [
        legend("removed", "Removed", "■"), legend("added", "Added", "■"),
        legend("changed", "Changed word", "◧"), legend("unchanged", "Unchanged", "□"),
      ] }),
      Box({ key: "buttons", flexDirection: "row", gap: "sm", children: [
        Button({ key: "prev", label: "Previous edit", hotkey: isTerminal ? "p" : undefined, dimColor: k === 0, onPress: () => go(k - 1) }),
        isLast
          ? Button({ key: "done", variant: "primary", label: "Done", hotkey: isTerminal ? "n" : undefined, autoFocus: true, onPress: close })
          : Button({ key: "next", variant: "primary", label: "Next edit", hotkey: isTerminal ? "n" : undefined, autoFocus: true, onPress: () => go(k + 1) }),
      ] }),
    ],
  });
}

// The card above the prompt: how many edits, what Claude said, and a button.
function card($, e) {
  const C = palette(e);
  const els = $.ui.resolve(e);
  const { Box, Text, Button } = els;
  const Svg = els.Svg;
  const n = state.replay.length;
  const names = [...new Set(state.replay.map((s) => s.name))];
  const fileLine = names.length > 6 ? `${names.slice(0, 6).join(" · ")} · +${names.length - 6} more` : names.join(" · ");
  return Box({ flexDirection: "column", gap: "sm", children: [
    Box({
      key: "card", flexDirection: "row", gap: "md", borderStyle: "round", borderColor: C.cardBorder, backgroundColor: C.cardBg, paddingX: "md", paddingY: "sm",
      children: [
        Svg ? Svg({ key: "play", source: playIcon, alt: "Play", width: 40, height: 40 })
          : Text({ key: "play", color: C.pink, bold: true, children: "▶" }),
        Box({ key: "body", flexDirection: "column", flexShrink: 1, children: [
          Text({ key: "l", size: "caption", weight: "bold", color: C.pink, children: "REPLAY THEATER" }),
          Text({ key: "h", size: "heading", weight: "semibold", color: C.title, children: `${plural(n, "edit")} ready to replay` }),
          state.summary
            ? Text({ key: "s", color: C.summary, wrap: "truncate-end", maxLines: 2, children: [
                Text({ key: "who", weight: "semibold", bold: true, color: C.title, children: "Claude:" }), ` ${state.summary}`,
              ] })
            : null,
          Text({ key: "f", size: "footnote", color: C.faint, wrap: "truncate-end", children: fileLine }),
        ].filter(Boolean) }),
      ],
    }),
    Box({ key: "row", flexDirection: "row", gap: "md", alignItems: "center", children: [
      Button({ key: "open-replay", variant: "primary", label: "Replay edits", hotkey: e.surface === "terminal" ? "r" : undefined, onPress: () => openReplay($) }),
      Text({ key: "or", color: C.hint, children: "or type /replay" }),
    ] }),
  ] });
}

export function register(on, options) {
  state.themeOption = options?.theme || "auto";

  // Slash command: /replay opens the pane.
  on("session.start", async ($, e, next) => {
    const r = await next(e);
    await $.command.register({ name: "replay", description: "Replay Theater: step through the last turn's file edits" });
    // Pick the palette now, and look again every 30 s for a theme switch.
    await refreshScheme($);
    if (state.themeOption === "auto") $.clock.every(30000, () => refreshScheme($));
    return r;
  });

  on("command.run", { command: "replay" }, async ($, e) => {
    const opened = await openReplay($);
    return { text: opened ? `Replay Theater: ${state.replay.length} edits` : "Replay Theater: no edits in the last turn." };
  });

  // Record each edit, then let it run. Never blocks the call.
  on("tool.call", async ($, e, next) => {
    if (EDIT_TOOLS.has(e.tool)) {
      try {
        const steps = await stepsFor($, e);
        state.pending.push(...steps);
      } catch { /* recording must never stop the edit */ }
    }
    return next(e);
  });

  on("turn.start", ($, e, next) => {
    if (!e.agentId) state.pending = [];
    return next(e);
  });

  // At the end of a main-loop turn, the pending edits become the replay.
  on("turn.complete", async ($, e, next) => {
    const r = await next(e);
    if (e.agentId || !state.pending.length) return r;
    state.replay = state.pending;
    state.summary = summarize(e.answer);
    await refreshScheme($);
    state.pending = [];
    state.index = 0;
    state.turns++;
    $.ui.invalidate("ui.render");
    return r;
  });

  // The band above the prompt: the card and a button that opens the pane.
  on("ui.render", { component: "AbovePrompt" }, ($, e, next) => {
    if (state.isOpen && state.inBand) return replayView($, e, true);
    if (!state.replay.length || state.isOpen) return next(e);
    return card($, e);
  });

  // The pane.
  on("ui.render", { component: "Pane" }, ($, e, next) => {
    if (e.requestId !== PANE_ID) return next(e);
    return replayView($, e, false);
  });

  // The person closed the pane (Escape): keep our flag in step.
  on("ui.close", ($, e, next) => {
    if (e.id === PANE_ID || e.requestId === PANE_ID) state.isOpen = false;
    $.ui.invalidate("ui.render");
    return next(e);
  });
}
