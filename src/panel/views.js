import { STATUS_LABELS, SETTINGS, messageText } from "../services/tournament/tournaments.js";
import { TEAM_STATUS_LABELS } from "../services/tournament/teams.js";
import { VISIBILITY_LABELS } from "../services/tournament/results.js";
import { scoringFor } from "../services/tournament/scoring.js";
import { groupLabel } from "../services/tournament/groupNames.js";
import { formatTime, toInput, zoneLabel } from "./time.js";
import { ignHasTag } from "../services/tournament/rules.js";
import { MESSAGE_KINDS, MESSAGE_LIMIT } from "../services/tournament/presets.js";
import { icon } from "./icons.js";
import { ROLES as SCHEDULE_ROLES, dayTitle, formatClock, formatDay, gameTimes, streamSite } from "../services/tournament/schedule.js";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

// Server-rendered pages for the web panel. Every value from the database or Discord
// goes through h() before it reaches the HTML.
//
// Pages inside a server show a side menu: the server menu (Tournaments, Ban list,
// Settings), and inside a tournament the tournament menu (Overview, Registrations,
// Roster changes, Groups & results, Discord messages, Settings).

// Stylesheet / script URLs carry a hash of their contents, so after an update browsers
// and Cloudflare fetch the new files instead of serving cached old ones.
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "public");
const assetUrl = file => {
    try {
        const hash = crypto.createHash("sha1").update(fs.readFileSync(path.join(PUBLIC_DIR, file))).digest("hex").slice(0, 10);
        return `/static/${file}?v=${hash}`;
    } catch {
        return `/static/${file}`;
    }
};
const ASSETS = { css: assetUrl("panel.css"), js: assetUrl("panel.js") };

export const h = value => String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[c]);

const base = (g, t) => `/g/${g.id}` + (t ? `/t/${t.id}` : "");
const fmtDate = d => (d ? new Date(d).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" }) : "");
const badge = (text, kind) => `<span class="badge badge-${h(kind)}">${h(text)}</span>`;
const count = n => (n ? `<span class="count">${h(n)}</span>` : "");

function layout({ title, user, guild, crumbs = [], flash = {}, body, nav }) {
    const avatar = user?.avatar ? `https://cdn.discordapp.com/avatars/${h(user.id)}/${h(user.avatar)}.png?size=64` : null;
    const trail = [`<a href="/">Panel</a>`, ...crumbs.map(([label, href]) => (href ? `<a href="${h(href)}">${h(label)}</a>` : `<span>${h(label)}</span>`))].join(" › ");
    const content = `${user ? `<nav class="crumbs">${trail}</nav>` : ""}
  ${flash.ok ? `<div class="flash ok">${h(flash.ok)}</div>` : ""}
  ${flash.err ? `<div class="flash err">${h(flash.err)}</div>` : ""}
  ${body}`;
    return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${h(title)} · Team Manager</title>
<link rel="icon" href="/static/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="${ASSETS.css}">
<script src="${ASSETS.js}" defer></script>
</head><body>
<header class="top">
  <a class="brand" href="/">${icon("trophy", "icon brand-mark")}<span class="wordmark">Team Manager</span>${guild ? `<span class="brand-guild">${h(guild.name)}</span>` : ""}</a>
  ${user ? `<div class="me">${avatar ? `<img src="${avatar}" alt="">` : ""}<span>${h(user.name)}</span>
    <form method="post" action="/logout"><button class="link" title="Log out">${icon("sign-out")}<span>Log out</span></button></form></div>` : ""}
</header>
${nav ? `<div class="with-nav"><aside class="sidenav">${nav}</aside><main>${content}</main></div>` : `<main>${content}</main>`}
</body></html>`;
}

function navLink(href, iconName, label, active, extra = "") {
    return `<a href="${h(href)}" class="${active ? "active" : ""}">${icon(iconName)}<span class="label">${label}</span>${extra}</a>`;
}

function guildNav(guild, active) {
    return `<div class="nav-title">${h(guild.name)}</div>
${navLink(base(guild), "trophy", "Tournaments", active === "tournaments")}
${navLink(`${base(guild)}/bans`, "prohibit", "Ban list", active === "bans")}
${navLink(`${base(guild)}/sheets`, "squares-four", "Results sheets", active === "sheets")}
${navLink(`${base(guild)}/settings`, "gear-six", "Settings", active === "settings")}
${navLink(`${base(guild)}/staff`, "crown", "Staff", active === "staff")}`;
}

// nav = { pending, requests } counts for the menu badges.
function tournamentNav(guild, t, active, nav = {}) {
    const url = base(guild, t);
    return `<a class="nav-back" href="${base(guild)}">${icon("arrow-left")}<span>All tournaments</span></a>
<div class="nav-title">${h(t.name)}<div>${badge(STATUS_LABELS[t.status], t.status)}${t.test_mode ? ` ${badge("Test", "wait")}` : ""}</div></div>
${navLink(url, "squares-four", "Overview", active === "overview")}
${navLink(`${url}/teams`, "users-three", "Registrations", active === "teams", count(nav.pending))}
${navLink(`${url}/requests`, "pencil-simple-line", "Roster changes", active === "requests", count(nav.requests))}
${navLink(`${url}/draw`, "tree-structure", "Groups &amp; results", active === "groups")}
${navLink(`${url}/calendar`, "calendar-blank", "Schedule", active === "calendar")}
${navLink(`${url}/vip`, "star", "VIP slots", active === "vip")}
${navLink(`${url}/messages`, "chat-circle-text", "Discord messages", active === "messages")}
${navLink(`${url}/settings`, "gear-six", "Settings", active === "settings")}
${t.test_mode ? navLink(`${url}/test`, "list-checks", "Test tools", active === "test") : ""}`;
}

function tournamentLayout({ ctx, t, active, title, crumb, body }) {
    return layout({
        ...ctx,
        title: `${t.name} · ${title}`,
        crumbs: [[ctx.guild.name, base(ctx.guild)], [t.name, base(ctx.guild, t)], ...(crumb ?? [[title]])],
        nav: tournamentNav(ctx.guild, t, active, ctx.nav),
        body,
    });
}

// ---------- login / messages ----------

export function loginPage({ removed }) {
    return layout({
        title: "Log in",
        body: `<section class="card narrow center">
  <h1>Team Manager panel</h1>
  <p>Log in with Discord. Only members with the server's bot manager role can get in.</p>
  ${removed ? `<p class="flash err">Your bot manager role was removed, so you were logged out.</p>` : ""}
  <a class="button primary big" href="/auth/discord">Log in with Discord</a>
</section>`,
    });
}

export function messagePage(title, text, { user } = {}) {
    return layout({ title, user, body: `<section class="card narrow center"><h1>${h(title)}</h1><p>${h(text)}</p><a class="button" href="/">Back</a></section>` });
}

export function guildsPage({ user, guilds, flash }) {
    const list = guilds.map(g => `<a class="guild" href="/g/${h(g.id)}">${g.icon ? `<img src="${h(g.icon)}" alt="">` : `<span class="noicon">${h(g.name.slice(0, 1))}</span>`}<span>${h(g.name)}</span></a>`).join("");
    return layout({ title: "Servers", user, flash, body: `<h1>Your servers</h1><div class="guilds">${list}</div>` });
}

// ---------- server pages ----------

function channelSelect(name, channels, selected, { required = true, empty = "Pick a channel…" } = {}) {
    return `<select name="${h(name)}"${required ? " required" : ""}><option value="">${h(empty)}</option>${channels.map(c =>
        `<option value="${h(c.id)}"${c.id === selected ? " selected" : ""}>#${h(c.name)}</option>`).join("")}</select>`;
}

export function guildHomePage({ user, guild, flash, tournaments }) {
    const rows = tournaments.map(t => `<tr>
  <td><a href="${base(guild, t)}">${h(t.name)}</a>${t.test_mode ? ` ${badge("Test", "wait")}` : ""}</td>
  <td>${badge(STATUS_LABELS[t.status], t.status)}</td>
  <td>${h(t.accepted_count)}/${h(t.max_teams)}</td>
  <td class="muted">${fmtDate(t.created_at)}</td>
</tr>`).join("");
    return layout({
        title: guild.name, user, guild, flash,
        crumbs: [[guild.name]],
        nav: guildNav(guild, "tournaments"),
        body: `<h1>Tournaments</h1>
<div class="split">
<section class="card grow">
  ${tournaments.length ? `<table><thead><tr><th>Name</th><th>Status</th><th>Teams</th><th>Created</th></tr></thead><tbody>${rows}</tbody></table>` : `<p class="muted">No tournaments yet. Create one to get started.</p>`}
</section>
<section class="card side">
  <h2>New tournament</h2>
  <form method="post" action="/g/${h(guild.id)}/tournaments" class="stack">
    <label>Name<input name="name" required maxlength="100"></label>
    <label>Max teams<input name="max_teams" type="number" min="2" max="512" value="64"></label>
    <label>Min teams to draw groups<input name="min_teams" type="number" min="2" max="512" value="16"></label>
    <label>VIP tickets<input name="vip_tickets" type="number" min="0" max="512" value="0"></label>
    <label class="check"><input type="checkbox" name="channels" value="1" checked> Create a Discord category with its channels</label>
    <label class="check"><input type="checkbox" name="test_mode" value="1"> Test mode (fill with bot teams to rehearse)</label>
    <button class="primary">Create</button>
  </form>
  <p class="muted small">Rules and information start from a preset you can edit. More settings are in the tournament's Settings.</p>
</section></div>`,
    });
}

export function guildSettingsPage({ user, guild, flash, logChannelId, logProblem = null, channels }) {
    return layout({
        title: "Settings", user, guild, flash,
        crumbs: [[guild.name, base(guild)], ["Settings"]],
        nav: guildNav(guild, "settings"),
        body: `<h1>Server settings</h1>
<section class="card narrow-left">
  <h2>Tournament logs</h2>
  <p class="muted small">Registrations, reviews, roster changes, draws, results, bans, blocks and captain roles are logged here instead of the general bot logs.</p>
  ${logProblem ? `<p class="flash err">${h(logProblem)}</p>` : ""}
  <form method="post" action="/g/${h(guild.id)}/settings/logs" class="stack">
    ${channelSelect("channel_id", channels, logChannelId, { required: false, empty: "Use the general bot logs" })}
    <button>Save</button>
  </form>
</section>`,
    });
}

function blocksSection(guild, blocks, names) {
    const rows = blocks.map(b => `<tr>
  <td>${h(names.get(b.discord_id) ?? b.discord_id)}</td>
  <td>${h(b.reason ?? "")}</td>
  <td class="muted">${h(names.get(b.created_by) ?? b.created_by ?? "")} · ${fmtDate(b.created_at)}</td>
  <td><form method="post" action="/g/${h(guild.id)}/blocks/${h(b.discord_id)}/delete"><button class="small">Unblock</button></form></td>
</tr>`).join("");
    return `<section class="card"><h2>Blocked from applying</h2>
${blocks.length ? `<table><thead><tr><th>User</th><th>Reason</th><th>Added</th><th></th></tr></thead><tbody>${rows}</tbody></table>` : `<p class="muted">Nobody is blocked.</p>`}
<p class="muted small">Blocked users can't send applications or roster edits in any tournament here, but can still play on someone else's team. Block someone from a team on the Registrations page, or by ID here.</p>
<form method="post" action="/g/${h(guild.id)}/blocks" class="inline-form">
  <input name="discord_id" inputmode="numeric" maxlength="25" placeholder="Discord user ID" required>
  <input name="reason" maxlength="500" placeholder="Reason (optional)">
  <button class="danger">Block</button>
</form></section>`;
}

export function bansPage({ user, guild, flash, bans, blocks, names }) {
    const rows = bans.map(b => `<tr>
  <td>${b.game_id ? `<code>${h(b.game_id)}</code>` : "—"}</td>
  <td>${b.discord_id ? h(names.get(b.discord_id) ?? b.discord_id) : "—"}</td>
  <td>${h(b.reason ?? "")}</td>
  <td class="muted">${h(names.get(b.created_by) ?? b.created_by ?? "")} · ${fmtDate(b.created_at)}</td>
  <td><form method="post" action="/g/${h(guild.id)}/bans/${b.id}/delete" data-confirm="Lift this ban?"><button class="danger small">Lift</button></form></td>
</tr>`).join("");
    return layout({
        title: "Ban list", user, guild, flash,
        crumbs: [[guild.name, base(guild)], ["Ban list"]],
        nav: guildNav(guild, "bans"),
        body: `<h1>Ban list</h1>
<div class="split">
<section class="card grow"><h2>Banned from tournaments</h2>
${bans.length ? `<table><thead><tr><th>Player ID</th><th>Discord</th><th>Reason</th><th>Added</th><th></th></tr></thead><tbody>${rows}</tbody></table>` : `<p class="muted">Nobody is banned.</p>`}
<p class="muted small">Teams with a banned player or captain are denied automatically when they register or edit their roster.</p></section>
<section class="card side"><h2>Add ban</h2>
<form method="post" action="/g/${h(guild.id)}/bans" class="stack">
  <label>PUBG player ID<input name="game_id" inputmode="numeric" maxlength="15"></label>
  <label>Discord user ID<input name="discord_id" inputmode="numeric" maxlength="25"></label>
  <label>Reason<input name="reason" maxlength="500"></label>
  <button class="danger">Ban</button>
</form><p class="muted small">Fill in either or both IDs.</p></section></div>
${blocksSection(guild, blocks, names)}`,
    });
}

// ---------- server: staff & permissions ----------

export function staffPage({ user, guild, flash, staff, masterId, names, roleMembers, permissions }) {
    const url = `${base(guild)}/staff`;
    const name = id => h(names.get(id) ?? "member who left");
    const boxes = (selected = []) => Object.entries(permissions).map(([key, label]) =>
        `<label class="check"><input type="checkbox" name="perm_${key}" value="1"${selected.includes(key) ? " checked" : ""}> ${h(label)}</label>`).join("");
    const listed = new Set([masterId, ...staff.map(s => s.user_id)]);
    const waiting = roleMembers.filter(m => !listed.has(m.id));
    const rows = staff.map(s => `<details class="card staff-row">
  <summary><strong>${name(s.user_id)}</strong> <span class="muted small">${s.permissions.length ? s.permissions.map(p => h(p)).join(", ") : "view only"}</span></summary>
  <form method="post" action="${url}/${h(s.user_id)}" class="stack">${boxes(s.permissions)}<div class="actions"><button class="small">Save</button></div></form>
  <form method="post" action="${url}/${h(s.user_id)}/delete" data-confirm="Remove ${name(s.user_id)} from the panel?"><button class="small danger">Remove from staff</button></form>
</details>`).join("");
    return layout({
        title: "Staff", user, guild, flash,
        crumbs: [[guild.name, base(guild)], ["Staff"]],
        nav: guildNav(guild, "staff"),
        body: `<h1>Staff</h1>
<p class="muted small">Choose who can use the panel for this server and what each person may do. Someone with nothing ticked can look but not change anything. Everyone can claim their own schedule slots.</p>
<div class="split">
<div class="grow">
  <section class="card"><h2>Master</h2>
    ${masterId ? `<p><strong>${name(masterId)}</strong> has every permission and manages this list.</p>`
        : `<p class="flash err">No master yet. Until the server owner sets one with <code>/botmanager master</code>, everyone with the bot manager role has full access and this list isn't used.</p>`}
    <p class="muted small">The master is changed with <code>/botmanager master</code> by the server owner or the current master. The bot's developer always has full access, to help with setup.</p></section>
  ${rows || `<section class="card"><p class="muted">No staff added yet.</p></section>`}
</div>
<aside class="side wide-side">
  <section class="card"><h2>Add staff</h2>
    <form method="post" action="${url}" class="stack"><label>Member<input name="member" placeholder="Username or user ID" required></label>${boxes([])}<button class="primary">Add</button></form></section>
  ${masterId && waiting.length ? `<section class="card"><h2>Bot manager role, no access</h2><p class="muted small">These members have the bot manager role but aren't on the staff list, so they can't use the panel. Add them with the permissions they need.</p>
    <ul class="plain">${waiting.map(m => `<li>@${h(m.displayName)} <span class="muted small">${h(m.user.username)}</span></li>`).join("")}</ul></section>` : ""}
</aside></div>`,
    });
}

// ---------- server: results sheet templates ----------

export function sheetsPage({ user, guild, flash, templates }) {
    const url = `${base(guild)}/sheets`;
    const cards = templates.map(tp => `<a class="template-card" href="${url}/${tp.id}">
  <img src="${url}/${tp.id}/preview.png?v=${new Date(tp.updated_at).getTime()}" alt="" loading="lazy">
  <span><strong>${h(tp.name)}</strong><span class="muted small">${tp.kind === "teamlist" ? "Team list" : "Results sheet"} · ${tp.width}×${tp.height}</span></span></a>`).join("");
    return layout({
        title: "Results sheets", user, guild, flash,
        crumbs: [[guild.name, base(guild)], ["Results sheets"]],
        nav: guildNav(guild, "sheets"),
        body: `<h1>Results sheets</h1>
<p class="muted small">Upload a background for each part of a tournament (group stage, semi-finals, finals ...). <b>Results sheets</b>: the bot writes the results onto it, one sheet per game and one overall sheet per group. <b>Team lists</b>: a logo and name tile for every team in a stage, e.g. the grand finals line-up. After uploading, open a template to line it up with your design.</p>
<section class="card">
  <h2>Upload a template</h2>
  <form method="post" action="${url}/upload" class="inline-form" data-upload>
    <input name="name" placeholder="Name, e.g. Group stage" maxlength="80" required>
    <select name="kind" aria-label="Template type"><option value="results">Results sheet</option><option value="teamlist">Team list</option></select>
    <input type="file" name="file" accept="image/png,image/jpeg,image/webp" required>
    <button class="primary">Upload</button>
  </form>
  <p class="muted small">PNG, JPG or WebP up to 10 MB. Positions start from the 18-slot Winter Wonderland layouts and scale to your image's size.</p>
</section>
${templates.length ? `<div class="template-grid">${cards}</div>` : `<section class="card"><p class="muted">No templates yet.</p></section>`}`,
    });
}

function teamListEditor(url, template) {
    const L = template.layout, g = L.grid;
    const n = (name, label, value, step = 1) => `<label>${h(label)}<input type="number" step="${step}" name="${name}" value="${h(value)}"></label>`;
    const box = (name, label, on) => `<label class="check"><input type="checkbox" name="${name}" value="1"${on ? " checked" : ""}> ${h(label)}</label>`;
    return `<form method="post" action="${url}" class="stack">
  <section class="card"><h2>Tiles</h2><label>Name<input name="name" maxlength="80" value="${h(template.name)}"></label>
    <div class="grid-form pair">${n("grid_left", "First tile left (x)", g.left, 0.5)}${n("grid_colStep", "Tile to tile spacing", g.colStep, 0.1)}
    ${n("grid_columns", "Tiles per row", g.columns)}${n("grid_tileWidth", "Tile width", g.tileWidth, 0.5)}
    ${n("grid_tileHeight", "Logo square height", g.tileHeight, 0.5)}${n("grid_stripOffset", "Name strip centre (from tile top)", g.stripOffset, 0.5)}
    ${n("grid_nameWidth", "Name max width", g.nameWidth, 0.5)}</div>
    <label>Row tops (y of each row's square, comma separated)<input name="grid_rowTops" value="${h(g.rowTops.join(", "))}"></label>
    <p class="muted small">${g.columns * g.rowTops.length} tiles. Teams fill left to right, top to bottom, in name order.</p></section>
  <section class="card"><h2>Text &amp; logos</h2><div class="grid-form pair">${n("font_size", "Name size", L.font.size)}<label>Colour<input type="color" name="font_color" value="${h(L.font.color)}"></label></div>
    ${box("font_uppercase", "Team names in capitals", L.font.uppercase !== false)}
    <div class="grid-form pair">${box("logo_enabled", "Show team logos", L.logo?.enabled !== false)}${n("logo_size", "Logo size", L.logo?.size ?? 130)}</div></section>
  <section class="card"><h2>Date</h2>${box("date_enabled", "Print the date", L.date?.enabled)}
    <div class="grid-form pair">${n("date_x", "x", L.date?.x ?? 80)}${n("date_y", "y", L.date?.y ?? 1012)}${n("date_size", "Size", L.date?.size ?? 30)}</div></section>
  <section class="card"><h2>Caption</h2>${box("caption_enabled", "Write a caption, e.g. the stage name", L.caption?.enabled)}
    <label>Text ({stage}; \\n for a new line)<input name="caption_text" maxlength="120" value="${h(L.caption?.text ?? "{stage}")}"></label>
    <div class="grid-form pair">${n("caption_x", "Centre x", L.caption?.x ?? 0)}${n("caption_y", "Centre y", L.caption?.y ?? 0)}${n("caption_size", "Size", L.caption?.size ?? 64)}${n("caption_rotation", "Tilt (degrees)", L.caption?.rotation ?? 0, 0.5)}
    <label>Colour<input type="color" name="caption_color" value="${h(L.caption?.color ?? L.font.color)}"></label></div></section>
  <button class="primary">Save &amp; update preview</button>
</form>`;
}

export function sheetEditorPage({ user, guild, flash, template }) {
    const url = `${base(guild)}/sheets/${template.id}`;
    const teamList = template.kind === "teamlist";
    const L = template.layout;
    const n = (name, label, value, step = 1) => `<label>${h(label)}<input type="number" step="${step}" name="${name}" value="${h(value)}"></label>`;
    const box = (name, label, on) => `<label class="check"><input type="checkbox" name="${name}" value="1"${on ? " checked" : ""}> ${h(label)}</label>`;
    const column = (c, i) => `<fieldset class="card"><legend>Column ${i + 1} (x positions)</legend><div class="grid-form pair">
  ${n(`c${i}_pos`, "Position (centre)", c.pos)}${n(`c${i}_logo`, "Logo (centre)", c.logo ?? c.name - 30)}
  ${n(`c${i}_name`, "Team name (start)", c.name)}${n(`c${i}_nameWidth`, "Team name max width", c.nameWidth)}
  ${n(`c${i}_wins`, "WWCD (centre)", c.wins)}${n(`c${i}_place`, "Place (centre)", c.place)}
  ${n(`c${i}_kills`, "Kills (centre)", c.kills)}${n(`c${i}_total`, "Total (centre)", c.total)}
</div></fieldset>`;
    const stamp = new Date(template.updated_at).getTime();
    const body = `<div class="row-between"><h1>${h(template.name)}</h1>
  <form method="post" action="${url}/delete" data-confirm="Delete this template? Stages using it go back to the tournament default."><button class="danger">Delete</button></form></div>
<div class="split">
<section class="grow">
  <div class="card preview-card">
    <div class="row-between"><h2>Preview</h2><div class="actions">${teamList
        ? `<a class="button small" href="${url}/preview.png?v=${stamp}" target="_blank">Full size</a>`
        : `<a class="button small" href="${url}/preview.png?kind=overall&v=${stamp}" target="_blank">Overall</a>
      <a class="button small" href="${url}/preview.png?kind=game&v=${stamp}" target="_blank">Game</a>`}</div></div>
    <img class="sheet-preview" src="${url}/preview.png?kind=overall&v=${stamp}" alt="Preview with sample teams">
    <p class="muted small">Sample teams and numbers. Save to update the preview. Positions are in pixels on the ${template.width}×${template.height} image.</p>
  </div>
</section>
<aside class="side wide-side">${teamList ? teamListEditor(url, template) : `<form method="post" action="${url}" class="stack">
  <section class="card"><h2>Rows</h2><label>Name<input name="name" maxlength="80" value="${h(template.name)}"></label>
    <div class="grid-form pair">${n("rows_top", "First row top (y)", L.rows.top, 0.5)}${n("rows_height", "Row height", L.rows.height, 0.5)}
    ${n("rows_step", "Row to row spacing", L.rows.step, 0.005)}${n("rows_perColumn", "Rows per column", L.rows.perColumn)}</div>
    ${box("numberEmpty", "Number empty slots too", L.numberEmpty !== false)}</section>
  ${L.columns.map(column).join("")}
  <section class="card"><h2>Text</h2><div class="grid-form pair">${n("font_size", "Text size", L.font.size)}<label>Colour<input type="color" name="font_color" value="${h(L.font.color)}"></label></div>
    ${box("font_uppercase", "Team names in capitals", L.font.uppercase !== false)}
    <div class="grid-form pair">${box("logo_enabled", "Show team logos", L.logo?.enabled !== false)}${n("logo_size", "Logo size", L.logo?.size ?? 44)}</div></section>
  <section class="card"><h2>Date</h2>${box("date_enabled", "Print the date", L.date?.enabled)}
    <div class="grid-form pair">${n("date_x", "x", L.date?.x ?? 80)}${n("date_y", "y", L.date?.y ?? 1012)}${n("date_size", "Size", L.date?.size ?? 30)}</div></section>
  <section class="card"><h2>Caption</h2>${box("caption_enabled", "Write a caption, e.g. the group name on the sign", L.caption?.enabled)}
    <label>Text ({stage}, {group}, {game}; \\n for a new line)<input name="caption_text" maxlength="120" value="${h(L.caption?.text ?? "{group}")}"></label>
    <div class="grid-form pair">${n("caption_x", "Centre x", L.caption?.x ?? 0)}${n("caption_y", "Centre y", L.caption?.y ?? 0)}${n("caption_size", "Size", L.caption?.size ?? 64)}${n("caption_rotation", "Tilt (degrees)", L.caption?.rotation ?? 0, 0.5)}
    <label>Colour<input type="color" name="caption_color" value="${h(L.caption?.color ?? L.font.color)}"></label></div></section>
  <button class="primary">Save &amp; update preview</button>
</form>`}</aside></div>`;
    return layout({ title: template.name, user, guild, flash, crumbs: [[guild.name, base(guild)], ["Results sheets", `${base(guild)}/sheets`], [template.name]], nav: guildNav(guild, "sheets"), body });
}

// ---------- tournament: VIP slots ----------

export function vipPage({ ctx, t, stages, tickets, names, channels, categories, roles }) {
    const url = `${base(ctx.guild, t)}/vip`;
    const rows = stages.map(s => `<tr>
  <td>${h(s.name)}${s.onSale ? ` ${badge("On sale", "registration")}` : ""}<div class="muted small">${s.order === 1 ? "skips the waitlist" : "direct entry"}</div></td>
  <td><input name="price_${s.order}" value="${h(s.price)}" maxlength="40" placeholder="e.g. €7" class="short" aria-label="Price"></td>
  <td><input type="number" name="places_${s.order}" value="${h(s.places)}" min="0" max="64" class="num" aria-label="Places"></td>
  <td class="muted small">${s.sold} sold · ${s.open} in tickets · <b>${s.left} left</b></td>
</tr>`).join("");
    const STATUS = { open: "Open", paid: "Paid", closed: "Closed" };
    const ticketRows = tickets.map(x => `<tr>
  <td>${h(names.get(x.user_id) ?? "member who left")}</td><td>${h(x.team_name ?? "—")}</td>
  <td>${h(stages.find(s => s.order === x.stage_order)?.name ?? `Stage ${x.stage_order}`)}</td>
  <td>${badge(STATUS[x.status], x.status === "paid" ? "accepted" : x.status === "open" ? "pending" : "denied")}</td>
  <td>${x.status === "open" ? `<form method="post" action="${url}/tickets/${x.id}/close" data-confirm="Close this ticket without payment? Its place is freed and the channel deleted."><button class="small">Close</button></form>` : ""}</td>
</tr>`).join("");
    const select = (name, items, selected, empty, prefix = "") => `<select name="${name}"><option value="">${h(empty)}</option>${items.map(i => `<option value="${h(i.id)}"${i.id === selected ? " selected" : ""}>${prefix}${h(i.name)}</option>`).join("")}</select>`;
    const body = `<h1>VIP slots</h1>
<p class="muted small">Players press <b>Buy VIP slot</b> on the VIP message to open a private ticket. Only the next stage to be drawn is on sale, and tickets stop opening once its places are taken (open tickets hold a place). Staff press <b>Mark paid</b> in the ticket: in the first stage the team skips the waitlist; in a later stage it goes straight into that stage when it's drawn.</p>
${stages.some(s => s.onSale) ? "" : `<p class="flash err">Nothing is on sale right now${t.status === "draft" ? ": the group stage goes on sale when registration opens" : ["completed", "cancelled"].includes(t.status) ? ": the tournament is over" : ""}. The VIP message says so too.</p>`}
<div class="split">
<div class="grow">
  <section class="card"><h2>Prices and places</h2>
    <form method="post" action="${url}/stages" class="stack">
      <div class="scroll"><table class="compact"><thead><tr><th>Stage</th><th>Price</th><th>VIP places</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>
      <div class="actions"><button>Save</button></div>
    </form></section>
  <section class="card"><h2>Tickets</h2>${tickets.length
        ? `<div class="scroll"><table class="compact"><thead><tr><th>Buyer</th><th>Team</th><th>Stage</th><th>Status</th><th></th></tr></thead><tbody>${ticketRows}</tbody></table></div>`
        : `<p class="muted small">No tickets yet.</p>`}</section>
</div>
<aside class="side">
  <section class="card"><h2>VIP message</h2>${t.vip_message_id ? `<p class="muted small">Posted in <b>#${h(ctx.guild.channels.cache.get(t.vip_channel_id)?.name ?? "deleted channel")}</b>; it updates by itself.</p>` : `<p class="muted small">Not posted yet.</p>`}
    <form method="post" action="${url}/post" class="stack">${channelSelect("channel_id", channels, t.vip_channel_id)}<button>${t.vip_message_id ? "Post again" : "Post"}</button></form></section>
  <section class="card"><h2>Tickets</h2><form method="post" action="${url}/options" class="stack">
    <label>Category for ticket channels${select("category_id", categories, t.vip_category_id, "No category")}</label>
    <label>Staff role (sees tickets)${select("role_id", roles, t.vip_role_id, "Bot manager role", "@")}</label>
    <label>Payment details shown in the ticket<textarea name="note" rows="4" maxlength="1000" placeholder="Pay via PayPal: https://paypal.me/...">${h(t.vip_note ?? "")}</textarea></label>
    <button>Save</button></form></section>
</aside></div>`;
    return tournamentLayout({ ctx, t, active: "vip", title: "VIP slots", body });
}

// ---------- tournament: schedule ----------
// /calendar picks a mode (view or edit), each mode then asks for the stage, and the
// stage page shows only that section of the schedule.

const scheduleUrl = (ctx, t) => `${base(ctx.guild, t)}/calendar`;
const openSlots = s => s.days.reduce((n, d) => n + d.slots.filter(x => !x.user_id).length, 0);
const dayWhen = (day, i) => (day.starts_at ? formatDay(day.starts_at) : `Day ${i + 1}, no date yet`);
const gameList = (section, day) => {
    const times = gameTimes(section, day);
    return times.length ? `<span class="muted small">Games ${times.map(formatClock).join(" · ")}</span>` : "";
};

function mySlotsCard(schedule, me) {
    const mine = schedule.flatMap(s => s.days.flatMap(d => d.slots.filter(x => x.user_id === me)
        .map(x => `${SCHEDULE_ROLES[x.role]} · ${s.name} · ${d.starts_at ? formatDay(d.starts_at) : "no date yet"}`)));
    return `<section class="card"><h2>Your slots</h2>${mine.length ? `<ul class="plain">${mine.map(m => `<li>${h(m)}</li>`).join("")}</ul>` : `<p class="muted small">You haven't claimed anything yet.</p>`}</section>`;
}

function stageTabs(url, mode, schedule, current) {
    return `<nav class="tabs">${schedule.map(s => `<a class="tab${s.id === current ? " active" : ""}" href="${url}/${mode}/${s.id}">${h(s.name)}</a>`).join("")}</nav>`;
}

function slotChip(url, names, me, slot, edit) {
    const who = id => h(names.get(id) ?? "unknown member");
    if (slot.user_id) {
        const mine = slot.user_id === me;
        if (!mine && !edit) return `<span class="slot taken"><span>${who(slot.user_id)}</span></span>`;
        return `<form method="post" action="${url}/slots/${slot.id}/release" class="slot taken${mine ? " mine" : ""}"${mine ? "" : ` data-confirm="Take ${who(slot.user_id)} off this slot?"`}>
  <span>${who(slot.user_id)}</span><button class="link small" title="Release">${mine ? "Leave" : "Remove"}</button></form>`;
    }
    return `<div class="slot open"><form method="post" action="${url}/slots/${slot.id}/claim"><button class="small">Claim</button></form>${edit ? `
  <form method="post" action="${url}/slots/${slot.id}/delete"><button class="link small" title="Remove this slot" aria-label="Remove slot">×</button></form>` : ""}</div>`;
}

function slotRoles(url, names, me, day, edit) {
    return Object.entries(SCHEDULE_ROLES).map(([role, label]) => {
        const slots = day.slots.filter(s => s.role === role);
        return slots.length ? `<div class="slot-role"><span class="muted small">${h(label)}</span>${slots.map(s => slotChip(url, names, me, s, edit)).join("")}</div>` : "";
    }).join("");
}

const modeCrumb = (url, mode) => [["Schedule", url], [mode === "edit" ? "Edit" : "View", `${url}/${mode}`]];

export function scheduleHomePage({ ctx, t, schedule, me, canEdit }) {
    const url = scheduleUrl(ctx, t);
    const choice = (href, title, text) => `<a class="choice-card" href="${href}"><strong>${title}</strong><span class="muted small">${text}</span></a>`;
    const body = `<h1>Schedule</h1>
<div class="split">
<div class="grow"><div class="template-grid">
  ${choice(`${url}/view`, "View schedule", "See each stage's match days and staff, and claim the slots you'll cover.")}
  ${canEdit ? choice(`${url}/edit`, "Edit schedule", "Change a stage's dates, info lines and staff slots, or add and remove stages.") : ""}
</div></div>
<aside class="side">${mySlotsCard(schedule, me)}</aside></div>`;
    return tournamentLayout({ ctx, t, active: "calendar", title: "Schedule", body });
}

export function scheduleStagesPage({ ctx, t, schedule, me, mode, channels = [] }) {
    const url = scheduleUrl(ctx, t);
    const edit = mode === "edit";
    const card = s => {
        const open = openSlots(s);
        return `<a class="choice-card" href="${url}/${mode}/${s.id}">
  <span class="row-between"><strong>${h(s.name)}</strong><span class="team-badges">${s.live ? `<span class="badge badge-vip">Live</span>` : ""}<span class="badge ${open ? "badge-pending" : "badge-ok"}">${open ? `${open} open` : "Staffed"}</span></span></span>
  <span class="muted small">${s.days.length} match day${s.days.length === 1 ? "" : "s"}${s.days[0]?.starts_at ? ` · from ${h(formatDay(s.days[0].starts_at))}` : ""}</span></a>`;
    };
    const posted = t.schedule_message_id
        ? `<p class="muted small">Posted in <b>#${h(ctx.guild.channels.cache.get(t.schedule_channel_id)?.name ?? "deleted channel")}</b>; it updates by itself when you change the schedule.</p>`
        : `<p class="muted small">Not posted yet. Until it is, the schedule shows under the information message${t.info_message_id ? "" : " (once that's posted)"}.</p>`;
    const side = edit ? `<section class="card"><h2>Schedule message</h2>${posted}
    <form method="post" action="${url}/post" class="stack">${channelSelect("channel_id", channels, t.schedule_channel_id)}<button class="primary">${t.schedule_message_id ? "Update" : "Post schedule"}</button></form>
    ${t.schedule_message_id ? `<form method="post" action="${url}/unpost" data-confirm="Delete the schedule message from Discord?"><button class="link small danger-text">Remove from Discord</button></form>` : ""}</section>
  <section class="card"><h2>Add a stage</h2><form method="post" action="${url}/sections" class="stack"><input name="name" maxlength="60" placeholder="e.g. Quarter finals" required aria-label="Stage name"><button>Add</button></form></section>
  <section class="card"><h2>Dates</h2><p class="muted small">Give the first match day; the rest follow one a day, in order, at the same time (${h(zoneLabel())}). Change single days after.</p>
    <form method="post" action="${url}/dates" class="stack"><input type="datetime-local" name="first" required aria-label="First match day"><button>Fill in dates</button></form></section>
  <section class="card"><h2>Display</h2><form method="post" action="${url}/options" class="stack">
    <label>Note under the schedule<input name="note" maxlength="200" value="${h(t.schedule_note ?? "")}" placeholder="Games start at 20:00 CET every day!"></label>
    <label>Banner image link<input name="image_url" maxlength="500" value="${h(t.schedule_image_url ?? "")}" placeholder="https://..."></label>
    <label>Footer<input name="footer" maxlength="100" value="${h(t.schedule_footer ?? "")}" placeholder="by zero eSport x 6pm Esports"></label>
    <label class="check"><input type="checkbox" name="show_staff" value="1"${t.schedule_show_staff ? " checked" : ""}> List the staff for each day</label>
    <button>Save</button></form></section>
  <section class="card"><h2>Start over</h2><p class="muted small">Plan every stage again from the tournament's settings. Dates and staff claims are lost.</p>
    <form method="post" action="${url}/rebuild" data-confirm="Plan the schedule again from the tournament's settings? Every stage, date and staff claim is replaced."><button class="danger">Rebuild from settings</button></form></section>`
        : mySlotsCard(schedule, me);
    const note = edit ? " Set the times of each stage, then post the schedule to its channel." : "";
    const body = `<h1>${edit ? "Edit schedule" : "View schedule"}</h1>
<p class="muted small">Pick a stage.${note}</p>
<div class="split">
<div class="grow">${schedule.length ? `<div class="template-grid">${schedule.map(card).join("")}</div>` : `<section class="card"><p class="muted">No stages yet.${edit ? " Add one, or rebuild from the settings." : ""}</p></section>`}</div>
<aside class="side">${side}</aside></div>`;
    return tournamentLayout({ ctx, t, active: "calendar", title: edit ? "Edit schedule" : "Schedule", crumb: [["Schedule", url], [edit ? "Edit" : "View"]], body });
}

export function scheduleViewPage({ ctx, t, schedule, section, names, me, canEdit }) {
    const url = scheduleUrl(ctx, t);
    const day = (d, i) => `<div class="schedule-day">
  <div class="day-head"><strong>${h(dayWhen(d, i))} · ${h(dayTitle(section, d, i))}</strong>${gameList(section, d)}</div>
  <div class="slot-roles">${slotRoles(url, names, me, d, false)}</div></div>`;
    const lines = String(section.info_lines ?? "").split("\n").map(l => l.trim()).filter(Boolean);
    const info = lines.length || section.live ? `<ul class="plain">${lines.map(l => `<li>${h(l)}</li>`).join("")}${section.live ? `<li><span class="badge badge-vip">Live streamed</span>${section.stream_url ? ` <a href="${h(section.stream_url)}" target="_blank" rel="noopener">Watch on ${h(streamSite(section.stream_url))}</a>` : ""}</li>` : ""}</ul>` : "";
    const body = `<div class="row-between"><h1>${h(section.name)}</h1>${canEdit ? `<a class="button" href="${url}/edit/${section.id}">Edit this stage</a>` : ""}</div>
${stageTabs(url, "view", schedule, section.id)}
<div class="split">
<div class="grow"><section class="card">${info}
  <div class="schedule-days">${section.days.map(day).join("") || `<p class="muted">No match days.</p>`}</div>
</section></div>
<aside class="side">${mySlotsCard(schedule, me)}</aside></div>`;
    return tournamentLayout({ ctx, t, active: "calendar", title: section.name, crumb: [...modeCrumb(url, "view"), [section.name]], body });
}

export function scheduleEditPage({ ctx, t, schedule, section, names, me }) {
    const url = scheduleUrl(ctx, t);
    const roleOptions = Object.entries(SCHEDULE_ROLES).map(([v, l]) => `<option value="${v}">${h(l)}</option>`).join("");
    const day = (d, i) => {
        const open = d.slots.filter(s => !s.user_id).length;
        return `<div class="schedule-day">
  <div class="day-head">
    <form method="post" action="${url}/days/${d.id}" class="day-form">
      <input type="datetime-local" name="starts_at" value="${h(toInput(d.starts_at))}" aria-label="Date and time">
      <input name="label" value="${h(d.label ?? "")}" maxlength="100" placeholder="${h(dayTitle(section, { ...d, label: "" }, i))}" aria-label="Group">
      <button class="small">Save</button></form>
    <span class="muted small">${h(dayTitle(section, d, i))} · ${h(dayWhen(d, i))} · ${open ? `${open} open` : "fully staffed"}</span>
    <form method="post" action="${url}/days/${d.id}/delete" data-confirm="Remove this match day and its staff slots?" class="push-right"><button class="link small danger-text">Remove day</button></form>
  </div>
  ${gameList(section, d)}
  <div class="slot-roles">${slotRoles(url, names, me, d, true)}</div>
  <form method="post" action="${url}/days/${d.id}/slots" class="day-form"><select name="role" aria-label="Role">${roleOptions}</select><button class="small">Add slot</button></form></div>`;
    };
    // Undated stages start the day after the previous stage ends, at the same time.
    const before = schedule.slice(0, schedule.findIndex(s => s.id === section.id)).flatMap(s => s.days).filter(d => d.starts_at).at(-1);
    const firstDefault = section.days[0]?.starts_at ?? (before ? Number(before.starts_at) + 24 * 60 * 60 * 1000 : null);
    const body = `<div class="row-between"><h1>${h(section.name)}</h1><a class="button" href="${url}/view/${section.id}">View this stage</a></div>
${stageTabs(url, "edit", schedule, section.id)}
<div class="split">
<div class="grow">
<p class="muted small">Every match day needs a host, a spectator and a results person; add more slots as needed (e.g. 3 spectators, 2 streamers).</p>
<section class="card">
  <form method="post" action="${url}/sections/${section.id}" class="stack">
    <div class="row-between"><input name="name" value="${h(section.name)}" maxlength="60" class="title-input" aria-label="Stage name">
      <label class="check"><input type="checkbox" name="live" value="1"${section.live ? " checked" : ""}> Live streamed</label></div>
    <label>Stream link (shown when live streamed)<input name="stream_url" maxlength="300" value="${h(section.stream_url ?? "")}" placeholder="https://twitch.tv/yourchannel"></label>
    <div class="actions">
      <label>Games per day<input type="number" name="games" min="1" max="20" value="${h(section.games ?? 4)}" required class="short"></label>
      <label>Minutes between games<input type="number" name="game_minutes" min="5" max="240" value="${h(section.game_minutes ?? 40)}" required class="short"></label>
    </div>
    <textarea name="lines" rows="3" maxlength="600" placeholder="One line each, e.g. 18 teams + 2 vips / lobby">${h(section.info_lines ?? "")}</textarea>
    <div class="actions"><button class="small">Save stage</button></div>
  </form>
  <div class="schedule-days">${section.days.map(day).join("")}</div>
  <div class="actions"><form method="post" action="${url}/sections/${section.id}/days"><button class="small">Add match day</button></form>
    <form method="post" action="${url}/sections/${section.id}/delete" data-confirm="Remove ${h(section.name)} and its match days from the schedule?"><button class="small danger">Remove stage</button></form></div>
</section></div>
<aside class="side"><section class="card"><h2>Date this stage</h2>
  <p class="muted small">${section.days.length} match day${section.days.length === 1 ? "" : "s"}, one group per day. Pick the first day and its first game; the next groups follow on the days after, at the same time (${h(zoneLabel())}).</p>
  <form method="post" action="${url}/sections/${section.id}/dates" class="stack">
    <label>First game of the first day<input type="datetime-local" name="first" required value="${h(toInput(firstDefault))}"></label>
    <label>Days between match days<input type="number" name="every" min="0" max="14" value="1" required></label>
    <button>Set dates</button></form></section></aside></div>`;
    return tournamentLayout({ ctx, t, active: "calendar", title: `Edit ${section.name}`, crumb: [...modeCrumb(url, "edit"), [section.name]], body });
}

// ---------- tournament: overview ----------

function statusActions(guild, t) {
    const action = (value, label, kind = "", confirm = "") => `<form method="post" action="${base(guild, t)}/status"${confirm ? ` data-confirm="${h(confirm)}"` : ""}>
  <input type="hidden" name="action" value="${value}"><button class="${kind}">${h(label)}</button></form>`;
    const buttons = [];
    if (t.status === "draft") buttons.push(action("open", "Open registration", "primary"));
    if (t.status === "registration") buttons.push(action("close", "Close registration", "primary", "Close registration? Teams can't sign up or edit rosters after this."));
    if (t.status === "closed") {
        buttons.push(`<a class="button primary" href="${base(guild, t)}/draw">Draw groups</a>`);
        buttons.push(action("open", "Reopen registration"));
    }
    if (!["completed", "cancelled"].includes(t.status)) buttons.push(action("cancel", "Cancel tournament", "danger", "Cancel this tournament for good?"));
    buttons.push(`<form method="post" action="${base(guild, t)}/delete" data-confirm="Delete ${h(t.name)} and everything in it (teams, groups, results, its group channels and roles)? This can't be undone.">
  <button class="danger">Delete</button></form>`);
    return `<div class="actions">${buttons.join("")}</div>`;
}

const NEXT_STEPS = {
    draft: "Post the sign-up message, rules and information under Discord messages, then open registration.",
    registration: "Teams are signing up. Verify them under Registrations and review roster changes.",
    closed: "Registration is closed. Draw the groups under Groups & results when you're ready.",
    in_progress: "The tournament is running. Enter results under Groups & results.",
    completed: "This tournament is finished.",
    cancelled: "This tournament was cancelled.",
};

export function overviewPage({ ctx, t, counts, requestCount, logChannelId, schedule }) {
    const url = base(ctx.guild, t);
    const check = (done, label, href) => `<li class="${done ? "done" : ""}">${icon(done ? "check-circle" : "circle-dashed")}<a href="${href}">${h(label)}</a></li>`;
    const body = `<div class="row-between"><h1>${h(t.name)} ${badge(STATUS_LABELS[t.status], t.status)}</h1>${statusActions(ctx.guild, t)}</div>
<div class="stats">
  <a href="${url}/teams?tab=accepted"><b>${counts.accepted}</b>/${h(t.max_teams)}<span>accepted</span></a>
  <a href="${url}/teams?tab=pending"><b>${counts.pending}</b><span>awaiting verification</span></a>
  <a href="${url}/teams?tab=waitlisted"><b>${counts.waitlisted}</b><span>waitlisted</span></a>
  <a href="${url}/teams?tab=accepted"><b>${counts.vipUsed}</b>/${h(t.vip_tickets)}<span>VIP tickets used</span></a>
  <a href="${url}/requests"><b>${requestCount}</b><span>roster changes</span></a>
</div>
<div class="split">
<section class="card grow"><h2>Next step</h2><p>${h(NEXT_STEPS[t.status])}</p>
  ${t.registration_opens_at ? `<p class="muted small">Registration opens automatically ${h(formatTime(t.registration_opens_at))}.</p>` : ""}
  ${t.registration_closes_at ? `<p class="muted small">Registration closes automatically ${h(formatTime(t.registration_closes_at))}.</p>` : ""}
</section>
<section class="card side"><h2>Setup checklist</h2><ul class="checklist">
  ${check(schedule.days && !schedule.undated, schedule.days && schedule.undated ? `Create schedule (${schedule.undated} day${schedule.undated === 1 ? "" : "s"} without a time)` : "Create schedule", `${url}/calendar/edit`)}
  ${check(t.schedule_message_id, "Schedule posted", `${url}/calendar/edit`)}
  ${check(t.signup_message_id, "Sign-up message posted", `${url}/messages`)}
  ${check(t.rules_message_id, "Rules posted", `${url}/messages`)}
  ${check(t.info_message_id, "Information posted", `${url}/messages`)}
  ${check(t.results_channel_id, "Results channel set", `${url}/settings`)}
  ${check(t.captain_role_id, "Captain role set", `${url}/settings`)}
  ${check(logChannelId, "Tournament logs channel set", `${base(ctx.guild)}/settings`)}
</ul></section></div>`;
    return tournamentLayout({ ctx, t, active: "overview", title: "Overview", crumb: [], body });
}

// ---------- tournament: registrations ----------

function playerTable(team, names) {
    const rows = team.players.map((p, i) => `<tr>
  <td>${i + 1}${i >= team.min_players ? ` <span class="muted small">sub</span>` : ""}</td>
  <td>${h(p.ign)}${ignHasTag(p.ign, team.tag) ? ` <span class="tagged" title="Has the team tag">${icon("tag")}</span>` : ""}</td>
  <td><code>${h(p.game_id)}</code></td>
  <td>${p.discord_id ? h(names.get(p.discord_id) ?? p.discord_id) : `<span class="muted">—</span>`}</td>
</tr>`).join("");
    return `<table class="compact"><thead><tr><th>#</th><th>In-game name</th><th>Player ID</th><th>Discord</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function blockControls(url, team, names, blocked) {
    const who = h(names.get(team.registered_by) ?? team.registered_by);
    if (blocked.has(team.registered_by)) {
        return `<form method="post" action="${url}/unblock" class="inline-form">
  ${badge("Applicant blocked", "bad")}<button>Unblock ${who}</button></form>`;
    }
    return `<details class="more"><summary>More actions</summary>
<form method="post" action="${url}/block" class="inline-form" data-confirm="Stop ${who} from sending applications and roster edits in every tournament here?">
  <input name="reason" placeholder="Reason for blocking (optional)" maxlength="500">
  <button class="danger">Block ${who} from applying</button>
</form></details>`;
}

function teamCard(guild, t, team, names, blocked, openId = null) {
    const url = `${base(guild, t)}/teams/${team.id}`;
    const active = ["pending", "accepted", "waitlisted"].includes(team.status);
    const canChange = ["draft", "registration", "closed"].includes(t.status);
    const check = (name, label, value) => `<label class="check"><input type="checkbox" name="${name}" value="1"${value ? " checked" : ""}> ${h(label)}</label>`;
    let controls = "";
    if (team.status === "pending" && canChange) {
        controls += `<form method="post" action="${url}/review" class="inline-form">
  ${check("level", "Level 30+", team.check_level)}${check("emulator", "No emulator", team.check_emulator)}${check("ingame_ban", "Not banned in game", team.check_ingame_ban)}
  <button name="action" value="save">Save checks</button>
  <button name="action" value="accept" class="primary">Accept</button>
</form>`;
    }
    if (active && canChange) {
        controls += `<form method="post" action="${url}/review" class="inline-form" data-confirm="Deny / remove ${h(team.name)}?">
  <input name="reason" placeholder="Reason (sent to the captain)" maxlength="500">
  <button name="action" value="deny" class="danger">${team.status === "pending" ? "Deny" : "Remove"}</button>
</form>
<form method="post" action="${url}/vip" class="inline-form">
  <input type="hidden" name="vip" value="${team.vip ? 0 : 1}">
  <button>${team.vip ? "Remove VIP ticket" : "Give VIP ticket"}</button>
</form>`;
    }
    if (team.status === "waitlisted" && !["completed", "cancelled"].includes(t.status)) {
        controls += `<form method="post" action="${url}/priority" class="inline-form">
  <input type="hidden" name="first" value="${team.queue_priority_at ? 0 : 1}">
  <button>${team.queue_priority_at ? "Back to normal waitlist order" : "Next in line for a free spot"}</button>
</form>`;
    }
    if (!active) {
        controls += `<form method="post" action="${url}/delete" class="inline-form" data-confirm="Delete the application from ${h(team.name)} for good?">
  <button class="danger">Delete application</button></form>`;
    }
    controls += blockControls(url, team, names, blocked);
    const kind = { pending: "pending", accepted: "ok", waitlisted: "wait", denied: "bad", withdrawn: "bad" }[team.status];
    // A compact row (logo, name, tag, badges, captain, player count); click to open the
    // roster and actions. Teams awaiting verification start open.
    const captain = h(names.get(team.captain_discord_id) ?? (team.is_bot ? "bot" : team.captain_discord_id));
    return `<details class="team" id="team-${team.id}"${team.status === "pending" || team.id === openId ? " open" : ""}>
  <summary class="team-row">
    ${team.logo_url ? `<img class="logo" src="${h(team.logo_url)}" alt="" referrerpolicy="no-referrer">` : `<span class="logo noicon">${h(team.tag.slice(0, 3))}</span>`}
    <span class="team-name"><strong>${h(team.name)}</strong> <span class="muted">[${h(team.tag)}]</span></span>
    <span class="team-meta muted small">${icon("users-three")} ${team.players.length} · ${icon("crown")} ${captain}</span>
    <span class="team-badges">${team.vip ? badge("VIP", "vip") : ""}${team.is_bot ? badge("Bot", "draft") : ""}${badge(TEAM_STATUS_LABELS[team.status], kind)}</span>
  </summary>
  <div class="team-body">
    <div class="muted small">Captain ${captain}${team.registered_by !== team.captain_discord_id ? ` · applied by ${h(names.get(team.registered_by) ?? team.registered_by)}` : ""} · registered ${fmtDate(team.registered_at)}${team.status_reason ? ` · ${h(team.status_reason)}` : ""}</div>
    ${playerTable({ ...team, min_players: t.min_players }, names)}
    ${controls}
  </div>
</details>`;
}

export const TEAM_TABS = {
    pending: { label: "Awaiting verification", statuses: ["pending"], empty: "No teams are waiting for verification." },
    accepted: { label: "Accepted", statuses: ["accepted"], empty: "No teams accepted yet." },
    waitlisted: { label: "Waitlist", statuses: ["waitlisted"], empty: "Nobody is on the waitlist.", note: "VIP teams first, then in the order they were verified. They're promoted automatically when a slot opens." },
    inactive: { label: "Denied / withdrawn", statuses: ["denied", "withdrawn"], empty: "No denied or withdrawn applications." },
};

export function teamsPage({ ctx, t, teams, tab, names, blocked, openId = null }) {
    const url = `${base(ctx.guild, t)}/teams`;
    const tabs = Object.entries(TEAM_TABS).map(([key, info]) => {
        const n = teams.filter(team => info.statuses.includes(team.status)).length;
        return `<a href="${url}?tab=${key}" class="tab ${key === tab ? "active" : ""}">${h(info.label)} <span class="count">${n}</span></a>`;
    }).join("");
    const info = TEAM_TABS[tab];
    const list = teams.filter(team => info.statuses.includes(team.status));
    const pending = teams.filter(team => team.status === "pending");
    const bulk = tab === "pending" && pending.length && ["draft", "registration", "closed"].includes(t.status) ? `<section class="card">
  <div class="row-between"><h2>Verify faster</h2><a class="button primary" href="${base(ctx.guild, t)}/verify">Open verification queue</a></div>
  <p class="muted small">The queue shows one team at a time with copy buttons, a Midasbuy link, automatic warnings and keyboard shortcuts. Or tick teams you've already checked and accept them together (this marks all three checks as done).</p>
  <form method="post" action="${base(ctx.guild, t)}/teams/bulk-accept" data-confirm="Accept the ticked teams and mark all their checks as done?">
    <div class="scroll"><table class="compact"><thead><tr><th></th><th>Team</th><th>Players</th><th>Registered</th></tr></thead><tbody>
    ${pending.map(team => `<tr><td><input type="checkbox" name="team_ids" value="${team.id}" aria-label="Select ${h(team.name)}"></td><td>${h(team.name)} <span class="muted">[${h(team.tag)}]</span></td><td>${team.players.length}</td><td class="muted">${fmtDate(team.registered_at)}</td></tr>`).join("")}
    </tbody></table></div>
    <button class="primary">Accept ticked teams</button>
  </form>
</section>` : "";
    const body = `<h1>Registrations</h1>
<nav class="tabs">${tabs}</nav>
${bulk}
${info.note ? `<p class="muted small">${h(info.note)}</p>` : ""}
${list.length ? list.map(team => teamCard(ctx.guild, t, team, names, blocked, openId)).join("") : `<section class="card"><p class="muted">${h(info.empty)}</p></section>`}`;
    return tournamentLayout({ ctx, t, active: "teams", title: "Registrations", body });
}

function requestCard(guild, t, request, names) {
    const r = request.roster;
    const team = { tag: r.tag, players: r.players.map(p => ({ ign: p.ign, game_id: p.gameId, discord_id: p.discordId })), min_players: t.min_players };
    return `<article class="team">
  <div><strong>${h(request.team_name)}</strong> → <strong>${h(r.name)}</strong> <span class="muted">[${h(r.tag)}]</span>
  <div class="muted small">Requested by ${h(names.get(request.requested_by) ?? request.requested_by)} · ${fmtDate(request.created_at)} · captain ${h(names.get(r.captainId) ?? r.captainId)}</div></div>
  ${playerTable(team, names)}
  <form method="post" action="${base(guild, t)}/requests/${request.id}" class="inline-form">
    <button name="action" value="approve" class="primary">Approve</button>
    <button name="action" value="deny" class="danger">Deny</button>
  </form>
</article>`;
}

export function requestsPage({ ctx, t, requests, names }) {
    const body = `<h1>Roster changes</h1>
<p class="muted small">Changes captains asked for after their team was accepted or waitlisted. The current roster stays until you approve. The proposed roster is shown.</p>
${requests.length ? requests.map(r => requestCard(ctx.guild, t, r, names)).join("") : `<section class="card"><p class="muted">No roster changes waiting.</p></section>`}`;
    return tournamentLayout({ ctx, t, active: "requests", title: "Roster changes", body });
}

// ---------- tournament: groups & results ----------

function groupDot(stage, group) {
    if (stage.group_count <= 1) return "";
    return `<span class="dot dot-${Math.min(group.group_number, 17)}" aria-hidden="true"></span>`;
}

function spaceCard(ctx, t, stage) {
    const url = `${base(ctx.guild, t)}/stages/${stage.id}/spaces`;
    const channel = id => (id ? ctx.guild.channels?.cache?.get(id) : null);
    const role = id => (id ? ctx.guild.roles?.cache?.get(id) : null);
    const rows = stage.groups.map(g => {
        const cell = (thing, prefix) => (thing ? `${prefix}${h(thing.name)}` : `<span class="muted">missing</span>`);
        return `<tr><td>${groupDot(stage, g)}${h(groupLabel(stage, g))}</td><td>${cell(role(g.role_id), "@")}</td>${[g.announce_channel_id, g.results_channel_id, g.room_channel_id, g.chat_channel_id].map(id => `<td>${cell(channel(id), "#")}</td>`).join("")}</tr>`;
    }).join("");
    const live = stage.status !== "completed";
    return `<section class="card">
  <div class="row-between"><h2>Discord space</h2>
  ${live ? `<div class="actions">
    <form method="post" action="${url}"><input type="hidden" name="action" value="build"><button>Create / repair</button></form>
    <form method="post" action="${url}"><input type="hidden" name="action" value="sync"><button>Re-sync captains</button></form>
    <form method="post" action="${url}" data-confirm="Delete this stage's group roles and channels? Chat history in them is lost."><input type="hidden" name="action" value="delete"><button class="danger">Delete</button></form>
  </div>` : ""}</div>
  <p class="muted small">Each group gets a role for its captains and four channels (announcements, results, room ID: read-only for captains; chat), separated by divider channels only staff see. They're created when the groups are drawn, kept in order, and removed when the stage ends.</p>
  <div class="scroll"><table class="compact"><thead><tr><th>Group</th><th>Role</th><th>Announcements</th><th>Results</th><th>Room ID</th><th>Chat</th></tr></thead><tbody>${rows}</tbody></table></div>
</section>`;
}

// gamesUrl: when given, stages that haven't finished get an editable games count.
function planTable(plan, gamesUrl = null) {
    const games = s => (gamesUrl && s.id && s.status !== "completed"
        ? `<form method="post" action="${gamesUrl}/stages/${s.id}/games" class="inline-form tight"><input type="number" name="games" min="1" max="20" value="${h(s.games)}" class="num" aria-label="Games in ${h(s.name)}"><button class="small">Set</button></form>`
        : h(s.games));
    return `<table><thead><tr><th>Stage</th><th>Groups</th><th>Qualify per group</th><th>Wildcards</th><th>Games</th></tr></thead><tbody>${plan.map(s => `<tr>
  <td>${h(s.name)}</td><td>${h(s.groupCount ?? s.group_count)}</td><td>${h((s.advancePerGroup ?? s.advance_per_group) || "—")}</td><td>${h(s.wildcards || "—")}</td><td>${games(s)}</td>
</tr>`).join("")}</tbody></table>`;
}

export function drawPage({ ctx, t, preview, stages, teamNames }) {
    const url = base(ctx.guild, t);
    const drawn = stages.length > 0;
    const button = preview.blocker
        ? `<p class="flash err">${h(preview.blocker)}</p>`
        : `<form method="post" action="${url}/draw" data-confirm="${drawn ? "Redraw every group? The current draw is thrown away." : "Draw groups now? Settings lock and the tournament starts."}">
  <button class="primary">${drawn ? "Redraw groups" : "Draw groups"}</button></form>`;
    const stageList = stages.map(s => `<section class="card">
  <div class="row-between"><h2>${h(s.name)} ${badge(s.status, s.status)} ${badge(VISIBILITY_LABELS[s.results_visibility], s.results_visibility)}</h2>
  ${s.groups.length ? `<a class="button" href="${url}/stages/${s.id}">Results</a>` : ""}</div>
  ${s.groups.length ? `<div class="groups">${s.groups.map(g => `<div class="group"><h4>${groupDot(s, g)}${h(groupLabel(s, g))} <span class="muted">(${g.teamIds.length})</span></h4><ol>${g.teamIds.map(id => `<li>${h(teamNames.get(id) ?? id)}</li>`).join("")}</ol></div>`).join("")}</div>` : `<p class="muted">Filled when the previous stage finishes.</p>`}
</section>`).join("");
    const body = `<h1>Groups &amp; results</h1>
<section class="card">
  <h2>${drawn ? "Draw" : "Plan"} for ${preview.teamCount} accepted teams</h2>
  ${preview.plan.length ? planTable(drawn ? stages : preview.plan, drawn ? url : null) : `<p class="muted">Not enough teams to plan stages.</p>`}
  ${drawn ? "" : `<p class="muted small">The finals play ${h(Number(t.finals_games) > 0 ? t.finals_games : t.games_per_stage)} games; change it with <b>Games in the finals</b> in <a href="${url}/settings">Settings</a>. After the draw each stage's games can be changed here until it finishes.</p>`}
  <p class="muted small">Up to ${h(t.teams_per_group)} teams per group. The top teams of each group go through; leftover slots go to the best of the rest (wildcards). ${drawn ? "You can redraw until the first result is entered." : ""}</p>
  ${t.status === "completed" ? "" : button}
</section>
${stageList}`;
    return tournamentLayout({ ctx, t, active: "groups", title: "Groups & results", body });
}

function standingsTable(standings, games) {
    const head = `<tr><th>#</th><th>Team</th>${Array.from({ length: games }, (_, i) => `<th>G${i + 1}</th>`).join("")}<th>WWCD</th><th>Place pts</th><th>Kills</th><th>Total</th></tr>`;
    const rows = standings.map(row => `<tr>
  <td>${row.rank}</td><td>${h(row.team?.name)}</td>
  ${Array.from({ length: games }, (_, i) => { const g = row.byGame[i + 1]; return `<td class="muted">${g ? `#${g.placement} · ${g.kills}k` : "—"}</td>`; }).join("")}
  <td>${row.wins}</td><td>${row.placementPoints}</td><td>${row.kills}</td><td><b>${row.total}</b></td>
</tr>`).join("");
    return `<div class="scroll"><table class="compact">${head}${rows}</table></div>`;
}

function teamListCard(ctx, t, stage) {
    const url = base(ctx.guild, t);
    const teamCount = stage.groups.reduce((sum, g) => sum + g.teamIds.length, 0);
    return `<section class="card">
  <div class="row-between"><h2>Team list</h2>${t.teamlist_template_id && teamCount ? `<div class="actions">
    <a class="button small" target="_blank" href="${url}/stages/${stage.id}/teamlist.png">Open</a>
    <form method="post" action="${url}/stages/${stage.id}/teamlist/post" class="inline-form"><select name="target"><option value="announce">Announcements channel</option><option value="results">Results channel</option></select><button class="small">Post</button></form></div>` : ""}</div>
  ${t.teamlist_template_id ? "" : `<p class="muted small">Pick a team list template in <a href="${url}/settings">Settings</a> to make a sheet of the ${teamCount} teams in this stage (logo and name each).</p>`}
  ${t.teamlist_template_id && teamCount ? `<p class="muted small">Every team in ${h(stage.name)} (${teamCount}) with its logo and name, e.g. to announce the finalists.</p>` : ""}
</section>`;
}

function sheetsCard(ctx, t, stage, templates) {
    const url = base(ctx.guild, t);
    const chosen = stage.sheet_template_id || t.sheet_template_id;
    const groups = stage.groups.map(g => {
        const played = [...new Set(g.standings.flatMap(r => Object.keys(r.byGame).map(Number)))].sort((a, b) => a - b);
        const links = [`<a class="button small" target="_blank" href="${url}/groups/${g.id}/sheet.png?kind=overall">Overall</a>`,
            ...played.map(n => `<a class="button small" target="_blank" href="${url}/groups/${g.id}/sheet.png?kind=game&amp;game=${n}">Game ${n}</a>`)].join("");
        return `<tr><td>${groupDot(stage, g)}${h(groupLabel(stage, g))}</td><td><div class="actions">${g.resultCount ? links : `<span class="muted small">No results yet</span>`}</div></td>
  <td>${g.resultCount ? `<form method="post" action="${url}/groups/${g.id}/sheets/post" class="inline-form">
    <select name="which"><option value="all">All games + overall</option><option value="overall">Overall only</option>${played.map(n => `<option value="game:${n}">Game ${n}</option>`).join("")}</select>
    <select name="target"><option value="results">Results channel</option><option value="group">Group channel</option></select>
    <button class="small">Post</button></form>` : ""}</td></tr>`;
    }).join("");
    return `<section class="card">
  <div class="row-between"><h2>Results sheets</h2>
    <form method="post" action="${url}/stages/${stage.id}/sheet-template" class="inline-form">${templateSelect("template_id", templates.filter(tp => tp.kind !== "teamlist"), stage.sheet_template_id, t.sheet_template_id ? "Tournament default" : "Pick a template…")}<button class="small">Use for this stage</button></form>
  </div>
  ${chosen ? "" : `<p class="flash err">No template chosen yet. Upload one under <a href="${base(ctx.guild)}/sheets">Results sheets</a>, then pick it here.</p>`}
  <p class="muted small">Open a sheet to download it, or post it to Discord. Game sheets show position, team, placement points, kills and total; the overall sheet adds wins.</p>
  <div class="scroll"><table class="compact"><thead><tr><th>Group</th><th>Sheets</th><th>Post to Discord</th></tr></thead><tbody>${groups}</tbody></table></div>
</section>`;
}

export function stagePage({ ctx, t, stage, templates = [] }) {
    const url = base(ctx.guild, t);
    const visibility = `<form method="post" action="${url}/stages/${stage.id}/visibility" class="inline-form">
  <select name="visibility">${Object.entries(VISIBILITY_LABELS).map(([v, label]) => `<option value="${v}"${v === stage.results_visibility ? " selected" : ""}>${h(label)}</option>`).join("")}</select>
  <button>Set visibility</button></form>`;
    const gamesForm = stage.status !== "completed" ? `<form method="post" action="${url}/stages/${stage.id}/games" class="inline-form">
  <input type="number" name="games" min="1" max="20" value="${h(stage.games)}" class="num" aria-label="Games in this stage"><button>Set games</button></form>` : "";
    const advance = stage.status === "active"
        ? `<form method="post" action="${url}/stages/${stage.id}/advance" data-confirm="Finish ${h(stage.name)}? Qualifiers are drawn into the next stage and results here lock.">
  <button class="primary">Finish stage &amp; advance</button></form>`
        : "";
    const groups = stage.groups.map(g => `<section class="card">
  <div class="row-between"><h2>${groupDot(stage, g)}${h(groupLabel(stage, g))} <span class="muted small">${g.resultCount}/${g.teamIds.length * stage.games} results</span></h2>
  ${stage.status === "active" ? `<a class="button" href="${url}/groups/${g.id}">Enter results</a>` : ""}</div>
  ${standingsTable(g.standings, stage.games)}
</section>`).join("");
    const body = `<div class="row-between"><h1>${h(stage.name)} ${badge(stage.status, stage.status)}</h1><div class="actions">${stage.status === "active" ? `<a class="button" href="${url}/stages/${stage.id}/room">Room info</a><a class="button" href="${url}/stages/${stage.id}/checkin">Check-in${stage.checkin_status === "open" ? " (open)" : ""}</a>` : ""}${gamesForm}${visibility}${advance}</div></div>
<p class="muted small">Visibility: <b>${h(VISIBILITY_LABELS[stage.results_visibility])}</b>. Public standings are posted to the results channel${t.results_channel_id ? "" : ` (none set yet: pick one in <a href="${url}/settings">Settings</a>)`} and update when you save results. Top ${h(stage.advance_per_group || "—")} per group${stage.wildcards ? ` + ${h(stage.wildcards)} wildcards` : ""} advance.</p>
${spaceCard(ctx, t, stage)}
${teamListCard(ctx, t, stage)}
${sheetsCard(ctx, t, stage, templates)}
${groups}`;
    return tournamentLayout({ ctx, t, active: "groups", title: stage.name, crumb: [["Groups & results", `${url}/draw`], [stage.name]], body });
}

export function groupPage({ ctx, t, detail }) {
    const url = base(ctx.guild, t);
    const { stage, group, results, standings, teams } = detail;
    const cell = (teamId, game) => results.find(r => r.team_id === teamId && r.game_number === game);
    const gameHeads = Array.from({ length: stage.games }, (_, i) => `<th colspan="2">Game ${i + 1}</th>`).join("");
    const subHeads = Array.from({ length: stage.games }, () => "<th>Place</th><th>Kills</th>").join("");
    const rows = teams.map(team => `<tr data-team="${team.id}">
  <td>${h(team.name)} <span class="muted">[${h(team.tag)}]</span></td>
  ${Array.from({ length: stage.games }, (_, i) => {
        const c = cell(team.id, i + 1);
        return `<td><input class="num" type="number" name="p_${team.id}_${i + 1}" min="1" max="${teams.length}" value="${h(c?.placement)}"></td>
  <td><input class="num" type="number" name="k_${team.id}_${i + 1}" min="0" max="99" value="${h(c?.kills)}"></td>`;
    }).join("")}
  <td class="total" data-total></td>
</tr>`).join("");
    const points = h(JSON.stringify(scoringFor(t)));
    const label = groupLabel(stage, group);
    const body = `<h1>${h(stage.name)} · ${label}</h1>
<section class="card">
  <p class="muted small">Enter each team's placement (1-${teams.length}) and kills per game. Leave a placement blank if the game hasn't been played. Totals update as you type; standings update when you save.</p>
  <form method="post" action="${url}/groups/${group.id}/results">
    <div class="scroll"><table class="results" data-points="${points}">
      <thead><tr><th rowspan="2">Team</th>${gameHeads}<th rowspan="2">Total</th></tr><tr>${subHeads}</tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
    <button class="primary">Save results</button>
  </form>
</section>
<section class="card"><h2>Standings (saved)</h2>${standingsTable(standings, stage.games)}</section>`;
    return tournamentLayout({
        ctx, t, active: "groups", title: label,
        crumb: [["Groups & results", `${url}/draw`], [stage.name, `${url}/stages/${stage.id}`], [label]],
        body,
    });
}

// ---------- tournament: check-in ----------

const CHECKIN_STATES = { in: ["Checked in", "ok"], waiting: ["Waiting", "pending"], late: ["Missed", "bad"], none: ["Not part of check-in", "draft"] };

export function checkinPage({ ctx, t, state, plan = new Map(), queue = [] }) {
    const { stage, groups, counts, waitlisted } = state;
    const url = `${base(ctx.guild, t)}/stages/${stage.id}/checkin`;
    const status = stage.checkin_status;
    const anySent = groups.some(g => g.checkin_opened_at || g.checkin_send_at);
    const firstOpen = groups.find(g => !g.checkin_opened_at && !g.checkin_send_at);
    const groupState = g => {
        const p = plan.get(g.id) ?? {};
        if (g.checkin_opened_at) {
            const deadline = Number(g.checkin_deadline ?? stage.checkin_deadline);
            return deadline > Date.now() ? `Open until ${formatTime(deadline)}` : "Closed";
        }
        if (g.checkin_send_at) return `Scheduled for ${formatTime(g.checkin_send_at)}`;
        if (!p.gameAt) return "No date on the schedule: send it by hand";
        if (!anySent) return `Waits for the first check-in (then opens ${formatTime(p.opensAt)})`;
        return Number(t.auto_checkin ?? 1) ? `Opens ${formatTime(p.opensAt)}` : "Automatic check-in is off";
    };
    const planCard = `<section class="card"><h2>Groups</h2>
  <div class="scroll"><table class="compact"><thead><tr><th>Group</th><th>First game</th><th>Check-in</th></tr></thead><tbody>
  ${groups.map(g => `<tr><td>${groupDot(stage, g)}${h(groupLabel(stage, g))}</td><td class="muted">${plan.get(g.id)?.gameAt ? h(formatTime(plan.get(g.id).gameAt)) : "Not on the schedule"}</td><td>${h(groupState(g))}</td></tr>`).join("")}
  </tbody></table></div>
  <p class="muted small">Send the first check-in yourself. After that each group's opens ${h(t.checkin_open_hours ?? 24)} h before its first game and lasts ${h(t.checkin_window_hours ?? 18)} h; replacements get ${h(t.checkin_replace_minutes ?? 60)} minutes (Settings).</p>
</section>
<section class="card"><h2>Next in line</h2>${queue.length
        ? `<ol class="plain">${queue.map(q => `<li>${h(q.name)} <span class="muted">[${h(q.tag)}]</span>${q.queue_priority_at ? ` ${badge("Put first", "vip")}` : q.vip ? ` ${badge("VIP", "vip")}` : ""}</li>`).join("")}</ol>
  <p class="muted small">Teams that miss check-in are replaced from here, in this order${stage.stage_order === 1 ? "" : " (only in the first stage)"}. Put a waitlisted team first from Registrations.</p>`
        : `<p class="muted small">The waitlist is empty, so missed spots stay open.</p>`}</section>`;
    const groupPicks = `<fieldset class="check-list"><legend class="muted small">Groups</legend>${groups.map(g => `<label class="check"><input type="checkbox" name="group_ids" value="${g.id}"${g === (firstOpen ?? groups[0]) ? " checked" : ""}> ${h(groupLabel(stage, g))}</label>`).join("")}</fieldset>`;
    const sendForm = `<form method="post" action="${url}/open" class="stack">
    ${groupPicks}
    <label>Message (game times, dates, anything captains need)<textarea name="text" rows="7" maxlength="3000" required placeholder="e.g. Group stage, Saturday 7 Dec&#10;Game 1 at 19:00 (Erangel), game 2 at 19:40 (Miramar)&#10;Room details are posted here 10 minutes before each game.">${h(stage.checkin_text ?? "")}</textarea></label>
    <div class="grid-form pair">
      <label>Check-in deadline (${h(zoneLabel())})<input type="datetime-local" name="deadline" value="${h(toInput(stage.checkin_deadline))}" required></label>
      <label>Replacement window (minutes)<input type="number" name="replacement_minutes" min="5" max="1440" value="${h(t.checkin_replace_minutes ?? 60)}"></label>
      <label>Send at (${h(zoneLabel())}, empty = now)<input type="datetime-local" name="send_at"></label>
    </div>
    <label class="check"><input type="checkbox" name="auto" value="1"${stage.checkin_auto === 0 ? "" : " checked"}> Remove teams automatically when they miss the deadline</label>
    <div><button class="primary">Send check-in</button></div>
    <p class="muted small">Teams in a group that already had check-in have to check in again.</p>
  </form>`;
    const controls = status === "none" ? "" : `<section class="card">
  <div class="row-between"><h2>Check-in ${badge(status === "open" ? "Open" : "Closed", status === "open" ? "registration" : "closed")}</h2>
  <div class="actions">
    <form method="post" action="${url}/repost"><button>Repost messages</button></form>
    <form method="post" action="${url}/run" data-confirm="Remove every team that missed its deadline now (and pull in replacements)?"><button>Remove late teams now</button></form>
    ${status === "open" ? `<form method="post" action="${url}/close" data-confirm="Close check-in? Nobody else is removed automatically."><button class="danger">Close check-in</button></form>` : ""}
  </div></div>
  <div class="stats">
    <a><b>${counts.in}</b>/${counts.total}<span>checked in</span></a>
    <a><b>${counts.waiting}</b><span>waiting</span></a>
    <a><b>${counts.late}</b><span>missed</span></a>
    <a><b>${waitlisted}</b><span>on the waitlist</span></a>
  </div>
  <p class="muted small">Deadline ${h(formatTime(stage.checkin_deadline))} (${h(zoneLabel())}). Replacements get ${h(stage.checkin_replacement_minutes)} minutes. Automatic removal is <b>${stage.checkin_auto ? "on" : "off"}</b>${stage.stage_order === 1 ? "" : "; replacements from the waitlist only happen in the first stage"}.</p>
  <div class="inline-form">
    <form method="post" action="${url}/extend" class="inline-form"><input type="datetime-local" name="deadline" value="${h(toInput(stage.checkin_deadline))}" required><button>Change deadline</button></form>
    <form method="post" action="${url}/auto" class="inline-form"><input type="hidden" name="auto" value="${stage.checkin_auto ? 0 : 1}"><button>${stage.checkin_auto ? "Turn automatic removal off" : "Turn automatic removal on"}</button></form>
  </div>
</section>`;
    const groupCards = status === "none" ? "" : groups.filter(g => g.entries.some(e => e.row)).map(g => `<section class="card">
  <h2>${groupDot(stage, g)}${h(groupLabel(stage, g))} <span class="muted small">${g.entries.filter(e => e.state === "in").length}/${g.entries.length} checked in</span></h2>
  <div class="scroll"><table class="compact"><thead><tr><th>Team</th><th>Status</th><th>Deadline</th><th></th></tr></thead><tbody>
  ${g.entries.map(({ team, row, state: st }) => `<tr>
    <td>${h(team?.name)} <span class="muted">[${h(team?.tag)}]</span>${row?.is_replacement ? ` ${badge("From waitlist", "wait")}` : ""}</td>
    <td>${badge(...CHECKIN_STATES[st])}</td>
    <td class="muted">${row ? h(formatTime(row.deadline)) : "—"}</td>
    <td><div class="actions">
      ${row ? `<form method="post" action="${url}/teams/${team.id}"><input type="hidden" name="action" value="${st === "in" ? "out" : "in"}"><button class="small">${st === "in" ? "Undo check-in" : "Check in"}</button></form>` : ""}
      <form method="post" action="${url}/teams/${team?.id}" data-confirm="Remove ${h(team?.name)} from the tournament${stage.stage_order === 1 ? " and move the next waitlisted team in" : ""}?"><input type="hidden" name="action" value="replace"><button class="small danger">${stage.stage_order === 1 ? "Replace" : "Remove"}</button></form>
    </div></td>
  </tr>`).join("")}
  </tbody></table></div>
</section>`).join("");
    const body = `<h1>Check-in · ${h(stage.name)}</h1>
<p class="muted small">Posts the message with a Check in button in the group's announcements channel and pings the group. Teams that miss the deadline are removed and the next team in line takes the spot in the same group with its own short window to check in.</p>
${controls}
<div class="split"><div class="grow">${planCard}</div>
<aside class="side"><section class="card"><h2>${anySent ? "Send check-in by hand" : "Send the first check-in"}</h2>${sendForm}</section></aside></div>
${groupCards}`;
    return tournamentLayout({
        ctx, t, active: "groups", title: "Check-in",
        crumb: [["Groups & results", `${base(ctx.guild, t)}/draw`], [stage.name, `${base(ctx.guild, t)}/stages/${stage.id}`], ["Check-in"]],
        body,
    });
}

// ---------- tournament: verification queue ----------

export const MIDASBUY_URL = "https://www.midasbuy.com/midasbuy/gb/buy/pubgm";

export function verifyPage({ ctx, t, team, position, total, prevId, nextId, flags, names }) {
    const url = `${base(ctx.guild, t)}/verify`;
    if (!team) {
        return tournamentLayout({ ctx, t, active: "teams", title: "Verification queue", crumb: [["Registrations", `${base(ctx.guild, t)}/teams`], ["Verification queue"]],
            body: `<h1>Verification queue</h1><section class="card"><p>Nothing to verify: no team is awaiting verification.</p><a class="button" href="${base(ctx.guild, t)}/teams">Back to registrations</a></section>` });
    }
    const flagFor = id => flags.filter(f => f.playerId === id);
    const rows = team.players.map((p, i) => `<tr>
  <td>${i + 1}${i >= t.min_players ? ` <span class="muted small">sub</span>` : ""}</td>
  <td>${h(p.ign)}${ignHasTag(p.ign, team.tag) ? ` <span class="tagged" title="Has the team tag">${icon("tag")}</span>` : ""}
    ${flagFor(p.id).map(f => `<div class="flag">⚠ ${h(f.text)}</div>`).join("")}</td>
  <td><code>${h(p.game_id)}</code> <button type="button" class="small" data-copy="${h(p.game_id)}">Copy ID</button></td>
  <td>${p.discord_id ? h(names.get(p.discord_id) ?? p.discord_id) : `<span class="muted">—</span>`}</td>
</tr>`).join("");
    const check = (name, key, label, value) => `<label class="check big-check"><input type="checkbox" name="${name}" value="1"${value ? " checked" : ""}> <kbd>${key}</kbd> ${h(label)}</label>`;
    const body = `<div class="row-between"><h1>${h(team.name)} <span class="muted">[${h(team.tag)}]</span></h1>
  <div class="actions"><span class="muted small">${position} of ${total}</span>
    ${prevId ? `<a class="button" id="prev" href="${url}?team=${prevId}"><kbd>K</kbd> Previous</a>` : ""}
    ${nextId ? `<a class="button" id="next" href="${url}?team=${nextId}"><kbd>J</kbd> Next</a>` : ""}
  </div></div>
<div class="split" data-verify>
<section class="card grow">
  <div class="muted small">Captain ${h(names.get(team.captain_discord_id) ?? team.captain_discord_id)} · registered ${fmtDate(team.registered_at)}${team.vip ? " · VIP" : ""}</div>
  ${flags.length ? `<p class="flash err">${flags.length} thing${flags.length === 1 ? "" : "s"} worth a second look, shown under the player.</p>` : ""}
  <div class="scroll"><table class="compact"><thead><tr><th>#</th><th>In-game name</th><th>Player ID</th><th>Discord</th></tr></thead><tbody>${rows}</tbody></table></div>
  <p class="muted small">Check each player ID on <a href="${MIDASBUY_URL}" target="_blank" rel="noopener noreferrer">Midasbuy</a> (enter the ID; it shows the account name) and in game for level, emulator and bans.</p>
</section>
<aside class="side"><section class="card">
  <form method="post" action="${base(ctx.guild, t)}/teams/${team.id}/review" class="stack">
    <input type="hidden" name="next" value="queue">
    ${check("level", "1", "Level 30+", team.check_level)}
    ${check("emulator", "2", "No emulator", team.check_emulator)}
    ${check("ingame_ban", "3", "Not banned in game", team.check_ingame_ban)}
    <button name="action" value="accept" class="primary" id="accept"><kbd>A</kbd> Accept &amp; next</button>
    <button name="action" value="save">Save checks</button>
  </form>
  <form method="post" action="${base(ctx.guild, t)}/teams/${team.id}/review" class="stack" data-confirm="Deny ${h(team.name)}?">
    <input type="hidden" name="next" value="queue">
    <input name="reason" id="deny-reason" placeholder="Reason (sent to the captain)" maxlength="500">
    <button name="action" value="deny" class="danger"><kbd>D</kbd> Deny &amp; next</button>
  </form>
</section></aside></div>`;
    return tournamentLayout({ ctx, t, active: "teams", title: "Verification queue", crumb: [["Registrations", `${base(ctx.guild, t)}/teams`], ["Verification queue"]], body });
}

// ---------- tournament: room info ----------

export function roomPage({ ctx, t, stage, maps, groupId }) {
    const url = `${base(ctx.guild, t)}/stages/${stage.id}/room`;
    const groupOptions = stage.groups.map(g => `<option value="${g.id}"${g.id === groupId ? " selected" : ""}>${h(groupLabel(stage, g))}${g.announce_channel_id ? "" : " (no channel yet)"}</option>`).join("");
    const body = `<h1>Room info · ${h(stage.name)}</h1>
<section class="card narrow-left">
  <p class="muted small">Sends the room details to the group's announcements channel and pings its captains. Only staff can see this page.</p>
  <form method="post" action="${url}" class="stack">
    <label>Group<select name="group_id" required>${groupOptions}</select></label>
    <div class="grid-form pair">
      <label>Game<input type="number" name="game" min="1" max="20" value="1" required></label>
      <label>Map<select name="map"><option value="">—</option>${maps.map(m => `<option>${h(m)}</option>`).join("")}</select></label>
      <label>Room ID<input name="room_id" maxlength="30" required autocomplete="off"></label>
      <label>Password<input name="password" maxlength="30" autocomplete="off"></label>
      <label>Starts at (${h(zoneLabel())}, optional)<input type="datetime-local" name="starts_at"></label>
    </div>
    <label>Note (optional)<input name="note" maxlength="1000"></label>
    <div><button class="primary" data-confirm-button="Send these room details to the group?">Send room info</button></div>
  </form>
</section>`;
    return tournamentLayout({
        ctx, t, active: "groups", title: "Room info",
        crumb: [["Groups & results", `${base(ctx.guild, t)}/draw`], [stage.name, `${base(ctx.guild, t)}/stages/${stage.id}`], ["Room info"]],
        body,
    });
}

// ---------- tournament: test tools ----------

export function testToolsPage({ ctx, t, counts, active, checkin, bots }) {
    const url = `${base(ctx.guild, t)}/test`;
    const beforeDraw = ["draft", "registration", "closed"].includes(t.status);
    const stageLink = active ? `${base(ctx.guild, t)}/stages/${active.id}` : null;
    const body = `<h1>Test tools</h1>
<p class="muted small">This tournament is in test mode. Real people can register as normal; bot teams fill the rest. Bot teams are auto-verified and never get DMs, captain roles or group roles, so nobody real is pinged for them. Everything else (sign-up message, group channels, check-in messages, standings) runs for real so you can see it.</p>
<div class="stats">
  <a><b>${counts.accepted}</b>/${h(t.max_teams)}<span>accepted</span></a>
  <a><b>${counts.waitlisted}</b><span>waitlisted</span></a>
  <a><b>${bots}</b><span>bot teams</span></a>
</div>
<section class="card">
  <h2>1. Fill the tournament</h2>
  ${beforeDraw ? `<form method="post" action="${url}/bots" class="inline-form">
    <input type="number" name="count" min="1" max="256" value="${Math.max(1, t.max_teams - counts.accepted + 4)}" class="num" aria-label="Number of bot teams">
    <button class="primary">Add bot teams</button>
  </form>
  <p class="muted small">Bot teams take the free slots first; the rest go on the waitlist (so check-in can pull replacements). Then close registration and draw the groups as normal.</p>
  <form method="post" action="${url}/bots/remove" class="inline-form" data-confirm="Remove every bot team?"><button class="danger">Remove all bot teams</button></form>`
    : `<p class="muted small">Groups are drawn, so teams can't be added or removed any more.</p>`}
</section>
<section class="card">
  <h2>2. Check-in</h2>
  <form method="post" action="${url}/bot-rate" class="inline-form">
    <input type="number" name="percent" min="0" max="100" value="${h(t.bot_checkin_percent ?? 80)}" class="num" aria-label="Bot check-in rate"><span class="muted small">% of bot teams check in by themselves when check-in is sent (and when they move up from the waitlist)</span>
    <button>Save</button>
  </form>
  ${!active ? `<p class="muted small">Draw the groups first.</p>` : checkin === "open" ? `
  <form method="post" action="${url}/checkin" class="inline-form">
    <input type="number" name="percent" min="0" max="100" value="70" class="num" aria-label="Percent"><span class="muted small">% of waiting bot teams</span>
    <button>Bots check in</button>
  </form>
  <form method="post" action="${url}/miss" class="inline-form" data-confirm="Make every bot team that hasn't checked in miss its deadline now? They're removed and replaced within 30 seconds.">
    <button class="danger">Unchecked bots miss the deadline now</button>
  </form>
  <p class="muted small">Watch the <a href="${stageLink}/checkin">check-in page</a> and the group announcement channels: missed teams are removed and waitlisted teams move up with their own window. Repeat to test chains of replacements.</p>`
    : `<p class="muted small">Send check-in from the <a href="${stageLink}/checkin">check-in page</a> first.</p>`}
</section>
<section class="card">
  <h2>3. Results</h2>
  ${active ? `<form method="post" action="${url}/results" class="inline-form"><button>Fill ${h(active.name)} with random results</button></form>
  <p class="muted small">Fills every game that has no results yet, in every group. Then finish the stage on its <a href="${stageLink}">results page</a> to test advancing.</p>`
    : `<p class="muted small">Draw the groups first.</p>`}
</section>`;
    return tournamentLayout({ ctx, t, active: "test", title: "Test tools", body });
}

// ---------- tournament: Discord messages ----------

export function messagesPage({ ctx, t, channels }) {
    const url = base(ctx.guild, t);
    const postedIn = (channelId, messageId) => (messageId && channels.find(c => c.id === channelId)) || null;
    const signupChannel = postedIn(t.signup_channel_id, t.signup_message_id);
    const editor = kind => {
        const { label } = MESSAGE_KINDS[kind];
        const channelId = t[`${kind}_channel_id`];
        const posted = postedIn(channelId, t[`${kind}_message_id`]);
        return `<section class="card grow">
  <div class="row-between"><h2>${h(label)}</h2><span class="muted small">${posted ? `Posted in #${h(posted.name)}` : "Not posted yet"}</span></div>
  <form method="post" action="${url}/messages/${kind}" class="stack">
    <textarea name="text" rows="16" maxlength="${MESSAGE_LIMIT}">${h(messageText(t, kind))}</textarea>
    <label>Channel${channelSelect("channel_id", channels, channelId, { required: false })}</label>
    <div class="actions">
      <button name="action" value="save">Save</button>
      <button name="action" value="post" class="primary">${posted ? "Save &amp; update post" : "Save &amp; post"}</button>
      <button name="action" value="reset" class="danger" data-confirm-button="Replace the text with the preset? Your edits are lost.">Reset to preset</button>
    </div>
  </form>
</section>`;
    };
    const body = `<h1>Discord messages</h1>
<section class="card">
  <div class="row-between"><h2>Sign-up message</h2><span class="muted small">${signupChannel ? `Posted in #${h(signupChannel.name)}` : "Not posted yet"}</span></div>
  <p class="muted small">The message with the Register team and My team buttons. It updates itself as teams sign up. Posting again replaces it.</p>
  <form method="post" action="${url}/signup" class="inline-form">${channelSelect("channel_id", channels, t.signup_channel_id)}<button class="primary">${signupChannel ? "Post again" : "Post sign-up message"}</button></form>
</section>
<p class="muted small">Rules and information support Discord formatting: <code>**bold**</code>, <code>*italic*</code>, <code>__underline__</code>, <code># Heading</code>, <code>&gt; quote</code>, and lines starting with <code>•</code> or <code>-</code>. Up to ${MESSAGE_LIMIT} characters each. Saving updates a message that's already posted; posting to a different channel moves it.</p>
<div class="split">${editor("rules")}${editor("info")}</div>`;
    return tournamentLayout({ ctx, t, active: "messages", title: "Discord messages", body });
}

// ---------- tournament: settings ----------

// The settings in three cards (tournament, teams, scoring), each its own form: the
// settings route takes any subset.
const SETTING_GROUPS = [
    { title: "Tournament", keys: key => !SETTINGS[key].playerRule && !SETTINGS[key].scoring,
      note: "Games per stage is the default for new stages; each stage's game count can also be changed on its results page. Changing the teams or groups re-plans the schedule. Locks when groups are drawn." },
    { title: "Teams", keys: key => SETTINGS[key].playerRule, note: "Roster rules for every team. Locks when registration closes." },
    { title: "Scoring", keys: key => SETTINGS[key].scoring, note: "Editable until the tournament ends; standings recalculate." },
];

function settingsCards(guild, t) {
    const locked = ["in_progress", "completed", "cancelled"].includes(t.status);
    const playerLocked = !["draft", "registration"].includes(t.status);
    const over = ["completed", "cancelled"].includes(t.status);
    const field = ([key, spec]) => {
        const disabled = key !== "name" && (spec.scoring ? over : (locked || (spec.playerRule && playerLocked)));
        const attrs = spec.type === "int" ? `type="number" min="${spec.min}" max="${spec.max}"`
            : spec.type === "points" ? `maxlength="120" placeholder="10,6,5,4,3,2,1,1"` : `maxlength="${spec.max}"`;
        return `<label>${h(spec.label)}<input name="${key}" ${attrs} value="${h(t[key])}"${disabled ? " disabled" : ""}></label>`;
    };
    // Placement points: one box per place a team can finish in a lobby.
    const scoring = scoringFor(t);
    const places = Math.min(25, Math.max(Number(t.teams_per_group) || 16, ...Object.keys(scoring.placement).map(Number)));
    const ordinal = n => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] ?? "th"}`;
    const pointsTable = `<div class="points-grid">${Array.from({ length: places }, (_, i) => {
        const points = scoring.placement[i + 1];
        return `<label>${ordinal(i + 1)}<input type="number" name="place_${i + 1}" min="0" max="100" value="${points ? h(points) : ""}" placeholder="0"${over ? " disabled" : ""}></label>`;
    }).join("")}</div>`;
    const scoringCard = `<section class="card"><h2>Scoring</h2>
  <form method="post" action="${base(guild, t)}/settings" class="stack">
    <p class="muted small">Points for each finishing place in a game. Leave a place empty for 0 points.</p>
    ${pointsTable}
    <label class="short-field">${h(SETTINGS.kill_points.label)}<input type="number" name="kill_points" min="${SETTINGS.kill_points.min}" max="${SETTINGS.kill_points.max}" value="${h(t.kill_points)}"${over ? " disabled" : ""}></label>
    <div><button class="primary">Save</button></div></form>
  <p class="muted small">Editable until the tournament ends; standings recalculate.</p></section>`;
    return SETTING_GROUPS.filter(group => group.title !== "Scoring").map(group => `<section class="card"><h2>${group.title}</h2>
  <form method="post" action="${base(guild, t)}/settings" class="grid-form${group.title === "Tournament" ? "" : " pair"}">${Object.entries(SETTINGS).filter(([key]) => group.keys(key)).map(field).join("")}<div><button class="primary">Save</button></div></form>
  <p class="muted small">${h(group.note)}</p></section>`).join("\n") + scoringCard;
}

function visibilityCard(guild, t, roles) {
    const url = `${base(guild, t)}/visibility`;
    const isPublic = Number(t.channels_public) === 1;
    const state = !isPublic ? "<b>Private</b>: only the bot manager role sees the tournament's channels."
        : t.test_mode ? "<b>Public for testers</b>: the test role and members below can read the public channels."
            : "<b>Public</b>: everyone can read the public channels. captain-chat, tournament-logs and VIP tickets stay private.";
    const testers = t.test_mode ? `<form method="post" action="${url}" class="stack">
      <input type="hidden" name="testers" value="1">
      <p class="muted small">Test mode: "public" only shows the channels to these testers, not the whole server. They can also watch every group's channels in every stage (read-only), even when their own team is out.</p>
      <label>Test role<select name="test_role_id"><option value="">No role</option>${roles.map(r => `<option value="${h(r.id)}"${r.id === t.test_viewer_role_id ? " selected" : ""}>@${h(r.name)}</option>`).join("")}</select></label>
      <label>Test members (user IDs)<textarea name="test_user_ids" rows="2" maxlength="600" placeholder="361984317930471426, ...">${h(String(t.test_viewer_ids ?? "").split(",").filter(Boolean).join(", "))}</textarea></label>
      <button>Save testers</button></form>` : "";
    return `<section class="card">
    <h2>Visibility</h2>
    <p class="muted small">${state} Opening registration makes it public.</p>
    <form method="post" action="${url}"><input type="hidden" name="public" value="${isPublic ? "0" : "1"}">
      <button class="${isPublic ? "" : "primary"}"${isPublic ? ` data-confirm="Hide the tournament's channels from everyone but the bot managers?"` : ""}>${isPublic ? "Make private" : (t.test_mode ? "Make public for testers" : "Make public")}</button></form>
    ${testers}
  </section>`;
}

function captainRoleCard(guild, t, roles) {
    const current = roles.find(r => r.id === t.captain_role_id);
    const options = roles.map(r => `<option value="${h(r.id)}"${r.id === t.captain_role_id ? " selected" : ""}${r.problem && r.id !== t.captain_role_id ? " disabled" : ""}>@${h(r.name)}${r.problem ? " (bot can't assign)" : ""}</option>`).join("");
    return `<section class="card">
    <h2>Captain role</h2>
    <p class="muted small">Given to each accepted team's captain and removed when the team leaves or the tournament ends. Only people the bot gave it to lose it.</p>
    ${current?.problem ? `<p class="flash err">${h(current.problem)}</p>` : ""}
    <form method="post" action="${base(guild, t)}/captain-role" class="stack">
      <select name="role_id"><option value="">No captain role</option>${options}</select>
      <button>Save</button>
    </form>
    <p class="muted small">Roles marked "bot can't assign" are above the bot's own role or need Manage Roles.</p>
  </section>`;
}

function scheduleCard(guild, t) {
    const canOpen = ["draft", "closed"].includes(t.status);
    const canClose = ["draft", "registration", "closed"].includes(t.status);
    return `<section class="card">
    <h2>Registration schedule</h2>
    <p class="muted small">Opens and closes registration automatically (${h(zoneLabel())}). The Open / Close buttons on the Overview still work any time and replace the timed action.</p>
    <form method="post" action="${base(guild, t)}/schedule" class="stack">
      <label>Opens at<input type="datetime-local" name="opens_at" value="${h(toInput(t.registration_opens_at))}"${canOpen ? "" : " disabled"}></label>
      <label>Closes at<input type="datetime-local" name="closes_at" value="${h(toInput(t.registration_closes_at))}"${canClose ? "" : " disabled"}></label>
      <div class="actions"><button>Save schedule</button><button name="clear" value="1" class="danger">Clear</button></div>
    </form>
  </section>`;
}

function templateSelect(name, templates, selected, empty) {
    return `<select name="${name}"><option value="">${h(empty)}</option>${templates.map(tp => `<option value="${tp.id}"${tp.id === selected ? " selected" : ""}>${h(tp.name)}</option>`).join("")}</select>`;
}

export function settingsPage({ ctx, t, channels, roles, templates = [] }) {
    const body = `<h1>Settings</h1>
<div class="split">
<div class="grow">${settingsCards(ctx.guild, t)}</div>
<aside class="side">
  <section class="card">
    <h2>Discord channels</h2>
    <p class="muted small">${t.discord_category_id && ctx.guild.channels.cache.has(t.discord_category_id)
        ? `The tournament's channels are in the <b>${h(ctx.guild.channels.cache.get(t.discord_category_id).name)}</b> category. Creating again only adds channels that are missing.`
        : "Creates a category named after the tournament with announcements, information, schedule, results, rules, registration, captain-chat, vip and (if the server has none yet) tournament-logs, plus a private VIP tickets category. Who can see them is set under Visibility."}</p>
    <form method="post" action="${base(ctx.guild, t)}/channels"><button>Create channels</button></form>
  </section>
  ${visibilityCard(ctx.guild, t, roles)}
  <section class="card">
    <h2>Automatic check-in</h2>
    <p class="muted small">After you send the first check-in, every other group's check-in opens by itself before its first game on the schedule, so the schedule needs dates. Teams that miss it are replaced by the next team in line, who gets a short window.</p>
    <form method="post" action="${base(ctx.guild, t)}/checkin-settings" class="stack">
      <label class="check"><input type="checkbox" name="enabled" value="1"${Number(t.auto_checkin ?? 1) ? " checked" : ""}> Open later check-ins automatically</label>
      <label>Opens (hours before the first game)<input type="number" name="open_hours" min="1" max="168" value="${h(t.checkin_open_hours ?? 24)}" required></label>
      <label>Lasts (hours)<input type="number" name="window_hours" min="1" max="168" value="${h(t.checkin_window_hours ?? 18)}" required></label>
      <label>Replacements get (minutes)<input type="number" name="replace_minutes" min="5" max="1440" value="${h(t.checkin_replace_minutes ?? 60)}" required></label>
      <button>Save</button>
    </form>
  </section>
  ${scheduleCard(ctx.guild, t)}
  <section class="card">
    <h2>Results channel</h2>
    <p class="muted small">Public standings are posted here.</p>
    <form method="post" action="${base(ctx.guild, t)}/results-channel" class="stack">${channelSelect("channel_id", channels, t.results_channel_id)}<button>Save</button></form>
  </section>
  ${captainRoleCard(ctx.guild, t, roles)}
  <section class="card">
    <h2>Announcements</h2>
    <p class="muted small">Whenever registration opens or closes (on its schedule, from the Overview buttons or with /tournament), the bot announces it here with a link to the sign-up message.</p>
    <form method="post" action="${base(ctx.guild, t)}/announcements" class="stack">
      ${channelSelect("channel_id", channels, t.announce_channel_id, { required: false, empty: "Don't announce" })}
      <select name="role_id"><option value="">No ping</option><option value="${h(ctx.guild.id)}"${t.announce_role_id === ctx.guild.id ? " selected" : ""}>@everyone</option>${roles.map(r => `<option value="${h(r.id)}"${r.id === t.announce_role_id ? " selected" : ""}>@${h(r.name)}</option>`).join("")}</select>
      <button>Save</button>
    </form>
  </section>
  <section class="card">
    <h2>Results sheet</h2>
    <p class="muted small">The default sheet background for this tournament. Each stage can use its own (pick it on the stage page). Manage templates under <a href="${base(ctx.guild)}/sheets">Results sheets</a>.</p>
    <form method="post" action="${base(ctx.guild, t)}/sheet-template" class="stack">${templateSelect("template_id", templates.filter(tp => tp.kind !== "teamlist"), t.sheet_template_id, "No default")}<button>Save</button></form>
  </section>
  <section class="card">
    <h2>Team list sheet</h2>
    <p class="muted small">Logo and name tiles for every team in a stage, e.g. the grand finals line-up. Make or post it from the stage's page. Upload one as a <b>Team list</b> under <a href="${base(ctx.guild)}/sheets">Results sheets</a>.</p>
    <form method="post" action="${base(ctx.guild, t)}/teamlist-template" class="stack">${templateSelect("template_id", templates.filter(tp => tp.kind === "teamlist"), t.teamlist_template_id, "None")}<button>Save</button></form>
  </section>
</aside></div>`;
    return tournamentLayout({ ctx, t, active: "settings", title: "Settings", body });
}
