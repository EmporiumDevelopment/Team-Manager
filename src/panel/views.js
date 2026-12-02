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
import { PENALTY_KINDS, PENALTY_PRESETS, penaltyLabel } from "../services/tournament/penalties.js";
import { MAPS, MAX_ROTATION, mapRotation } from "../services/tournament/matchday.js";
import { MAX_PRIZE_PLACES, ordinal, prizeExtras, prizePlaces } from "../services/tournament/prizes.js";
import { ROUND_LABELS } from "../services/tournament/picks.js";
import { rate } from "../services/tournament/stats.js";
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

// width: "narrow" for form pages, "wide" for tables; either way the page is centred.
// With a side menu the page is a sidebar (brand, menu, you) beside a slim top bar with
// the breadcrumb and the page itself; without one (login, server list) just a top bar.
function layout({ title, user, guild, crumbs = [], flash = {}, body, nav, width = "wide", bodyAttrs = "" }) {
    const avatar = user?.avatar ? `https://cdn.discordapp.com/avatars/${h(user.id)}/${h(user.avatar)}.png?size=64` : null;
    const trail = [`<a href="/">Panel</a>`, ...crumbs.map(([label, href]) => (href ? `<a href="${h(href)}">${h(label)}</a>` : `<span>${h(label)}</span>`))].join(`<span class="sep">/</span>`);
    const flashes = `${flash.ok ? `<div class="flash ok">${h(flash.ok)}</div>` : ""}${flash.err ? `<div class="flash err">${h(flash.err)}</div>` : ""}`;
    const brand = `<a class="brand" href="/"><span class="brand-tile">${icon("trophy")}</span><span class="brand-text"><span class="wordmark">Team Manager</span><span class="brand-guild">${guild ? h(guild.name) : "Tournament panel"}</span></span></a>`;
    const me = user ? `<div class="me">${avatar ? `<img src="${avatar}" alt="">` : `<span class="avatar">${h(String(user.name ?? "?").slice(0, 1).toUpperCase())}</span>`}
    <span class="me-text"><span class="me-name">${h(user.name)}</span><span class="me-role">Panel staff</span></span>
    <form method="post" action="/logout"><button class="link" title="Log out" aria-label="Log out">${icon("sign-out")}</button></form></div>` : "";
    const head = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${h(title)} · Team Manager</title>
<link rel="icon" href="/static/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="${ASSETS.css}">
<script src="${ASSETS.js}" defer></script>
</head><body${bodyAttrs}>`;
    if (!nav) {
        return `${head}
<header class="top top-plain">${brand}${me}</header>
<main>${user ? `<nav class="crumbs">${trail}</nav>` : ""}${flashes}${body}</main>
</body></html>`;
    }
    return `${head}
<div class="shell">
<aside class="sidebar">${brand}<nav class="sidenav">${nav}</nav>${me}</aside>
<div class="main-col">
<header class="top"><nav class="crumbs">${trail}</nav></header>
<main><div class="page page-${h(width)}">${flashes}${body}</div></main>
</div>
</div>
</body></html>`;
}

function navLink(href, iconName, label, active, extra = "") {
    return `<a href="${h(href)}" class="${active ? "active" : ""}">${icon(iconName)}<span class="label">${label}</span>${extra}</a>`;
}

function navGroup(label, links) {
    return `<div class="nav-group"><div class="nav-label">${h(label)}</div>${links}</div>`;
}

function guildNav(guild, active) {
    const url = base(guild);
    return `${navGroup("Server", navLink(url, "trophy", "Tournaments", active === "tournaments")
        + navLink(`${url}/stats`, "chart-bar", "Statistics", active === "stats"))}
${navGroup("People", navLink(`${url}/bans`, "prohibit", "Ban list", active === "bans")
        + navLink(`${url}/staff`, "crown", "Staff", active === "staff")
        + navLink(`${url}/activity`, "clock-counter-clockwise", "Staff activity", active === "activity"))}
${navGroup("Setup", navLink(`${url}/sheets`, "squares-four", "Results sheets", active === "sheets")
        + navLink(`${url}/settings`, "gear-six", "Settings", active === "settings"))}`;
}

// nav = { pending, requests } counts for the menu badges.
function tournamentNav(guild, t, active, nav = {}) {
    const url = base(guild, t);
    return `<a class="nav-back" href="${base(guild)}">${icon("arrow-left")}<span>All tournaments</span></a>
<div class="nav-title"><span class="nav-title-name">${h(t.name)}</span><div>${badge(STATUS_LABELS[t.status], t.status)}${t.test_mode ? ` ${badge("Test", "wait")}` : ""}</div></div>
${navGroup("Tournament", navLink(url, "squares-four", "Overview", active === "overview")
        + navLink(`${url}/teams`, "users-three", "Registrations", active === "teams", count(nav.pending))
        + navLink(`${url}/requests`, "pencil-simple-line", "Roster changes", active === "requests", count(nav.requests))
        + navLink(`${url}/draw`, "tree-structure", "Groups &amp; results", active === "groups", count(nav.submissions)))}
${navGroup("Planning", navLink(`${url}/calendar`, "calendar-blank", "Schedule", active === "calendar")
        + navLink(`${url}/vip`, "star", "VIP slots", active === "vip")
        + navLink(`${url}/messages`, "chat-circle-text", "Discord messages", active === "messages"))}
${navGroup("Insights", navLink(`${url}/stats`, "chart-bar", "Statistics", active === "stats")
        + navLink(`${base(guild)}/activity?t=${t.id}`, "clock-counter-clockwise", "Staff activity", active === "activity"))}
${navGroup("Setup", navLink(`${url}/settings`, "gear-six", "Settings", active === "settings")
        + (t.test_mode ? navLink(`${url}/test`, "list-checks", "Test tools", active === "test") : ""))}`;
}

function tournamentLayout({ ctx, t, active, title, crumb, body, width }) {
    return layout({
        ...ctx, width,
        title: `${t.name} · ${title}`,
        crumbs: [[ctx.guild.name, base(ctx.guild)], [t.name, base(ctx.guild, t)], ...(crumb ?? [[title]])],
        nav: tournamentNav(ctx.guild, t, active, ctx.nav),
        body,
    });
}


// ---------- page building blocks ----------

// A settings card: a header (title and what it does), the fields, and a footer with a
// hint on the left and the buttons on the right. With `action` the whole card is one
// form; without, `buttons` brings its own forms.
function settingCard({ title, desc = "", body = "", note = "", buttons = `<button class="primary">Save</button>`, action = null, id = null, formAttrs = "" }) {
    const inner = `<header class="setting-head"><h2>${title}</h2>${desc ? `<p>${desc}</p>` : ""}</header>
  ${body ? `<div class="setting-body">${body}</div>` : ""}
  <footer class="setting-foot"><p>${note}</p><div class="actions">${buttons}</div></footer>`;
    return `<section class="card setting"${id ? ` id="${id}"` : ""}>${action ? `<form method="post" action="${action}"${formAttrs}>${inner}</form>` : inner}</section>`;
}

// A page in sections: each has an icon header (title and a line on what it holds),
// then its cards. Pages with three or more sections get a jump bar that stays at the
// top and lights up the section being read.
// list: [{ id, title, icon, desc, html }], empty sections are left out.
function sections(list, { links = null } = {}) {
    const shown = list.filter(x => x && x.html);
    const bar = (links ?? shown.length > 2)
        ? `<nav class="section-links" data-section-links>${shown.map(x => `<a href="#${x.id}">${icon(x.icon)}${h(x.title)}</a>`).join("")}</nav>` : "";
    return `${bar}${shown.map(x => `<section class="page-section" id="${x.id}">
  <div class="section-head"><span class="section-icon">${icon(x.icon)}</span><div><h3>${h(x.title)}</h3>${x.desc ? `<p>${x.desc}</p>` : ""}</div></div>
  ${x.html}
</section>`).join("\n")}`;
}

// ---------- figures & charts ----------
// Server-rendered, no chart library. One series colour (the accent) unless two series
// are compared; [data-tip] gives every mark a hover tooltip (panel.js).

const fmtNum = n => (n == null ? "—" : Number(n).toLocaleString("en-GB"));
const pct = x => (x == null ? "—" : `${Math.round(x * 100)}%`);
const shortDay = day => new Date(`${day}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

function duration(ms) {
    const hours = Math.round(ms / 3600000);
    if (hours < 1) return "under an hour";
    if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"}`;
    return `${Math.round(hours / 24)} days`;
}

// A change against an earlier value: arrow, sign and percent (never colour alone).
function deltaTag(change, { goodWhenUp = true, vs = "" } = {}) {
    if (change == null || !Number.isFinite(change)) return "";
    const flat = Math.abs(change) < 0.005;
    const tone = flat ? "flat" : (change > 0) === goodWhenUp ? "good" : "bad";
    const arrow = flat ? "" : `<svg viewBox="0 0 12 12" aria-hidden="true"><path d="${change > 0 ? "M6 2.5 10 8H2z" : "M6 9.5 2 4h8z"}"/></svg>`;
    return `<span class="delta delta-${tone}">${arrow}${change > 0 ? "+" : ""}${Math.round(change * 100)}%</span>${vs ? `<span>${h(vs)}</span>` : ""}`;
}

// A small trend line at the foot of a tile (single series, 2px line over a 10% wash).
function sparkline(values) {
    if (!values || values.length < 2) return "";
    const max = Math.max(...values, 1);
    const pts = values.map((v, i) => [(i / (values.length - 1)) * 100, 30 - (v / max) * 26]);
    const line = pts.map(([x, y]) => `${x.toFixed(2)},${y.toFixed(2)}`).join(" ");
    return `<svg class="spark" viewBox="0 0 100 32" preserveAspectRatio="none" aria-hidden="true">
  <polygon points="0,32 ${line} 100,32" class="spark-fill"/><polyline points="${line}" class="spark-line" vector-effect="non-scaling-stroke"/></svg>`;
}

// A stat tile: label and icon, the number, a line under it, and an optional sparkline.
function kpi({ label, value, sub = "", delta = "", icon: name = null, tone = "purple", href = null, spark = null }) {
    const tag = href ? "a" : "div";
    return `<${tag} class="kpi"${href ? ` href="${h(href)}"` : ""}>
  <div class="kpi-head"><span class="kpi-label">${h(label)}</span>${name ? `<span class="kpi-icon tone-${tone}">${icon(name)}</span>` : ""}</div>
  <div class="kpi-value">${value}</div>
  ${delta || sub ? `<div class="kpi-sub">${delta}${sub ? `<span>${sub}</span>` : ""}</div>` : ""}
  ${sparkline(spark)}
</${tag}>`;
}

function kpis(tiles) {
    return `<div class="kpis">${tiles.join("")}</div>`;
}

// Clean axis maximum: 1, 2, 2.5, 5 or 10 times a power of ten.
function niceMax(value) {
    if (value <= 4) return Math.max(1, Math.ceil(value));
    const p = 10 ** Math.floor(Math.log10(value));
    return [1, 2, 2.5, 5, 10].map(m => m * p).find(m => m >= value);
}

// Columns from one baseline. points: [{ label, tip, value }] or, stacked, { parts: [a, b] }.
function columnChart(points, { height = 190, series = null } = {}) {
    if (!points.length) return `<p class="muted small">Nothing to show yet.</p>`;
    const total = p => (p.parts ? p.parts.reduce((n, v) => n + v, 0) : p.value);
    const max = niceMax(Math.max(...points.map(total), 1));
    const ticks = [max, max / 2, 0];
    const every = Math.max(1, Math.ceil(points.length / 8));
    const peak = points.reduce((best, p) => (total(p) > total(best) ? p : best), points[0]);
    const legend = series ? `<div class="legend">${series.map((name, i) => `<span><i class="key s${i + 1}"></i>${h(name)}</span>`).join("")}</div>` : "";
    const bar = p => {
        if (!p.parts) return `<div class="bar s1" data-h="${((p.value / max) * 100).toFixed(2)}"></div>`;
        return `<div class="stack" data-h="${((total(p) / max) * 100).toFixed(2)}">${p.parts.map((v, i) => (v ? `<div class="seg s${i + 1}" data-flex="${v}"></div>` : "")).reverse().join("")}</div>`;
    };
    return `${legend}<div class="colchart" data-chart-h="${height}" role="img" aria-label="${h(points.map(p => `${p.label}: ${total(p)}`).join(", "))}">
  <div class="colchart-plot">
    ${ticks.map(v => `<div class="tick${v ? "" : " base"}" data-bottom="${((v / max) * 100).toFixed(2)}"><span>${fmtNum(Math.round(v * 10) / 10)}</span></div>`).join("")}
    <div class="cols">${points.map(p => `<div class="col" data-tip="${h(p.tip ?? `${p.label}: ${total(p)}`)}">
      ${p === peak && total(p) ? `<span class="cap">${fmtNum(total(p))}</span>` : ""}${bar(p)}</div>`).join("")}</div>
  </div>
  <div class="cols xlabels">${points.map((p, i) => `<span>${i % every === 0 || i === points.length - 1 ? h(p.label) : ""}</span>`).join("")}</div>
</div>`;
}

// Horizontal bars measured against the first row (e.g. sign-ups through to the final).
function funnelChart(steps) {
    const top = steps[0]?.value || 0;
    return `<div class="funnel">${steps.map((step, i) => {
        const share = top ? step.value / top : 0;
        const prev = steps[i - 1];
        const drop = prev && prev.value ? (step.value - prev.value) / prev.value : null;
        return `<div class="funnel-row" data-tip="${h(`${step.label}: ${step.value}${top ? ` (${pct(share)} of sign-ups)` : ""}`)}">
  <span class="funnel-label">${h(step.label)}${step.pending ? ` <span class="muted small">not drawn yet</span>` : ""}</span>
  <div class="funnel-track"><div class="funnel-bar" data-w="${(share * 100).toFixed(1)}"></div></div>
  <span class="funnel-num">${fmtNum(step.value)}</span>
  <span class="funnel-pct">${i === 0 ? "" : drop != null && drop < 0 ? `${Math.round(drop * 100)}%` : pct(share)}</span>
</div>`;
    }).join("")}</div>`;
}

// Small labelled numbers in a grid.
function facts(items) {
    return `<div class="facts">${items.filter(Boolean).map(f => `<div class="fact"><span class="fact-label">${h(f.label)}</span><b>${f.value}</b>${f.hint ? `<span class="muted small">${f.hint}</span>` : ""}</div>`).join("")}</div>`;
}

// ---------- login / messages ----------

export function loginPage({ removed }) {
    return layout({
        title: "Log in",
        body: `<section class="card narrow center">
  <h1>Team Manager panel</h1>
  <p>Log in with Discord. Only members with the server's bot manager role can get in.</p>
  ${removed ? `<p class="flash err">Your bot manager role was removed, so you were logged out.</p>` : ""}
  <a class="button primary big" href="/auth/discord" data-loading-link="Logging you in">Log in with Discord</a>
</section>`,
    });
}

// Shown right after Discord sends you back; panel.js finishes the login behind it.
export function loginLoadingPage() {
    return layout({ title: "Logging in", bodyAttrs: " data-auth-finish", body: `<noscript><section class="card narrow center"><h1>Logging in</h1><p>The panel needs JavaScript to finish logging you in.</p></section></noscript>` });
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
    // Running and upcoming tournaments first; finished ones are kept under History, where
    // they can still be opened, reviewed and reinstated on Discord.
    const finished = t => ["completed", "cancelled"].includes(t.status);
    const row = t => `<tr>
  <td><a href="${base(guild, t)}">${h(t.name)}</a>${t.test_mode ? ` ${badge("Test", "wait")}` : ""}</td>
  <td>${badge(STATUS_LABELS[t.status], t.status)}${finished(t) && t.archived_at ? ` ${badge("Archived", "draft")}` : ""}${finished(t) && !t.discord_category_id ? ` ${badge("Not on Discord", "draft")}` : ""}</td>
  <td>${h(t.accepted_count)}/${h(t.max_teams)}</td>
  <td class="muted">${fmtDate(t.created_at)}</td>
</tr>`;
    const table = list => `<div class="scroll"><table><thead><tr><th>Name</th><th>Status</th><th>Teams</th><th>Created</th></tr></thead><tbody>${list.map(row).join("")}</tbody></table></div>`;
    const current = tournaments.filter(t => !finished(t));
    const history = tournaments.filter(finished);
    const create = settingCard({
        title: "New tournament", action: `/g/${h(guild.id)}/tournaments`,
        // panel.js shows a "being created" screen while this runs (channels take a few seconds).
        formAttrs: ` data-loading="Creating your tournament" data-loading-steps="Saving the settings|Writing the rules and information" data-loading-channel-steps="Creating the Discord category|Creating the channels|Setting channel permissions"`,
        desc: "Rules and information start from a preset you can edit. More settings are in the tournament's Settings.",
        body: `<label>Name<input name="name" required maxlength="100"></label>
    <div class="grid-form pair">
      <label>Max teams<input name="max_teams" type="number" min="2" max="512" value="64"></label>
      <label>Min teams to draw groups<input name="min_teams" type="number" min="2" max="512" value="16"></label>
      <label>VIP tickets<input name="vip_tickets" type="number" min="0" max="512" value="0"></label>
    </div>
    <label class="check"><input type="checkbox" name="channels" value="1" checked> Create a Discord category with its channels</label>
    <label class="check"><input type="checkbox" name="test_mode" value="1"> Test mode (fill with bot teams to rehearse)</label>`,
        buttons: `<button class="primary">Create</button>`,
    });
    const body = `<h1>Tournaments</h1>
${sections([
        { id: "current", title: "Running & upcoming", icon: "trophy", desc: "Open a tournament to manage it.",
            html: `<section class="card">${current.length ? table(current) : `<p class="muted">${history.length ? "No tournament is running. Create the next one below." : "No tournaments yet. Create one below."}</p>`}</section>` },
        { id: "new", title: "New tournament", icon: "plus", desc: "Start the next one.", html: create },
        { id: "history", title: "History", icon: "clock-counter-clockwise",
            desc: "Finished tournaments stay here with their teams, results and standings. Open one to review it, or bring its channels back with <b>Reinstate on Discord</b> on its overview.",
            html: history.length ? `<section class="card">${table(history)}</section>` : "" },
    ], { links: false })}`;
    return layout({ title: guild.name, user, guild, flash, crumbs: [[guild.name]], nav: guildNav(guild, "tournaments"), body, width: "narrow" });
}

// Discord-style log text for the panel: mentions become names, **bold** stays bold.
function logHtml(text, guild, names) {
    return h(text)
        .replace(/&lt;@!?(\d{15,25})&gt;/g, (m, id) => h(names.get(id) ?? `@${id}`))
        .replace(/&lt;@&amp;(\d{15,25})&gt;/g, (m, id) => `@${h(guild.roles?.cache?.get(id)?.name ?? "role")}`)
        .replace(/&lt;#(\d{15,25})&gt;/g, (m, id) => `#${h(guild.channels?.cache?.get(id)?.name ?? "channel")}`)
        .replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");
}

export function activityPage({ user, guild, flash, rows, more, people, tournaments, filter, names }) {
    const tournamentName = new Map(tournaments.map(t => [t.id, t.name]));
    const query = extra => {
        const params = new URLSearchParams();
        if (filter.tournamentId) params.set("t", filter.tournamentId);
        if (filter.userId) params.set("user", filter.userId);
        if (filter.search) params.set("q", filter.search);
        for (const [k, v] of Object.entries(extra)) params.set(k, v);
        return `${base(guild)}/activity?${params}`;
    };
    const list = rows.map(r => `<tr>
  <td class="muted nowrap">${h(fmtDate(Number(r.created_at)))}</td>
  <td class="nowrap">${h(r.user_name ?? r.user_id)}</td>
  <td>${r.tournament_id ? `<a href="${base(guild)}/t/${h(r.tournament_id)}">${h(tournamentName.get(r.tournament_id) ?? `#${r.tournament_id}`)}</a>` : `<span class="muted">Server</span>`}</td>
  <td>${logHtml(r.text.replace(/^\S+\s/u, m => (/[\p{Extended_Pictographic}]/u.test(m) ? "" : m)), guild, names)}</td>
</tr>`).join("");
    const body = `<h1>Staff activity</h1>
<section class="card">
  <form method="get" action="${base(guild)}/activity" class="inline-form filters">
    <select name="t"><option value="">All tournaments</option>${tournaments.map(t => `<option value="${t.id}"${t.id === filter.tournamentId ? " selected" : ""}>${h(t.name)}</option>`).join("")}</select>
    <select name="user"><option value="">Everyone</option>${people.map(p => `<option value="${h(p.user_id)}"${p.user_id === filter.userId ? " selected" : ""}>${h(p.user_name ?? p.user_id)} (${h(p.n)})</option>`).join("")}</select>
    <input name="q" value="${h(filter.search)}" placeholder="Search, e.g. a team name" maxlength="100">
    <button>Filter</button>${filter.tournamentId || filter.userId || filter.search ? ` <a class="button" href="${base(guild)}/activity">Clear</a>` : ""}
  </form>
  <p class="muted small">Every change made on the panel, newest first: who did it, when, and in which tournament.</p>
  ${rows.length ? `<div class="scroll"><table class="compact"><thead><tr><th>When</th><th>Who</th><th>Tournament</th><th>What</th></tr></thead><tbody>${list}</tbody></table></div>` : `<p class="muted">Nothing found.</p>`}
  ${more ? `<p><a class="button" href="${h(query({ before: rows.at(-1).id }))}">Older</a></p>` : ""}
</section>`;
    return layout({ title: "Staff activity", user, guild, flash, crumbs: [[guild.name, base(guild)], ["Staff activity"]], nav: guildNav(guild, "activity"), body });
}

export function guildSettingsPage({ user, guild, flash, logChannelId, logProblem = null, channels }) {
    const body = `<h1>Server settings</h1>
${sections([{
        id: "logs", title: "Logs", icon: "list-checks", desc: "Where the bot reports what happens in this server's tournaments.",
        html: settingCard({
            title: "Tournament logs", action: `/g/${h(guild.id)}/settings/logs`,
            desc: "Registrations, reviews, roster changes, draws, results, bans, blocks and captain roles are logged here instead of the general bot logs.",
            body: `${logProblem ? `<p class="flash err">${h(logProblem)}</p>` : ""}<label class="short-field">Channel${channelSelect("channel_id", channels, logChannelId, { required: false, empty: "Use the general bot logs" })}</label>`,
        }),
    }])}`;
    return layout({ title: "Settings", user, guild, flash, crumbs: [[guild.name, base(guild)], ["Settings"]], nav: guildNav(guild, "settings"), body, width: "narrow" });
}

function blocksSection(guild, blocks, names) {
    const rows = blocks.map(b => `<tr>
  <td>${h(names.get(b.discord_id) ?? b.discord_id)}</td>
  <td>${h(b.reason ?? "")}</td>
  <td class="muted">${h(names.get(b.created_by) ?? b.created_by ?? "")} · ${fmtDate(b.created_at)}</td>
  <td><form method="post" action="/g/${h(guild.id)}/blocks/${h(b.discord_id)}/delete"><button class="small">Unblock</button></form></td>
</tr>`).join("");
    return `<section class="card">${blocks.length ? `<div class="scroll"><table><thead><tr><th>User</th><th>Reason</th><th>Added</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : `<p class="muted">Nobody is blocked.</p>`}</section>
${settingCard({
        title: "Block someone", action: `/g/${h(guild.id)}/blocks`,
        desc: "Or block someone from a team on the Registrations page.",
        body: `<div class="grid-form pair">
      <label>Discord user ID<input name="discord_id" inputmode="numeric" maxlength="25" required></label>
      <label>Reason (optional)<input name="reason" maxlength="500"></label></div>`,
        buttons: `<button class="danger">Block</button>`,
    })}`;
}

export function bansPage({ user, guild, flash, bans, blocks, names }) {
    const rows = bans.map(b => `<tr>
  <td>${b.game_id ? `<code>${h(b.game_id)}</code>` : "—"}</td>
  <td>${b.discord_id ? h(names.get(b.discord_id) ?? b.discord_id) : "—"}</td>
  <td>${h(b.reason ?? "")}</td>
  <td class="muted">${h(names.get(b.created_by) ?? b.created_by ?? "")} · ${fmtDate(b.created_at)}</td>
  <td><form method="post" action="/g/${h(guild.id)}/bans/${b.id}/delete" data-confirm="Lift this ban?"><button class="danger small">Lift</button></form></td>
</tr>`).join("");
    const add = settingCard({
        title: "Add ban", action: `/g/${h(guild.id)}/bans`, desc: "Fill in either or both IDs.",
        body: `<div class="grid-form pair">
      <label>PUBG player ID<input name="game_id" inputmode="numeric" maxlength="15"></label>
      <label>Discord user ID<input name="discord_id" inputmode="numeric" maxlength="25"></label></div>
    <label>Reason<input name="reason" maxlength="500"></label>`,
        buttons: `<button class="danger">Ban</button>`,
    });
    const body = `<h1>Ban list</h1>
${sections([
        { id: "bans", title: "Banned from tournaments", icon: "prohibit", desc: "Teams with a banned player or captain are denied automatically when they register or edit their roster.",
            html: `<section class="card">${bans.length ? `<div class="scroll"><table><thead><tr><th>Player ID</th><th>Discord</th><th>Reason</th><th>Added</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : `<p class="muted">Nobody is banned.</p>`}</section>${add}` },
        { id: "blocks", title: "Blocked from applying", icon: "users-three", desc: "Blocked users can't send applications or roster edits in any tournament here, but can still play on someone else's team.",
            html: blocksSection(guild, blocks, names) },
    ])}`;
    return layout({ title: "Ban list", user, guild, flash, crumbs: [[guild.name, base(guild)], ["Ban list"]], nav: guildNav(guild, "bans"), body, width: "narrow" });
}

// ---------- server: staff & permissions ----------

export function staffPage({ user, guild, flash, staff, masterId, names, roleMembers, permissions }) {
    const url = `${base(guild)}/staff`;
    const name = id => h(names.get(id) ?? "member who left");
    const boxes = (selected = []) => `<div class="check-grid">${Object.entries(permissions).map(([key, label]) =>
        `<label class="check"><input type="checkbox" name="perm_${key}" value="1"${selected.includes(key) ? " checked" : ""}> ${h(label)}</label>`).join("")}</div>`;
    const listed = new Set([masterId, ...staff.map(s => s.user_id)]);
    const waiting = roleMembers.filter(m => !listed.has(m.id));
    const rows = staff.map(s => `<details class="card staff-row">
  <summary><strong>${name(s.user_id)}</strong> <span class="muted small">${s.permissions.length ? s.permissions.map(p => h(p)).join(", ") : "view only"}</span></summary>
  <form method="post" action="${url}/${h(s.user_id)}" class="stack">${boxes(s.permissions)}<div class="actions"><button class="small primary">Save</button></div></form>
  <form method="post" action="${url}/${h(s.user_id)}/delete" data-confirm="Remove ${name(s.user_id)} from the panel?"><button class="small danger">Remove from staff</button></form>
</details>`).join("");
    const master = `<section class="card">
    ${masterId ? `<div class="setting-state"><span class="dot on"></span><div><b>${name(masterId)}</b><p class="muted small">Has every permission and manages this list.</p></div></div>`
        : `<p class="flash err">No master yet. Until the server owner sets one with <code>/botmanager master</code>, everyone with the bot manager role has full access and this list isn't used.</p>`}
  </section>`;
    const body = `<h1>Staff</h1>
${sections([
        { id: "master", title: "Master", icon: "crown", html: master,
            desc: "Changed with <code>/botmanager master</code> by the server owner or the current master. The bot's developer always has full access, to help with setup." },
        { id: "staff", title: "Staff", icon: "users-three",
            desc: "Who can use the panel for this server and what each may do. Someone with nothing ticked can look but not change anything. Everyone can claim their own schedule slots.",
            html: (rows || `<section class="card"><p class="muted">No staff added yet.</p></section>`) + settingCard({
                title: "Add staff", action: url,
                body: `<label class="short-field">Member<input name="member" placeholder="Username or user ID" required></label>${boxes([])}`,
                buttons: `<button class="primary">Add</button>`,
            }) },
        { id: "waiting", title: "Bot manager role, no access", icon: "prohibit",
            desc: "These members have the bot manager role but aren't on the staff list, so they can't use the panel. Add them with the permissions they need.",
            html: masterId && waiting.length ? `<section class="card"><ul class="plain">${waiting.map(m => `<li>@${h(m.displayName)} <span class="muted small">${h(m.user.username)}</span></li>`).join("")}</ul></section>` : "" },
    ], { links: false })}`;
    return layout({ title: "Staff", user, guild, flash, crumbs: [[guild.name, base(guild)], ["Staff"]], nav: guildNav(guild, "staff"), body, width: "narrow" });
}

// ---------- server: results sheet templates ----------

export function sheetsPage({ user, guild, flash, templates }) {
    const url = `${base(guild)}/sheets`;
    const cards = templates.map(tp => `<a class="template-card" href="${url}/${tp.id}">
  <img src="${url}/${tp.id}/preview.png?v=${new Date(tp.updated_at).getTime()}" alt="" loading="lazy">
  <span><strong>${h(tp.name)}</strong><span class="muted small">${tp.kind === "teamlist" ? "Team list" : "Results sheet"} · ${tp.width}×${tp.height}</span></span></a>`).join("");
    const upload = settingCard({
        title: "Upload a template", action: `${url}/upload`,
        desc: "<b>Results sheets</b>: the bot writes the results onto it, one sheet per game and one overall sheet per group. <b>Team lists</b>: a logo and name tile for every team in a stage, e.g. the grand finals line-up.",
        body: `<div class="grid-form pair">
      <label>Name<input name="name" placeholder="e.g. Group stage" maxlength="80" required></label>
      <label>Type<select name="kind"><option value="results">Results sheet</option><option value="teamlist">Team list</option></select></label></div>
    <label>Image<input type="file" name="file" accept="image/png,image/jpeg,image/webp" required></label>`,
        note: "PNG, JPG or WebP up to 10 MB. Positions start from the 18-slot Winter Wonderland layouts and scale to your image's size.",
        buttons: `<button class="primary">Upload</button>`,
    }).replace(`<form method="post"`, `<form data-upload method="post"`);
    const body = `<h1>Results sheets</h1>
${sections([
        { id: "templates", title: "Templates", icon: "squares-four", desc: "A background for each part of a tournament (group stage, semi-finals, finals ...). Open one to line it up with your design.",
            html: templates.length ? `<div class="template-grid">${cards}</div>` : `<section class="card"><p class="muted">No templates yet.</p></section>` },
        { id: "upload", title: "Upload", icon: "plus", desc: "Add a new background.", html: upload },
    ], { links: false })}`;
    return layout({ title: "Results sheets", user, guild, flash, crumbs: [[guild.name, base(guild)], ["Results sheets"]], nav: guildNav(guild, "sheets"), body, width: "narrow" });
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
  <td>${x.archived_at ? `<a class="button small" href="${url}/tickets/${x.id}">Transcript</a>` : x.channel_id ? `<span class="muted small">channel open</span>` : ""}</td>
  <td>${x.status === "open" ? `<form method="post" action="${url}/tickets/${x.id}/close" data-confirm="Close this ticket without payment? Its place is freed and the channel deleted (its messages are kept here)."><button class="small">Close</button></form>` : ""}</td>
</tr>`).join("");
    const select = (name, items, selected, empty, prefix = "") => `<select name="${name}"><option value="">${h(empty)}</option>${items.map(i => `<option value="${h(i.id)}"${i.id === selected ? " selected" : ""}>${prefix}${h(i.name)}</option>`).join("")}</select>`;
    const notOnSale = stages.some(s => s.onSale) ? "" : `<p class="flash err">Nothing is on sale right now${t.status === "draft" ? ": the group stage goes on sale when registration opens" : ["completed", "cancelled"].includes(t.status) ? ": the tournament is over" : ""}. The VIP message says so too.</p>`;
    const prices = settingCard({
        title: "Prices and places", action: `${url}/stages`,
        desc: "Only the next stage to be drawn is on sale, and tickets stop opening once its places are taken (open tickets hold a place).",
        body: `${notOnSale}<div class="scroll"><table class="compact"><thead><tr><th>Stage</th><th>Price</th><th>VIP places</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`,
    });
    const message = settingCard({
        title: "VIP message", action: `${url}/post`,
        desc: t.vip_message_id ? `Posted in <b>#${h(ctx.guild.channels.cache.get(t.vip_channel_id)?.name ?? "deleted channel")}</b>; it updates by itself.` : "Not posted yet.",
        body: `<label class="short-field">Channel${channelSelect("channel_id", channels, t.vip_channel_id)}</label>`,
        buttons: `<button class="primary">${t.vip_message_id ? "Post again" : "Post"}</button>`,
    });
    const options = settingCard({
        title: "Ticket channels", action: `${url}/options`,
        desc: "Where tickets open, who sees them, and how to pay.",
        body: `<div class="grid-form pair">
      <label>Category for ticket channels${select("category_id", categories, t.vip_category_id, "No category")}</label>
      <label>Staff role (sees tickets)${select("role_id", roles, t.vip_role_id, "Bot manager role", "@")}</label></div>
    <label>Payment details shown in the ticket<textarea name="note" rows="4" maxlength="1000" placeholder="Pay via PayPal: https://paypal.me/...">${h(t.vip_note ?? "")}</textarea></label>`,
    });
    const body = `<h1>VIP slots</h1>
${sections([
        { id: "sale", title: "On sale", icon: "star", html: prices,
            desc: "Players press <b>Buy VIP slot</b> on the VIP message to open a private ticket. Staff press <b>Mark paid</b> in the ticket: in the first stage the team skips the waitlist; in a later stage it goes straight in when it's drawn." },
        { id: "tickets", title: "Tickets", icon: "list-checks", desc: "Every ticket opened for this tournament. When a ticket channel is deleted its messages and files (receipts) are kept here.",
            html: `<section class="card">${tickets.length
                ? `<div class="scroll"><table class="compact"><thead><tr><th>Buyer</th><th>Team</th><th>Stage</th><th>Status</th><th>Messages</th><th></th></tr></thead><tbody>${ticketRows}</tbody></table></div>`
                : `<p class="muted small">No tickets yet.</p>`}</section>` },
        { id: "discord", title: "Discord", icon: "chat-circle-text", desc: "The message players buy from, and where their tickets go.", html: message + options },
    ])}`;
    return tournamentLayout({ ctx, t, active: "vip", title: "VIP slots", body, width: "narrow" });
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
    return `<section class="card">${mine.length ? `<ul class="plain">${mine.map(m => `<li>${h(m)}</li>`).join("")}</ul>` : `<p class="muted small">You haven't claimed anything yet.</p>`}</section>`;
}

function mySlotsSection(schedule, me) {
    return { id: "mine", title: "Your slots", icon: "check-circle", desc: "The match days you've said you'll cover.", html: mySlotsCard(schedule, me) };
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
${sections([
        { id: "schedule", title: "Schedule", icon: "calendar-blank", desc: "Each stage's match days and the staff covering them.",
            html: `<div class="template-grid">
  ${choice(`${url}/view`, "View schedule", "See each stage's match days and staff, and claim the slots you'll cover.")}
  ${canEdit ? choice(`${url}/edit`, "Edit schedule", "Change a stage's dates, info lines and staff slots, or add and remove stages.") : ""}
</div>` },
        mySlotsSection(schedule, me),
    ])}`;
    return tournamentLayout({ ctx, t, active: "calendar", title: "Schedule", body, width: "narrow" });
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
    const stages = {
        id: "stages", title: "Stages", icon: "tree-structure",
        desc: `Pick a stage.${edit ? " Set the times of each stage, then post the schedule to its channel." : ""}`,
        html: schedule.length ? `<div class="template-grid">${schedule.map(card).join("")}</div>` : `<section class="card"><p class="muted">No stages yet.${edit ? " Add one, or rebuild from the settings." : ""}</p></section>`,
    };
    if (!edit) {
        const body = `<h1>View schedule</h1>\n${sections([stages, mySlotsSection(schedule, me)])}`;
        return tournamentLayout({ ctx, t, active: "calendar", title: "Schedule", crumb: [["Schedule", url], ["View"]], body, width: "narrow" });
    }
    const posted = settingCard({
        title: "Schedule message", action: `${url}/post`,
        desc: t.schedule_message_id
            ? `Posted in <b>#${h(ctx.guild.channels.cache.get(t.schedule_channel_id)?.name ?? "deleted channel")}</b>; it updates by itself when you change the schedule.`
            : `Not posted yet. Until it is, the schedule shows under the information message${t.info_message_id ? "" : " (once that's posted)"}.`,
        body: `<label class="short-field">Channel${channelSelect("channel_id", channels, t.schedule_channel_id)}</label>`,
        buttons: `<button class="primary">${t.schedule_message_id ? "Update" : "Post schedule"}</button>`,
    }) + (t.schedule_message_id ? settingCard({
        title: "Remove from Discord", desc: "Deletes the schedule message. The schedule stays here.",
        buttons: `<form method="post" action="${url}/unpost" data-confirm="Delete the schedule message from Discord?"><button class="danger">Remove from Discord</button></form>`,
    }) : "");
    const display = settingCard({
        title: "Display", action: `${url}/options`, desc: "How the schedule message looks.",
        body: `<label>Note under the schedule<input name="note" maxlength="200" value="${h(t.schedule_note ?? "")}" placeholder="Games start at 20:00 CET every day!"></label>
    <div class="grid-form pair">
      <label>Banner image link<input name="image_url" maxlength="500" value="${h(t.schedule_image_url ?? "")}" placeholder="https://..."></label>
      <label>Footer<input name="footer" maxlength="100" value="${h(t.schedule_footer ?? "")}" placeholder="by zero eSport x 6pm Esports"></label></div>
    <label class="check"><input type="checkbox" name="show_staff" value="1"${t.schedule_show_staff ? " checked" : ""}> List the staff for each day</label>`,
    });
    const plan = settingCard({
        title: "Add a stage", action: `${url}/sections`,
        body: `<label class="short-field">Name<input name="name" maxlength="60" placeholder="e.g. Quarter finals" required></label>`,
        buttons: `<button class="primary">Add</button>`,
    }) + settingCard({
        title: "Dates", action: `${url}/dates`,
        desc: `Give the first match day; the rest follow one a day, in order, at the same time (${h(zoneLabel())}). Change single days after.`,
        body: `<label class="short-field">First match day<input type="datetime-local" name="first" required></label>`,
        buttons: `<button class="primary">Fill in dates</button>`,
    }) + settingCard({
        title: "Start over", desc: "Plan every stage again from the tournament's settings. Dates and staff claims are lost.",
        buttons: `<form method="post" action="${url}/rebuild" data-confirm="Plan the schedule again from the tournament's settings? Every stage, date and staff claim is replaced."><button class="danger">Rebuild from settings</button></form>`,
    });
    const body = `<h1>Edit schedule</h1>
${sections([
        stages,
        { id: "post", title: "On Discord", icon: "chat-circle-text", desc: "The schedule message and how it looks.", html: posted + display },
        { id: "plan", title: "Plan", icon: "calendar-blank", desc: "Add stages and fill in their dates.", html: plan },
    ])}`;
    return tournamentLayout({ ctx, t, active: "calendar", title: "Edit schedule", crumb: [["Schedule", url], ["Edit"]], body, width: "narrow" });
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
${sections([
        { id: "days", title: "Match days", icon: "calendar-blank", desc: "Claim the slots you'll cover.",
            html: `<section class="card">${info}<div class="schedule-days">${section.days.map(day).join("") || `<p class="muted">No match days.</p>`}</div></section>` },
        mySlotsSection(schedule, me),
    ])}`;
    return tournamentLayout({ ctx, t, active: "calendar", title: section.name, crumb: [...modeCrumb(url, "view"), [section.name]], body, width: "narrow" });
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
    const stage = settingCard({
        title: "Stage", action: `${url}/sections/${section.id}`, desc: "Its name, stream and the info lines shown on the schedule.",
        body: `<div class="grid-form pair">
      <label>Name<input name="name" value="${h(section.name)}" maxlength="60"></label>
      <label>Stream link (shown when live streamed)<input name="stream_url" maxlength="300" value="${h(section.stream_url ?? "")}" placeholder="https://twitch.tv/yourchannel"></label>
      <label>Games per day<input type="number" name="games" min="1" max="20" value="${h(section.games ?? 4)}" required></label>
      <label>Minutes between games<input type="number" name="game_minutes" min="5" max="240" value="${h(section.game_minutes ?? 40)}" required></label></div>
    <label class="check"><input type="checkbox" name="live" value="1"${section.live ? " checked" : ""}> Live streamed</label>
    <label>Info lines<textarea name="lines" rows="3" maxlength="600" placeholder="One line each, e.g. 18 teams + 2 vips / lobby">${h(section.info_lines ?? "")}</textarea></label>`,
        buttons: `<button class="primary">Save stage</button>`,
    }) + settingCard({
        title: "Remove stage", desc: `Takes ${h(section.name)} and its match days off the schedule.`,
        buttons: `<form method="post" action="${url}/sections/${section.id}/delete" data-confirm="Remove ${h(section.name)} and its match days from the schedule?"><button class="danger">Remove stage</button></form>`,
    });
    const days = `<section class="card"><div class="schedule-days">${section.days.map(day).join("") || `<p class="muted">No match days.</p>`}</div>
  <div class="actions"><form method="post" action="${url}/sections/${section.id}/days"><button class="small">Add match day</button></form></div></section>`;
    const dates = settingCard({
        title: "Date this stage", action: `${url}/sections/${section.id}/dates`,
        desc: `${section.days.length} match day${section.days.length === 1 ? "" : "s"}, one group per day. Pick the first day and its first game; the next groups follow on the days after, at the same time (${h(zoneLabel())}).`,
        body: `<div class="grid-form pair">
      <label>First game of the first day<input type="datetime-local" name="first" required value="${h(toInput(firstDefault))}"></label>
      <label>Days between match days<input type="number" name="every" min="0" max="14" value="1" required></label></div>`,
        buttons: `<button class="primary">Set dates</button>`,
    });
    const body = `<div class="row-between"><h1>${h(section.name)}</h1><a class="button" href="${url}/view/${section.id}">View this stage</a></div>
${stageTabs(url, "edit", schedule, section.id)}
${sections([
        { id: "days", title: "Match days", icon: "calendar-blank", html: days + dates,
            desc: "Every match day needs a host, a spectator and a results person; add more slots as needed (e.g. 3 spectators, 2 streamers)." },
        { id: "stage", title: "Stage", icon: "gear-six", desc: "How this stage shows on the schedule.", html: stage },
    ])}`;
    return tournamentLayout({ ctx, t, active: "calendar", title: `Edit ${section.name}`, crumb: [...modeCrumb(url, "edit"), [section.name]], body, width: "narrow" });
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
    // A dialog (panel.js) instead of the browser's confirm, so it can offer the category checkbox.
    const category = t.discord_category_id ? ` data-confirm-check="channels" data-confirm-check-label="Also delete the Discord category and all its channels"` : "";
    buttons.push(`<form method="post" action="${base(guild, t)}/delete" data-confirm-dialog="Everything in ${h(t.name)} goes: teams, groups, results, group channels and captain roles. This can't be undone."
  data-confirm-title="Delete ${h(t.name)}?" data-confirm-action="Delete tournament"${category}
  data-loading="Deleting your tournament" data-loading-steps="Removing group channels and roles|Removing captain roles|Deleting posted messages" data-loading-channel-steps="Deleting the Discord category and channels">
  <button class="danger">Delete</button></form>`);
    return `<div class="actions">${buttons.join("")}</div>`;
}

const NEXT_STEPS = {
    draft: "Post the sign-up message, rules and information under Discord messages, then open registration.",
    registration: "Teams are signing up. Verify them under Registrations and review roster changes.",
    closed: "Registration is closed. Draw the groups under Groups & results when you're ready.",
    in_progress: "The tournament is running. Enter results under Groups & results.",
    completed: "This tournament is finished. Announce the winners, then archive its channels.",
    cancelled: "This tournament was cancelled.",
};

// Finished tournament: the final standings, then announce winners → archive → (delete).
function wrapUpCard(ctx, t, final) {
    const url = base(ctx.guild, t);
    const prizes = prizePlaces(t);
    const onDiscord = Boolean(t.discord_category_id && ctx.guild.channels?.cache?.has(t.discord_category_id));
    const podium = final?.rows.length
        ? `<div class="scroll"><table class="compact"><thead><tr><th>#</th><th>Team</th><th>Total</th><th>Prize</th></tr></thead><tbody>${final.rows.slice(0, Math.max(3, prizes.filter(Boolean).length)).map((row, i) => `<tr>
  <td>${h(ordinal(i + 1))}</td><td>${h(row.team?.name ?? "?")} <span class="muted">[${h(row.team?.tag ?? "")}]</span>${row.dq ? ` ${badge("DQ", "bad")}` : ""}</td><td><b>${h(row.total)}</b></td><td>${h(prizes[i] || "—")}</td></tr>`).join("")}</tbody></table></div>`
        : `<p class="muted">${t.status === "cancelled" ? "This tournament was cancelled before it finished." : "No final standings."}</p>`;
    const step = (done, title, text, form) => `<li class="${done ? "done" : ""}">${icon(done ? "check-circle" : "circle-dashed")}<div><b>${h(title)}</b><p class="muted small">${text}</p>${form}</div></li>`;
    const post = (path, label, { kind = "", confirm = "" } = {}) => `<form method="post" action="${url}/finish/${path}"${confirm ? ` data-confirm="${h(confirm)}"` : ""}><button class="${kind}">${h(label)}</button></form>`;
    const steps = t.status === "completed" ? `<ul class="wrapup">
  ${step(t.winners_announced_at, "Announce the winners",
        `Posts the podium${prizes.some(Boolean) ? " and prizes" : ""} in the announcements channel${t.announce_channel_id ? "" : " (none set: pick one in Settings)"}, messages the winning captains, and removes the group and VIP ticket categories. The main category stays.${t.winners_announced_at ? ` Announced ${h(formatTime(t.winners_announced_at))}.` : ""}`,
        onDiscord ? post("announce", t.winners_announced_at ? "Announce again" : "Announce winners", { kind: t.winners_announced_at ? "" : "primary", confirm: t.winners_announced_at ? "Post the winners announcement again (and ping)?" : "Announce the winners now? Captains are pinged and the group and VIP ticket channels are removed." }) : "")}
  ${step(t.archived_at && onDiscord, "Archive the channels",
        `Everyone can still read the tournament's channels, but only staff can post. Captains' private message threads are locked.${t.archived_at ? ` Archived ${h(formatTime(t.archived_at))}.` : ""}`,
        onDiscord ? post("archive", t.archived_at ? "Archive again" : "Archive channels") : "")}
</ul>` : "";
    return `<section class="card">
  <h2>${t.status === "completed" ? "Final standings" : "Cancelled"}</h2>
  ${podium}
  ${steps}
  <div class="row-between wrapup-discord">
    <p class="muted small">${onDiscord ? "The tournament's channels are on Discord. Deleting them keeps everything here on the panel." : "The tournament isn't on Discord any more. Everything is still here: reinstating brings back its category with the rules, information, schedule, standings and winners."}</p>
    <div class="actions">${onDiscord
        ? post("delete-channels", "Delete Discord channels", { kind: "danger", confirm: `Delete ${t.name}'s category and channels on Discord? Their message history is lost, but the tournament stays on the panel and can be reinstated.` })
        : post("reinstate", "Reinstate on Discord", { kind: "primary", confirm: "Create the tournament's category and channels again and repost its messages?" })}</div>
  </div>
</section>`;
}

export function overviewPage({ ctx, t, counts, requestCount, logChannelId, schedule, final = null }) {
    const url = base(ctx.guild, t);
    const head = `<div class="row-between"><h1>${h(t.name)} ${badge(STATUS_LABELS[t.status], t.status)}</h1>${statusActions(ctx.guild, t)}</div>`;
    if (["completed", "cancelled"].includes(t.status)) {
        const body = `${head}
${kpis([
        kpi({ label: "Teams played", value: fmtNum(counts.accepted), icon: "users-three", href: `${url}/teams?tab=accepted` }),
        kpi({ label: "Final stage", value: h(final?.stage?.name ?? "—"), icon: "trophy", tone: "amber", href: `${url}/draw` }),
        kpi({ label: "Statistics", value: "View", icon: "chart-bar", tone: "teal", href: `${url}/stats`, sub: "how the tournament went" }),
    ])}
${sections([{ id: "wrapup", title: "Wrap-up", icon: "trophy", desc: "The final standings, then announce the winners and archive the channels.", html: wrapUpCard(ctx, t, final) }])}`;
        return tournamentLayout({ ctx, t, active: "overview", title: "Overview", crumb: [], body, width: "narrow" });
    }
    const check = (done, label, href) => `<li class="${done ? "done" : ""}">${icon(done ? "check-circle" : "circle-dashed")}<a href="${href}">${h(label)}</a></li>`;
    const body = `${head}
${kpis([
        kpi({ label: "Accepted teams", value: `${fmtNum(counts.accepted)}<small>/${h(t.max_teams)}</small>`, icon: "users-three", href: `${url}/teams?tab=accepted`, sub: `${pct(rate(counts.accepted, t.max_teams))} of places filled` }),
        kpi({ label: "Awaiting verification", value: fmtNum(counts.pending), icon: "check-circle", tone: "amber", href: `${url}/teams?tab=pending`, sub: counts.pending ? "need a review" : "all reviewed" }),
        kpi({ label: "Waitlisted", value: fmtNum(counts.waitlisted), icon: "list-checks", tone: "blue", href: `${url}/teams?tab=waitlisted`, sub: "ready to move up" }),
        kpi({ label: "VIP tickets used", value: `${fmtNum(counts.vipUsed)}<small>/${h(t.vip_tickets)}</small>`, icon: "star", tone: "teal", href: `${url}/vip` }),
        kpi({ label: "Roster changes", value: fmtNum(requestCount), icon: "pencil-simple-line", tone: "purple", href: `${url}/requests`, sub: requestCount ? "waiting for review" : "none waiting" }),
    ])}
${sections([
        { id: "next", title: "Next step", icon: "squares-four", desc: "What to do now.",
            html: `<section class="card"><p>${h(NEXT_STEPS[t.status])}</p>
  ${t.registration_opens_at ? `<p class="muted small">Registration opens automatically ${h(formatTime(t.registration_opens_at))}.</p>` : ""}
  ${t.registration_closes_at ? `<p class="muted small">Registration closes automatically ${h(formatTime(t.registration_closes_at))}.</p>` : ""}</section>` },
        { id: "setup", title: "Setup checklist", icon: "list-checks", desc: "Everything the tournament needs before it starts.",
            html: `<section class="card"><ul class="checklist">
  ${check(schedule.days && !schedule.undated, schedule.days && schedule.undated ? `Create schedule (${schedule.undated} day${schedule.undated === 1 ? "" : "s"} without a time)` : "Create schedule", `${url}/calendar/edit`)}
  ${check(t.schedule_message_id, "Schedule posted", `${url}/calendar/edit`)}
  ${check(t.signup_message_id, "Sign-up message posted", `${url}/messages`)}
  ${check(t.rules_message_id, "Rules posted", `${url}/messages`)}
  ${check(t.info_message_id, "Information posted", `${url}/messages`)}
  ${check(t.prize_total || prizePlaces(t).some(Boolean) || prizeExtras(t).length, "Prize pool set", `${url}/settings#prizes`)}
  ${check(t.results_channel_id, "Results channel set", `${url}/settings#discord`)}
  ${check(t.captain_role_id, "Captain role set", `${url}/settings#discord`)}
  ${check(logChannelId, "Tournament logs channel set", `${base(ctx.guild)}/settings`)}
</ul></section>` },
    ], { links: false })}`;
    return tournamentLayout({ ctx, t, active: "overview", title: "Overview", crumb: [], body, width: "narrow" });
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

// extra: more forms for the "More actions" fold (e.g. Change captain).
function blockControls(url, team, names, blocked, extra = "") {
    const who = h(names.get(team.registered_by) ?? team.registered_by);
    if (blocked.has(team.registered_by)) {
        return `<form method="post" action="${url}/unblock" class="inline-form">
  ${badge("Applicant blocked", "bad")}<button>Unblock ${who}</button></form>${extra ? `<details class="more"><summary>More actions</summary>${extra}</details>` : ""}`;
    }
    return `<details class="more"><summary>More actions</summary>${extra}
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
  <button>${team.vip ? "Remove VIP" : "Make VIP"}</button>
</form>`;
    }
    // An admin can set the captain straight away (the captain's own transfer needs accepting).
    const captainForm = active && !["completed", "cancelled"].includes(t.status)
        ? `<form method="post" action="${url}/captain" class="inline-form" data-confirm="Make this member the captain of ${h(team.name)}? The current captain loses control of the team.">
  <input name="captain" placeholder="New captain: username or Discord ID" maxlength="40" required>
  <button>Change captain</button>
</form>` : "";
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
    controls += blockControls(url, team, names, blocked, captainForm);
    const kind = { pending: "pending", accepted: "ok", waitlisted: "wait", denied: "bad", withdrawn: "bad" }[team.status];
    // A compact row (logo, name, tag, badges, captain, player count); click to open the
    // roster and actions. Teams awaiting verification start open.
    const captain = h(names.get(team.captain_discord_id) ?? (team.is_bot ? "bot" : team.captain_discord_id));
    return `<details class="team" id="team-${team.id}"${team.status === "pending" || team.id === openId ? " open" : ""}>
  <summary class="team-row">
    ${team.logo_url ? `<img class="logo" src="${h(team.logo_url)}" alt="" referrerpolicy="no-referrer">` : `<span class="logo noicon">${h(team.tag.slice(0, 3))}</span>`}
    <span class="team-name"><strong>${h(team.name)}</strong> <span class="muted">[${h(team.tag)}]</span></span>
    <span class="team-meta muted small">${icon("users-three")} ${team.players.length} · ${icon("crown")} ${captain}</span>
    <span class="team-badges">${team.vip ? badge(team.vip_by_admin ? "VIP · organisers" : "VIP", "vip") : ""}${team.is_bot ? badge("Bot", "draft") : ""}${badge(TEAM_STATUS_LABELS[team.status], kind)}</span>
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
    const canAdd = ["draft", "registration", "closed"].includes(t.status);
    const body = `<div class="page-head"><div><h1>Registrations</h1></div>
  ${canAdd ? `<a class="button primary" href="${url}/new">${icon("plus")} Register a team</a>` : ""}</div>
<nav class="tabs">${tabs}</nav>
${bulk}
${info.note ? `<p class="muted small">${h(info.note)}</p>` : ""}
${list.length ? list.map(team => teamCard(ctx.guild, t, team, names, blocked, openId)).join("") : `<section class="card"><p class="muted">${h(info.empty)}</p></section>`}`;
    return tournamentLayout({ ctx, t, active: "teams", title: "Registrations", body });
}

// An admin registers a team for someone else (an invited or collab team).
export function addTeamPage({ ctx, t }) {
    const url = `${base(ctx.guild, t)}/teams`;
    const rows = Array.from({ length: t.max_players }, (_, i) => `<tr>
  <td>${i + 1}${i >= t.min_players ? ` <span class="muted small">sub</span>` : ""}</td>
  <td><input name="ign_${i + 1}" maxlength="50" aria-label="Player ${i + 1} in-game name"${i < t.min_players ? " required" : ""}></td>
  <td><input name="game_${i + 1}" inputmode="numeric" maxlength="15" aria-label="Player ${i + 1} player ID"${i < t.min_players ? " required" : ""}></td>
  <td><input name="discord_${i + 1}" maxlength="40" placeholder="optional" aria-label="Player ${i + 1} Discord username or ID"></td>
</tr>`).join("");
    const card = settingCard({
        title: "Team", action: `${url}/new`,
        desc: `The captain gets the team on Discord (<strong>My team</strong>) and can edit it from there. The usual checks run (bans, duplicate players, the team tag on ${h(t.min_tagged_players)} players); the manual ones count as done, so the team goes straight in, or on the waitlist when the tournament is full.`,
        body: `<div class="grid-form pair">
      <label>Team name<input name="name" maxlength="50" required></label>
      <label>Tag<input name="tag" maxlength="12" required></label>
      <label>Captain<input name="captain" maxlength="40" placeholder="Discord username or ID" required></label>
      <label>Logo link (optional)<input name="logo_url" type="url" maxlength="500" placeholder="https://"></label></div>
    <label class="check"><input type="checkbox" name="vip" value="1"> VIP: skips the waitlist. The organisers' own place, so it doesn't use one of the VIP slots on sale.</label>
    <div class="scroll"><table class="compact"><thead><tr><th>#</th><th>In-game name</th><th>Player ID</th><th>Discord</th></tr></thead><tbody>${rows}</tbody></table></div>
    <p class="muted small">The first ${h(t.min_players)} players start, the rest are subs.</p>`,
        buttons: `<a class="button" href="${url}">Cancel</a><button class="primary">Register team</button>`,
    });
    const body = `<div class="page-head"><div><h1>Register a team</h1>
  <p class="muted">For a team you're adding yourself, e.g. an invited or collab team.</p></div></div>
${card}`;
    return tournamentLayout({ ctx, t, active: "teams", title: "Register a team", width: "narrow", body,
        crumb: [["Registrations", url], ["Register a team"]] });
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

// One line about a round of day picks, with a link to its page.
function roundSummary(url, round, view) {
    const picked = view ? `${view.picked.length}/${view.eligible} teams picked` : "";
    return `<div class="row-between"><p class="muted small">Day picks ${badge(ROUND_LABELS[round.status], round.status === "open" ? "registration" : round.status === "drawn" ? "ok" : "closed")} ${h(picked)}${view?.missing.length ? ` · <b>${view.missing.length} still to pick</b>` : ""}</p>
  <a class="button" href="${url}/picks/${round.id}">Day picks</a></div>`;
}

// Draw page card: send the first stage's day picks, or follow the round.
function firstPicksCard(url, t, preview, offer, round, view) {
    if (round) {
        const out = preview.picks ? preview.picks.waitlist.length + preview.picks.noPick.length : 0;
        return `<section class="card">
  <h2>Day picks · ${h(round.stage_name)}</h2>
  ${roundSummary(url, round, view)}
  ${preview.picks ? `<p class="muted small">The draw places teams from their picks: fewest days first, then whoever picked first. Drawn now, <b>${preview.picks.placed}</b> teams get a group${out ? ` and <b>${out}</b> go on the waitlist` : ""}.</p>` : ""}
  ${offer.blocker ? "" : `<form method="post" action="${url}/picks" data-confirm="Send the day picks again? The groups are re-planned from the accepted teams; picks already made are kept."><button>Resend day picks</button></form>`}
</section>`;
    }
    return `<section class="card">
  <h2>Day picks</h2>
  <p class="muted small">Each group plays on its own day (from the schedule). Send the ${offer.groupCount > 1 ? `${h(offer.groupCount)} groups of the ${h(offer.stageName)}` : "groups"} to the captains and they press every day they can play. The draw then places teams that can play the fewest days first, then whoever picked first. Teams that don't pick, or whose days are full, go on the waitlist.</p>
  ${offer.blocker ? `<p class="muted small">${h(offer.blocker)}</p>` : `<form method="post" action="${url}/picks" data-confirm="Send day picks for ${h(offer.groupCount)} groups to the captains? Picks are posted in the announcements channel.">
  <button class="primary">Send day picks</button></form>`}
  <p class="muted small">Skip this to draw the groups at random.</p>
</section>`;
}

export function drawPage({ ctx, t, preview, stages, teamNames, rounds = [], roundViews = new Map(), offer = null }) {
    const url = base(ctx.guild, t);
    const drawn = stages.length > 0;
    const roundFor = order => rounds.find(r => r.stage_order === order && r.status !== "cancelled") ?? null;
    const button = preview.blocker
        ? `<p class="flash err">${h(preview.blocker)}</p>`
        : `<form method="post" action="${url}/draw" data-confirm="${drawn ? "Redraw every group? The current draw is thrown away." : `Draw groups now${preview.picks ? " from the day picks" : ""}? Settings lock and the tournament starts.`}">
  <button class="primary">${drawn ? "Redraw groups" : "Draw groups"}</button></form>`;
    const stageList = stages.map((s, i) => {
        const round = i > 0 ? roundFor(s.stage_order) : null;
        const waiting = !s.groups.length && s.status === "pending" && stages[i - 1]?.status === "completed";
        const empty = waiting
            ? `<p class="muted">${h(stages[i - 1].name)} has finished.${round ? " Captains are picking their days." : ""} Draw ${h(s.name)} when ready.</p>
  <div class="actions">${round ? `<a class="button" href="${url}/picks/${round.id}">Day picks</a>` : ""}<form method="post" action="${url}/stages/${s.id}/draw" data-confirm="Draw ${h(s.name)} now${round ? " from the day picks" : ""}?"><button class="primary">Draw ${h(s.name)}</button></form></div>`
            : `<p class="muted">Filled when the previous stage finishes.</p>`;
        return `<section class="card">
  <div class="row-between"><h2>${h(s.name)} ${badge(waiting ? "waiting for draw" : s.status, waiting ? "wait" : s.status)} ${badge(VISIBILITY_LABELS[s.results_visibility], s.results_visibility)}</h2>
  ${s.groups.length ? `<a class="button" href="${url}/stages/${s.id}">Results</a>` : ""}</div>
  ${s.groups.length ? `<div class="groups">${s.groups.map(g => `<div class="group"><h4>${groupDot(s, g)}${h(groupLabel(s, g))} <span class="muted">(${g.teamIds.length})</span></h4><ol>${g.teamIds.map(id => `<li>${h(teamNames.get(id) ?? id)}</li>`).join("")}</ol></div>`).join("")}</div>` : empty}
  ${round && s.groups.length ? roundSummary(url, round, roundViews.get(s.stage_order)) : ""}
</section>`;
    }).join("");
    const first = roundFor(1);
    const picksCard = !drawn && offer && t.status === "closed" ? firstPicksCard(url, t, preview, offer, first, roundViews.get(1)) : "";
    const body = `<h1>Groups &amp; results</h1>
${picksCard}
<section class="card">
  <h2>${drawn ? "Draw" : "Plan"} for ${preview.teamCount} accepted teams</h2>
  ${preview.plan.length ? planTable(drawn ? stages : preview.plan, drawn ? url : null) : `<p class="muted">Not enough teams to plan stages.</p>`}
  ${drawn ? "" : `<p class="muted small">The finals play ${h(Number(t.finals_games) > 0 ? t.finals_games : t.games_per_stage)} games; change it with <b>Games in the finals</b> in <a href="${url}/settings">Settings</a>. After the draw each stage's games can be changed here until it finishes.</p>`}
  <p class="muted small">Up to ${h(t.teams_per_group)} teams per group. The top teams of each group go through; leftover slots go to the best of the rest (wildcards). Stages over several days open day picks for their teams when the stage before finishes. ${drawn ? "You can redraw until the first result is entered." : ""}</p>
  ${drawn && first ? roundSummary(url, first, roundViews.get(1)) : ""}
  ${t.status === "completed" ? "" : button}
</section>
${stageList}`;
    return tournamentLayout({ ctx, t, active: "groups", title: "Groups & results", body });
}

// Day picks for one stage: the days, who picked what (first come first), who hasn't
// (to chase up), and what a draw would do right now.
export function picksPage({ ctx, t, view, names, projection, teamNames }) {
    const url = base(ctx.guild, t);
    const { round, days, picked, missing } = view;
    const open = round.status === "open";
    const live = ["open", "closed"].includes(round.status);
    const captain = team => (team.is_bot ? "bot" : h(names.get(team.captain_discord_id) ?? team.captain_discord_id));
    const dayLabel = d => `${h(d.label)}${d.startsAt ? ` <span class="muted">· ${h(formatDay(d.startsAt))} ${h(formatClock(d.startsAt))}</span>` : ""}`;
    const sizes = projection?.groups.map(g => g.length) ?? [];
    const remind = open && missing.length
        ? `<form method="post" action="${url}/picks/${round.id}/remind" data-confirm="Message the ${missing.length} captain${missing.length === 1 ? "" : "s"} who haven't picked?"><button>Remind ${missing.length} captain${missing.length === 1 ? "" : "s"}</button></form>`
        : "";
    const drawForm = !live ? "" : round.stage_order === 1
        ? `<a class="button primary" href="${url}/draw">Draw groups</a>`
        : projection?.stageId ? `<form method="post" action="${url}/stages/${projection.stageId}/draw" data-confirm="Draw ${h(round.stage_name)} now from these picks?"><button class="primary">Draw ${h(round.stage_name)}</button></form>` : "";
    const actions = live ? `<div class="actions">
  <form method="post" action="${url}/picks/${round.id}/${open ? "close" : "open"}"${open ? ` data-confirm="Close picks? Captains can't change them any more."` : ""}><button>${open ? "Close picks" : "Reopen picks"}</button></form>
  <form method="post" action="${url}/picks/${round.id}/repost"><button>Repost message</button></form>
  ${drawForm}
</div>` : "";

    const dayRows = days.map((d, i) => `<tr><td>${dayLabel(d)}</td><td>${d.count}</td><td>${d.only || "—"}</td>${projection ? `<td>${sizes[i] ?? 0}</td>` : ""}</tr>`).join("");
    const missingRows = missing.map(team => `<tr><td>${h(team.name)} <span class="muted">[${h(team.tag)}]</span></td><td>${captain(team)}</td><td>${badge(TEAM_STATUS_LABELS[team.status] ?? team.status, team.status === "accepted" ? "ok" : "wait")}</td></tr>`).join("");
    const pickedRows = picked.map((p, i) => `<tr><td class="muted">${i + 1}</td><td>${h(p.team.name)} <span class="muted">[${h(p.team.tag)}]</span>${p.team.vip ? ` ${badge("VIP", "vip")}` : ""}</td><td>${captain(p.team)}</td>
  <td>${p.picks.map(n => h(days[n - 1]?.label ?? `Group ${n}`)).join(", ")} <span class="muted">(${p.picks.length})</span></td><td class="muted">${h(formatTime(p.firstAt))}</td></tr>`).join("");
    const outNames = ids => ids.map(id => h(teamNames.get(id) ?? id)).join(", ");
    const projectionText = !projection ? "" : projection.firstStage
        ? (projection.out.length ? `<p class="muted small">Drawn now, these teams go on the waitlist (no room on their days, or no picks): ${outNames(projection.out)}.</p>` : `<p class="muted small">Drawn now, every team gets a group.</p>`)
        : [
            projection.out.length ? `<p class="muted small">Drawn now, these qualifiers have no room on their days and lose their place: ${outNames(projection.out)}.</p>` : `<p class="muted small">Drawn now, every qualifier gets a group.</p>`,
            projection.movedIn.length ? `<p class="muted small">Moving up in their place: ${outNames(projection.movedIn)}.</p>` : "",
        ].join("");
    const messageLink = round.channel_id && round.message_id
        ? ` (<a href="https://discord.com/channels/${h(t.guild_id)}/${h(round.channel_id)}/${h(round.message_id)}">open it</a>)` : "";

    const body = `<div class="row-between"><h1>Day picks · ${h(round.stage_name)} ${badge(ROUND_LABELS[round.status], open ? "registration" : round.status === "drawn" ? "ok" : "closed")}</h1>${actions}</div>
<p class="muted small">Captains press every group they can play on the message in Discord${messageLink}. The draw places teams that can play the fewest days first, then whoever picked first. ${round.stage_order === 1 ? "Teams that don't pick, or whose days are full, go on the waitlist." : "Qualifiers that don't pick can go on any day; a qualifier whose days are all full loses its place to the next best team that can play."}${round.reminded_at ? ` Last reminder sent ${h(formatTime(round.reminded_at))}.` : ""}</p>
<section class="card">
  <h2>Days</h2>
  <div class="scroll"><table class="compact"><thead><tr><th>Group</th><th>Can play</th><th>Only this day</th>${projection ? "<th>Drawn now</th>" : ""}</tr></thead><tbody>${dayRows}</tbody></table></div>
  ${projectionText}
</section>
<section class="card">
  <div class="row-between"><h2>Not picked yet (${missing.length})</h2>${remind}</div>
  ${missing.length ? `<div class="scroll"><table class="compact"><thead><tr><th>Team</th><th>Captain</th><th>Status</th></tr></thead><tbody>${missingRows}</tbody></table></div>` : `<p class="muted">Every team has picked.</p>`}
</section>
<section class="card">
  <h2>Picked (${picked.length})</h2>
  ${picked.length ? `<div class="scroll"><table class="compact"><thead><tr><th>#</th><th>Team</th><th>Captain</th><th>Can play</th><th>First picked</th></tr></thead><tbody>${pickedRows}</tbody></table></div>` : `<p class="muted">No picks yet.</p>`}
</section>`;
    return tournamentLayout({ ctx, t, active: "groups", title: `Day picks · ${round.stage_name}`, crumb: [["Groups & results", `${url}/draw`], [`Day picks · ${round.stage_name}`]], body });
}

function standingsTable(standings, games) {
    const head = `<tr><th>#</th><th>Team</th>${Array.from({ length: games }, (_, i) => `<th>G${i + 1}</th>`).join("")}<th>WWCD</th><th>Place pts</th><th>Kills</th><th>Total</th></tr>`;
    const rows = standings.map(row => `<tr${row.dq ? ` class="dq"` : ""}>
  <td>${row.rank}</td><td>${h(row.team?.name)}${row.dq ? ` ${badge("DQ", "bad")}` : ""}${row.penalty && !row.dq ? ` <span class="penalty" title="${h(row.penalties.map(p => `${penaltyLabel(p)}: ${p.reason}`).join("; "))}">-${h(row.penalty)}</span>` : ""}</td>
  ${Array.from({ length: games }, (_, i) => { const g = row.byGame[i + 1]; return `<td class="muted">${g ? `${g.voided ? "<s>" : ""}#${g.placement} · ${g.kills}k${g.voided ? "</s>" : ""}` : "—"}</td>`; }).join("")}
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

// Undo "Finish stage & advance" (the running stage), or reopen a finished tournament's finals.
function revertCard(ctx, t, stage, revert) {
    if (!revert) return "";
    const url = `${base(ctx.guild, t)}/stages/${stage.id}/revert`;
    const text = revert.kind === "reopen"
        ? `Reopens ${h(stage.name)}: the tournament runs again, the group channels and captain roles come back and results can be changed.${t.winners_announced_at ? " The winners announcement already posted stays on Discord." : ""}`
        : `Goes back to <b>${h(revert.previous.name)}</b> as it was when it finished: its results, penalties and standings are kept and its group channels come back. Everything in ${h(stage.name)} (groups, results, check-in, penalties, submitted results) and its channels is removed. Use it after finishing a stage by mistake or to fix a result there, then finish it again.`;
    const confirm = revert.kind === "reopen"
        ? `Reopen ${stage.name}? The tournament goes back to in progress.`
        : `Go back to ${revert.previous.name}? ${stage.name}'s groups, results and channels are deleted.`;
    return `<section class="card">
  <div class="row-between"><h2>${revert.kind === "reopen" ? "Reopen the finals" : "Revert this stage"}</h2>
  <form method="post" action="${url}" data-confirm="${h(confirm)}"><button class="danger">${revert.kind === "reopen" ? `Reopen ${h(stage.name)}` : `Back to ${h(revert.previous.name)}`}</button></form></div>
  <p class="muted small">${text}</p>
</section>`;
}

export function stagePage({ ctx, t, stage, templates = [], revert = null, waiting = [] }) {
    const url = base(ctx.guild, t);
    const visibility = `<form method="post" action="${url}/stages/${stage.id}/visibility" class="inline-form">
  <select name="visibility">${Object.entries(VISIBILITY_LABELS).map(([v, label]) => `<option value="${v}"${v === stage.results_visibility ? " selected" : ""}>${h(label)}</option>`).join("")}</select>
  <button>Set visibility</button></form>`;
    const gamesForm = stage.status !== "completed" ? `<form method="post" action="${url}/stages/${stage.id}/games" class="inline-form">
  <input type="number" name="games" min="1" max="20" value="${h(stage.games)}" class="num" aria-label="Games in this stage"><button>Set games</button></form>` : "";
    const advance = stage.status === "active"
        ? `<form method="post" action="${url}/stages/${stage.id}/advance" data-confirm="Finish ${h(stage.name)}? Results here lock and the qualifiers go through: straight into the next stage's groups, or to its day picks when it runs over several days.">
  <button class="primary">Finish stage &amp; advance</button></form>`
        : "";
    const groups = stage.groups.map(g => {
        const sent = waiting.filter(s => s.group_id === g.id).length;
        return `<section class="card">
  <div class="row-between"><h2>${groupDot(stage, g)}${h(groupLabel(stage, g))} <span class="muted small">${g.resultCount}/${g.teamIds.length * stage.games} results</span>${sent ? ` ${badge(`${sent} sent in`, "pending")}` : ""}</h2>
  <a class="button" href="${url}/groups/${g.id}">${stage.status === "active" ? (sent ? "Review & enter results" : "Enter results") : "View"}</a></div>
  ${standingsTable(g.standings, stage.games)}
</section>`;
    }).join("");
    const body = `<div class="row-between"><h1>${h(stage.name)} ${badge(stage.status, stage.status)}</h1><div class="actions">${stage.status === "active" ? `<a class="button" href="${url}/stages/${stage.id}/room">Room info</a><a class="button" href="${url}/stages/${stage.id}/checkin">Check-in${stage.checkin_status === "open" ? " (open)" : ""}</a>` : ""}${gamesForm}${visibility}${advance}</div></div>
<p class="muted small">Visibility: <b>${h(VISIBILITY_LABELS[stage.results_visibility])}</b>. Public standings are posted to the results channel${t.results_channel_id ? "" : ` (none set yet: pick one in <a href="${url}/settings">Settings</a>)`} and update when you save results. Top ${h(stage.advance_per_group || "—")} per group${stage.wildcards ? ` + ${h(stage.wildcards)} wildcards` : ""} advance.</p>
${groups}
${spaceCard(ctx, t, stage)}
${teamListCard(ctx, t, stage)}
${sheetsCard(ctx, t, stage, templates)}
${revertCard(ctx, t, stage, revert)}`;
    return tournamentLayout({ ctx, t, active: "groups", title: stage.name, crumb: [["Groups & results", `${url}/draw`], [stage.name]], body });
}

// Results captains sent in from Discord, waiting for staff (newest first).
function submissionsCard(ctx, t, detail, waiting, recent, names) {
    const url = base(ctx.guild, t);
    const live = detail.stage.status === "active";
    const entered = (teamId, game) => detail.results.find(r => r.team_id === teamId && r.game_number === game);
    const pending = waiting.map(s => {
        const current = entered(s.team_id, s.game_number);
        const clash = detail.results.find(r => r.game_number === s.game_number && r.placement === s.placement && r.team_id !== s.team_id);
        const clashTeam = clash ? detail.teams.find(team => team?.id === clash.team_id)?.name : null;
        return `<div class="submission">
  <a href="${url}/submissions/${s.id}/shot" target="_blank" rel="noopener" class="shot"><img src="${url}/submissions/${s.id}/shot" alt="Screenshot from ${h(s.team_name)}" loading="lazy"></a>
  <div class="grow">
    <p><b>${h(s.team_name)}</b> <span class="muted">[${h(s.team_tag)}]</span> · Game ${h(s.game_number)} · <b>#${h(s.placement)}</b> · ${h(s.kills)} kill${s.kills === 1 ? "" : "s"}</p>
    <p class="muted small">Sent by ${h(names.get(s.submitted_by) ?? s.submitted_by)} ${h(formatTime(s.created_at))}${current ? ` · already entered: #${h(current.placement)}, ${h(current.kills)} kills (approving replaces it)` : ""}</p>
    ${clashTeam ? `<p class="flash err small">${h(clashTeam)} is already #${h(s.placement)} in game ${h(s.game_number)}. Fix the grid below first, or deny this one.</p>` : ""}
    ${live ? `<div class="actions">
      <form method="post" action="${url}/submissions/${s.id}/review"><input type="hidden" name="action" value="approve"><button class="primary">Approve</button></form>
      <form method="post" action="${url}/submissions/${s.id}/review" class="inline-form"><input type="hidden" name="action" value="deny"><input name="reason" maxlength="300" placeholder="Why (sent to the captain)"><button class="danger">Deny</button></form>
    </div>` : ""}
  </div>
</div>`;
    }).join("");
    const STATES = { approved: ["Approved", "ok"], denied: ["Denied", "bad"], superseded: ["Replaced", "draft"] };
    const history = recent.length ? `<details><summary class="muted small">Checked earlier (${recent.length})</summary>
  <div class="scroll"><table class="compact"><thead><tr><th>Team</th><th>Game</th><th>Result</th><th></th><th>By</th><th>Screenshot</th></tr></thead><tbody>${recent.map(s => `<tr>
    <td>${h(s.team_name)}</td><td>${h(s.game_number)}</td><td>#${h(s.placement)} · ${h(s.kills)}k</td>
    <td>${badge(...(STATES[s.status] ?? [s.status, "draft"]))}${s.reason ? ` <span class="muted small">${h(s.reason)}</span>` : ""}</td>
    <td class="muted">${h(s.reviewed_by ? names.get(s.reviewed_by) ?? s.reviewed_by : "—")}</td>
    <td><a href="${url}/submissions/${s.id}/shot" target="_blank" rel="noopener">Open</a></td></tr>`).join("")}</tbody></table></div></details>` : "";
    return `<section class="card">
  <h2>Sent in by captains ${waiting.length ? badge(`${waiting.length} waiting`, "pending") : ""}</h2>
  ${pending || `<p class="muted small">Captains send their placement, kills and a screenshot with the <b>Submit result</b> button in their group's results channel. They show up here to approve.</p>`}
  ${history}
</section>`;
}

function penaltiesCard(ctx, t, detail) {
    const url = base(ctx.guild, t);
    const live = detail.stage.status === "active";
    const teamName = id => detail.teams.find(team => team?.id === id)?.name ?? "?";
    const list = detail.penalties.map(p => `<tr>
  <td>${h(teamName(p.team_id))}</td><td>${badge(penaltyLabel(p), p.kind === "dq" ? "bad" : "pending")}</td><td>${h(p.reason)}</td>
  <td>${live ? `<form method="post" action="${url}/penalties/${p.id}/delete" data-confirm="Remove this penalty?"><button class="small">Remove</button></form>` : ""}</td>
</tr>`).join("");
    const form = live ? `<form method="post" action="${url}/groups/${detail.group.id}/penalties" class="stack penalty-form">
    <div class="grid-form pair">
      <label>Team<select name="team_id" required><option value="">Pick a team…</option>${detail.teams.filter(Boolean).map(team => `<option value="${team.id}">${h(team.name)}</option>`).join("")}</select></label>
      <label>Rule broken<select name="preset" data-penalty-preset><option value="">Other (write the reason)</option>${PENALTY_PRESETS.map(p => `<option value="${h(p.reason)}" data-kind="${p.kind}">${h(p.reason)} → ${h(PENALTY_KINDS[p.kind])}</option>`).join("")}</select></label>
      <label>Penalty<select name="kind" required>${Object.entries(PENALTY_KINDS).map(([k, label]) => `<option value="${k}">${h(label)}</option>`).join("")}</select></label>
      <label>Points to take off<input type="number" name="points" min="1" max="500" placeholder="Point deduction only"></label>
      <label>Game<input type="number" name="game" min="1" max="${h(detail.stage.games)}" placeholder="No points for a game only"></label>
      <label>Reason<input name="reason" maxlength="200" required placeholder="Shown with the standings"></label>
    </div>
    <div><button class="primary">Add penalty</button></div>
  </form>` : "";
    return `<section class="card">
  <h2>Penalties</h2>
  ${list ? `<div class="scroll"><table class="compact"><thead><tr><th>Team</th><th>Penalty</th><th>Reason</th><th></th></tr></thead><tbody>${list}</tbody></table></div>` : `<p class="muted small">No penalties in this group.</p>`}
  ${form}
  <p class="muted small">A disqualified team drops to the bottom and can't qualify. "No points for a game" scores that game as 0. Standings and the posted results update straight away.</p>
</section>`;
}

export function groupPage({ ctx, t, detail, waiting = [], recent = [], names = new Map() }) {
    const url = base(ctx.guild, t);
    const { stage, group, results, standings, teams } = detail;
    const live = stage.status === "active";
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
    const body = `<h1>${h(stage.name)} · ${h(label)}</h1>
${live || waiting.length || recent.length ? submissionsCard(ctx, t, detail, waiting, recent, names) : ""}
${live ? `<section class="card">
  <h2>Results</h2>
  <p class="muted small">Enter each team's placement (1-${teams.length}) and kills per game. Leave a placement blank if the game hasn't been played. Totals update as you type; standings update when you save.</p>
  <form method="post" action="${url}/groups/${group.id}/results">
    <div class="scroll"><table class="results" data-points="${points}">
      <thead><tr><th rowspan="2">Team</th>${gameHeads}<th rowspan="2">Total</th></tr><tr>${subHeads}</tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
    <button class="primary">Save results</button>
  </form>
</section>` : ""}
<div class="split">
<section class="card grow"><h2>Standings${live ? " (saved)" : ""}</h2>${standingsTable(standings, stage.games)}</section>
<aside class="side">${penaltiesCard(ctx, t, detail)}</aside>
</div>`;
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
  ${kpis([
        kpi({ label: "Checked in", value: `${fmtNum(counts.in)}<small>/${counts.total}</small>`, icon: "check-circle", tone: "teal" }),
        kpi({ label: "Waiting", value: fmtNum(counts.waiting), icon: "clock-counter-clockwise", tone: "amber" }),
        kpi({ label: "Missed", value: fmtNum(counts.late), icon: "prohibit", tone: "red" }),
        kpi({ label: "On the waitlist", value: fmtNum(waitlisted), icon: "list-checks", tone: "blue" }),
    ])}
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
      <label>Game<input type="number" name="game" min="1" max="20" value="1" required data-map-game></label>
      <label>Map <span class="muted small">(from the rotation in Settings)</span><select name="map" data-rotation="${h(JSON.stringify(mapRotation(t)))}"><option value="none">No map</option>${maps.map(m => `<option${m === mapRotation(t)[0] ? " selected" : ""}>${h(m)}</option>`).join("")}</select></label>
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
${kpis([
        kpi({ label: "Accepted", value: `${fmtNum(counts.accepted)}<small>/${h(t.max_teams)}</small>`, icon: "users-three" }),
        kpi({ label: "Waitlisted", value: fmtNum(counts.waitlisted), icon: "list-checks", tone: "blue" }),
        kpi({ label: "Bot teams", value: fmtNum(bots), icon: "squares-four", tone: "teal" }),
    ])}
${sections([
        { id: "fill", title: "1. Fill the tournament", icon: "users-three", desc: "Bot teams take the free slots first; the rest go on the waitlist (so check-in can pull replacements).",
            html: `<section class="card">${beforeDraw ? `<form method="post" action="${url}/bots" class="inline-form">
    <input type="number" name="count" min="1" max="256" value="${Math.max(1, t.max_teams - counts.accepted + 4)}" class="num" aria-label="Number of bot teams">
    <button class="primary">Add bot teams</button>
  </form>
  <p class="muted small">Then close registration and draw the groups as normal.</p>
  <form method="post" action="${url}/bots/remove" class="inline-form" data-confirm="Remove every bot team?"><button class="danger">Remove all bot teams</button></form>`
        : `<p class="muted small">Groups are drawn, so teams can't be added or removed any more.</p>`}</section>` },
        { id: "checkin", title: "2. Check-in", icon: "check-circle", desc: "Make bots check in, or miss the deadline, to test replacements.",
            html: `<section class="card">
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
</section>` },
        { id: "results", title: "3. Results", icon: "trophy", desc: "Fill the games with random results to test advancing.",
            html: `<section class="card">${active ? `<form method="post" action="${url}/results" class="inline-form"><button>Fill ${h(active.name)} with random results</button></form>
  <p class="muted small">Fills every game that has no results yet, in every group. Then finish the stage on its <a href="${stageLink}">results page</a> to test advancing.</p>`
        : `<p class="muted small">Draw the groups first.</p>`}</section>` },
    ])}`;
    return tournamentLayout({ ctx, t, active: "test", title: "Test tools", body, width: "narrow" });
}

// ---------- tournament: Discord messages ----------

export function messagesPage({ ctx, t, channels }) {
    const url = base(ctx.guild, t);
    const postedIn = (channelId, messageId) => (messageId && channels.find(c => c.id === channelId)) || null;
    const signupChannel = postedIn(t.signup_channel_id, t.signup_message_id);
    const state = posted => `<span class="badge ${posted ? "badge-ok" : "badge-draft"}">${posted ? `Posted in #${h(posted.name)}` : "Not posted yet"}</span>`;
    const editor = kind => {
        const { label } = MESSAGE_KINDS[kind];
        const channelId = t[`${kind}_channel_id`];
        const posted = postedIn(channelId, t[`${kind}_message_id`]);
        return settingCard({
            title: `${h(label)} ${state(posted)}`, action: `${url}/messages/${kind}`,
            body: `<textarea name="text" rows="16" maxlength="${MESSAGE_LIMIT}">${h(messageText(t, kind))}</textarea>
    <label class="short-field">Channel${channelSelect("channel_id", channels, channelId, { required: false })}</label>`,
            buttons: `<button name="action" value="reset" class="danger" data-confirm-button="Replace the text with the preset? Your edits are lost.">Reset to preset</button>
      <button name="action" value="save">Save</button>
      <button name="action" value="post" class="primary">${posted ? "Save &amp; update post" : "Save &amp; post"}</button>`,
        });
    };
    const signup = settingCard({
        title: `Sign-up message ${state(signupChannel)}`, action: `${url}/signup`,
        desc: "The message with the Register team and My team buttons. It updates itself as teams sign up. Posting again replaces it.",
        body: `<label class="short-field">Channel${channelSelect("channel_id", channels, t.signup_channel_id)}</label>`,
        buttons: `<button class="primary">${signupChannel ? "Post again" : "Post sign-up message"}</button>`,
    });
    const format = `Supports Discord formatting: <code>**bold**</code>, <code>*italic*</code>, <code>__underline__</code>, <code># Heading</code>, <code>&gt; quote</code>, and lines starting with <code>•</code> or <code>-</code>. Up to ${MESSAGE_LIMIT} characters. Saving updates a message that's already posted; posting to a different channel moves it.`;
    const body = `<h1>Discord messages</h1>
${sections([
        { id: "signup", title: "Sign-up", icon: "users-three", desc: "Where teams register.", html: signup },
        { id: "rules", title: "Rules", icon: "list-checks", desc: format, html: editor("rules") },
        { id: "info", title: "Information", icon: "chat-circle-text", desc: format, html: editor("info") },
    ])}`;
    return tournamentLayout({ ctx, t, active: "messages", title: "Discord messages", body, width: "narrow" });
}

// ---------- tournament: settings ----------

// The settings in three cards (tournament, teams, scoring), each its own form: the
// settings route takes any subset.
const SETTING_GROUPS = [
    { title: "Tournament", desc: "Name, size and how the stages are played.", keys: key => !SETTINGS[key].playerRule && !SETTINGS[key].scoring,
      note: "Games per stage is the default for new stages; each stage's game count can also be changed on its results page. Changing the teams or groups re-plans the schedule. Locks when groups are drawn." },
    { title: "Teams", desc: "Roster rules for every team.", keys: key => SETTINGS[key].playerRule, note: "Locks when registration closes." },
    { title: "Scoring", keys: key => SETTINGS[key].scoring, note: "Editable until the tournament ends; standings recalculate." },
];

function settingsCards(guild, t) {
    const url = base(guild, t);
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
    const pointsTable = `<div class="points-grid">${Array.from({ length: places }, (_, i) => {
        const points = scoring.placement[i + 1];
        return `<label>${ordinal(i + 1)}<input type="number" name="place_${i + 1}" min="0" max="100" value="${points ? h(points) : ""}" placeholder="0"${over ? " disabled" : ""}></label>`;
    }).join("")}</div>`;
    const groupCard = group => settingCard({
        title: group.title, desc: h(group.desc), action: `${url}/settings`, note: h(group.note),
        body: `<div class="grid-form pair">${Object.entries(SETTINGS).filter(([key]) => group.keys(key)).map(field).join("")}</div>`,
    });
    return {
        tournament: groupCard(SETTING_GROUPS[0]),
        teams: groupCard(SETTING_GROUPS[1]),
        scoring: settingCard({
            title: "Scoring", desc: "Points for each finishing place in a game. Leave a place empty for 0 points.", action: `${url}/settings`,
            body: `${pointsTable}<label class="short-field">${h(SETTINGS.kill_points.label)}<input type="number" name="kill_points" min="${SETTINGS.kill_points.min}" max="${SETTINGS.kill_points.max}" value="${h(t.kill_points)}"${over ? " disabled" : ""}></label>`,
            note: "Editable until the tournament ends; standings recalculate.",
        }),
        prizes: prizeCard(guild, t),
    };
}

// Prize pool: shown on the information message and in the winners announcement.
function prizeCard(guild, t) {
    const prizes = prizePlaces(t);
    const places = Math.min(MAX_PRIZE_PLACES, Math.max(5, prizes.length + 2));
    return settingCard({
        title: "Prize pool", id: "prizes", action: `${base(guild, t)}/prizes`,
        desc: "Shown under the information message (it updates by itself), in the winners announcement, and in the message each winning captain gets.",
        body: `<label>Total<input name="total" maxlength="100" value="${h(t.prize_total)}" placeholder="e.g. 150€ + 7 x 325 UC"></label>
    <div><span class="field-title">Prize for each finishing place</span>
    <div class="points-grid prize-grid">${Array.from({ length: places }, (_, i) => `<label>${h(ordinal(i + 1))}<input name="prize_${i + 1}" maxlength="60" value="${h(prizes[i] ?? "")}" placeholder="${i < 3 ? ["50€", "30€", "20€"][i] : ""}"></label>`).join("")}</div></div>
    <label>Extra prizes (one per line)<textarea name="extras" rows="3" maxlength="1000" placeholder="10€ for each map winner in the finals&#10;325 UC for the MVP of each qualifier">${h(t.prize_extras)}</textarea></label>
    <label>How prizes are paid<textarea name="note" rows="3" maxlength="1000" placeholder="Prizes are paid via PayPal to the team manager within two weeks of winning.">${h(t.prize_note)}</textarea></label>`,
        note: "Leave unused places empty. Save to add more places.",
    });
}

// Map rotation (fills in the room info form) and the first-game reminder.
function matchdayCard(guild, t) {
    const rotation = t.map_rotation ? mapRotation(t) : [];
    const shown = mapRotation(t);
    const games = Math.min(MAX_ROTATION, Math.max(Number(t.finals_games) || 0, Number(t.games_per_stage) || 4, shown.length));
    const mapSelect = i => `<label>Game ${i + 1}<select name="map_${i + 1}"><option value="">—</option>${MAPS.map(m => `<option${m === (rotation.length ? rotation[i] : shown[i]) ? " selected" : ""}>${h(m)}</option>`).join("")}</select></label>`;
    return settingCard({
        title: "Maps &amp; reminder", action: `${base(guild, t)}/matchday-settings`,
        desc: `The map rotation fills in the map when you send room info${t.map_rotation ? "" : " (the preset until you save one)"}. Longer stages repeat it from game 1.`,
        body: `<div class="grid-form pair">${Array.from({ length: games }, (_, i) => mapSelect(i)).join("")}</div>
    <label class="short-field">Remind each group before its first game (minutes, 0 = off)<input type="number" name="reminder_minutes" min="0" max="1440" value="${h(t.reminder_minutes ?? 30)}" required></label>`,
        note: "The reminder pings the group's role in its announcements channel, using the first game's time on the schedule.",
    });
}

function visibilityCards(guild, t, roles) {
    const url = `${base(guild, t)}/visibility`;
    const isPublic = Number(t.channels_public) === 1;
    const state = !isPublic ? ["Private", "Only the bot manager role sees the tournament's channels."]
        : t.test_mode ? ["Public for testers", "The test role and members below can read the public channels."]
            : ["Public", "Everyone can read the public channels. captain-chat, tournament-logs and VIP tickets stay private."];
    const card = settingCard({
        title: "Visibility", desc: "Who can see the tournament's channels. Opening registration makes them public.",
        body: `<div class="setting-state"><span class="dot${isPublic ? " on" : ""}"></span><div><b>${state[0]}</b><p class="muted small">${state[1]}</p></div></div>`,
        buttons: `<form method="post" action="${url}"><input type="hidden" name="public" value="${isPublic ? "0" : "1"}">
      <button class="${isPublic ? "" : "primary"}"${isPublic ? ` data-confirm="Hide the tournament's channels from everyone but the bot managers?"` : ""}>${isPublic ? "Make private" : (t.test_mode ? "Make public for testers" : "Make public")}</button></form>`,
    });
    if (!t.test_mode) return card;
    return card + settingCard({
        title: "Testers", action: url,
        desc: "Test mode: \"public\" only shows the channels to these testers, not the whole server. They can also watch every group's channels in every stage (read-only), even when their own team is out.",
        body: `<input type="hidden" name="testers" value="1"><div class="grid-form pair">
      <label>Test role<select name="test_role_id"><option value="">No role</option>${roles.map(r => `<option value="${h(r.id)}"${r.id === t.test_viewer_role_id ? " selected" : ""}>@${h(r.name)}</option>`).join("")}</select></label>
      <label>Test members (user IDs)<textarea name="test_user_ids" rows="2" maxlength="600" placeholder="361984317930471426, ...">${h(String(t.test_viewer_ids ?? "").split(",").filter(Boolean).join(", "))}</textarea></label></div>`,
        buttons: `<button class="primary">Save testers</button>`,
    });
}

function captainRoleCard(guild, t, roles) {
    const current = roles.find(r => r.id === t.captain_role_id);
    const options = roles.map(r => `<option value="${h(r.id)}"${r.id === t.captain_role_id ? " selected" : ""}${r.problem && r.id !== t.captain_role_id ? " disabled" : ""}>@${h(r.name)}${r.problem ? " (bot can't assign)" : ""}</option>`).join("");
    return settingCard({
        title: "Captain role", action: `${base(guild, t)}/captain-role`,
        desc: "Given to each accepted team's captain and removed when the team leaves or the tournament ends. Only people the bot gave it to lose it.",
        body: `${current?.problem ? `<p class="flash err">${h(current.problem)}</p>` : ""}<label class="short-field">Role<select name="role_id"><option value="">No captain role</option>${options}</select></label>`,
        note: "Roles marked \"bot can't assign\" are above the bot's own role or need Manage Roles.",
    });
}

function scheduleCard(guild, t) {
    const canOpen = ["draft", "closed"].includes(t.status);
    const canClose = ["draft", "registration", "closed"].includes(t.status);
    return settingCard({
        title: "Registration schedule", action: `${base(guild, t)}/schedule`,
        desc: `Opens and closes registration automatically (${h(zoneLabel())}).`,
        body: `<div class="grid-form pair">
      <label>Opens at<input type="datetime-local" name="opens_at" value="${h(toInput(t.registration_opens_at))}"${canOpen ? "" : " disabled"}></label>
      <label>Closes at<input type="datetime-local" name="closes_at" value="${h(toInput(t.registration_closes_at))}"${canClose ? "" : " disabled"}></label></div>`,
        note: "The Open / Close buttons on the Overview still work any time and replace the timed action.",
        buttons: `<button name="clear" value="1" class="danger">Clear</button><button class="primary">Save schedule</button>`,
    });
}

function templateSelect(name, templates, selected, empty) {
    return `<select name="${name}"><option value="">${h(empty)}</option>${templates.map(tp => `<option value="${tp.id}"${tp.id === selected ? " selected" : ""}>${h(tp.name)}</option>`).join("")}</select>`;
}

const SETTINGS_SECTIONS = {
    general: { title: "General", icon: "gear-six", desc: "The tournament's format, roster rules and when registration runs." },
    scoring: { title: "Scoring & prizes", icon: "trophy", desc: "How games are scored and what the winners get." },
    matchday: { title: "Match day", icon: "calendar-blank", desc: "Maps, reminders and check-in on game days." },
    discord: { title: "Discord", icon: "chat-circle-text", desc: "The tournament's channels, who sees them, and where the bot posts." },
    sheets: { title: "Results sheets", icon: "list-checks", desc: "The images posted with standings and team line-ups." },
};

export function settingsPage({ ctx, t, channels, roles, templates = [] }) {
    const url = base(ctx.guild, t);
    const cards = settingsCards(ctx.guild, t);
    const category = t.discord_category_id && ctx.guild.channels.cache.get(t.discord_category_id);
    const discordChannels = settingCard({
        title: "Discord channels", action: `${url}/channels`,
        desc: category
            ? `The tournament's channels are in the <b>${h(category.name)}</b> category. Creating again only adds channels that are missing.`
            : "Creates a category named after the tournament with announcements, information, schedule, results, rules, registration, captain-chat, vip and (if the server has none yet) tournament-logs, plus a private VIP tickets category.",
        buttons: `<button${category ? "" : ` class="primary"`}>Create channels</button>`,
    });
    const checkIn = settingCard({
        title: "Automatic check-in", action: `${url}/checkin-settings`,
        desc: "After you send the first check-in, every other group's check-in opens by itself before its first game on the schedule, so the schedule needs dates.",
        body: `<label class="check"><input type="checkbox" name="enabled" value="1"${Number(t.auto_checkin ?? 1) ? " checked" : ""}> Open later check-ins automatically</label>
      <div class="grid-form pair">
        <label>Opens (hours before the first game)<input type="number" name="open_hours" min="1" max="168" value="${h(t.checkin_open_hours ?? 24)}" required></label>
        <label>Lasts (hours)<input type="number" name="window_hours" min="1" max="168" value="${h(t.checkin_window_hours ?? 18)}" required></label>
        <label>Replacements get (minutes)<input type="number" name="replace_minutes" min="5" max="1440" value="${h(t.checkin_replace_minutes ?? 60)}" required></label>
      </div>`,
        note: "Teams that miss check-in are replaced by the next team in line, who gets a short window.",
    });
    const announcements = settingCard({
        title: "Announcements", action: `${url}/announcements`,
        desc: "Whenever registration opens or closes, the bot announces it here with a link to the sign-up message. Day picks are posted here too.",
        body: `<div class="grid-form pair">
      <label>Channel${channelSelect("channel_id", channels, t.announce_channel_id, { required: false, empty: "Don't announce" })}</label>
      <label>Ping<select name="role_id"><option value="">No ping</option><option value="${h(ctx.guild.id)}"${t.announce_role_id === ctx.guild.id ? " selected" : ""}>@everyone</option>${roles.map(r => `<option value="${h(r.id)}"${r.id === t.announce_role_id ? " selected" : ""}>@${h(r.name)}</option>`).join("")}</select></label></div>`,
    });
    const resultsChannel = settingCard({
        title: "Results channel", action: `${url}/results-channel`, desc: "Public standings are posted here.",
        body: `<label class="short-field">Channel${channelSelect("channel_id", channels, t.results_channel_id)}</label>`,
    });
    const sheetsLink = `<a href="${base(ctx.guild)}/sheets">Results sheets</a>`;
    const sheets = settingCard({
        title: "Results sheet", action: `${url}/sheet-template`,
        desc: "The default sheet background for this tournament. Each stage can use its own (pick it on the stage page).",
        body: `<label class="short-field">Template${templateSelect("template_id", templates.filter(tp => tp.kind !== "teamlist"), t.sheet_template_id, "No default")}</label>`,
        note: `Manage templates under ${sheetsLink}.`,
    }) + settingCard({
        title: "Team list sheet", action: `${url}/teamlist-template`,
        desc: "Logo and name tiles for every team in a stage, e.g. the grand finals line-up. Make or post it from the stage's page.",
        body: `<label class="short-field">Template${templateSelect("template_id", templates.filter(tp => tp.kind === "teamlist"), t.teamlist_template_id, "None")}</label>`,
        note: `Upload one as a <b>Team list</b> under ${sheetsLink}.`,
    });

    const S = SETTINGS_SECTIONS;
    const body = `<h1>Settings</h1>
${sections([
        { id: "general", ...S.general, html: cards.tournament + cards.teams + scheduleCard(ctx.guild, t) },
        { id: "scoring", ...S.scoring, html: cards.scoring + cards.prizes },
        { id: "matchday", ...S.matchday, html: matchdayCard(ctx.guild, t) + checkIn },
        { id: "discord", ...S.discord, html: discordChannels + visibilityCards(ctx.guild, t, roles) + announcements + resultsChannel + captainRoleCard(ctx.guild, t, roles) },
        { id: "sheets", ...S.sheets, html: sheets },
    ])}`;
    return tournamentLayout({ ctx, t, active: "settings", title: "Settings", body, width: "narrow" });
}

// ---------- statistics ----------

// One tournament: from sign-up to the final, where teams dropped out, and who played.
export function statsPage({ ctx, t, stats: s }) {
    const url = base(ctx.guild, t);
    const step = key => s.funnel.find(f => f.key === key);
    const placed = step("placed").value;
    const firstStage = s.funnel.find(f => f.key.startsWith("stage"));
    const played = firstStage && !firstStage.pending ? firstStage.value : null;
    const showRate = s.checkin ? rate(s.checkin.checkedIn, s.checkin.expected) : null;
    const returningRate = rate(s.players.returning, s.players.unique);
    const tiles = kpis([
        kpi({ label: "Teams signed up", value: fmtNum(s.teams), icon: "users-three", href: `${url}/teams`,
            sub: `for ${t.max_teams} places`, spark: s.perDay.map(d => d.value) }),
        kpi({ label: "Got a place", value: fmtNum(placed), icon: "check-circle", tone: "teal",
            sub: s.teams ? `${pct(rate(placed, s.teams))} of sign-ups` : "no sign-ups yet" }),
        kpi({ label: "Show-up rate", value: pct(showRate), icon: "clock-counter-clockwise", tone: "amber",
            sub: s.checkin ? `${s.checkin.checkedIn} of ${s.checkin.expected} checked in` : "check-in not sent yet" }),
        kpi({ label: "Players", value: fmtNum(s.players.unique), icon: "crown", tone: "blue",
            sub: s.players.unique ? `${pct(returningRate)} played here before` : "no rosters yet" }),
    ]);
    const busiest = s.perDay.reduce((best, d) => (!best || d.value > best.value ? d : best), null);
    const signups = `<section class="card chart-card">
  <div class="chart-head"><div><h2>Sign-ups per day</h2><p class="muted small">Every team that registered, including ones later denied or withdrawn.</p></div></div>
  ${columnChart(s.perDay.map(d => ({ label: shortDay(d.day), value: d.value, tip: `${shortDay(d.day)}: ${d.value} sign-up${d.value === 1 ? "" : "s"}` })))}
  ${facts([
        { label: "First sign-up", value: s.firstSignup ? h(formatTime(s.firstSignup)) : "—" },
        { label: "Busiest day", value: busiest?.value ? `${h(shortDay(busiest.day))} · ${busiest.value}` : "—" },
        { label: "Filled every place", value: s.fillTime != null ? `in ${h(duration(s.fillTime))}` : "not yet", hint: s.fillTime != null ? "from the first sign-up" : `${Math.max(0, t.max_teams - s.teams)} short of ${t.max_teams}` },
    ])}
</section>`;
    const outcomes = s.outcomes.length ? `<section class="card"><div class="outcomes">${s.outcomes.map(o => `<div class="outcome" data-tip="${h(`${o.label}: ${o.value} (${pct(rate(o.value, s.teams))} of sign-ups)`)}">
  <div class="row-between"><span><b>${h(o.label)}</b> <span class="muted small">${h(o.hint)}</span></span><span class="outcome-num">${fmtNum(o.value)} <span class="muted small">${pct(rate(o.value, s.teams))}</span></span></div>
  <div class="meter"><div data-w="${(rate(o.value, s.teams) * 100).toFixed(1)}"></div></div></div>`).join("")}</div></section>`
        : `<section class="card"><p class="muted">No team has dropped out.</p></section>`;
    const body = `<div class="page-head"><div><h1>Statistics</h1><p class="muted">How ${h(t.name)} went, from sign-up to the final.${t.test_mode ? " Test mode: bot teams are counted." : ""}</p></div></div>
${tiles}
${sections([
        { id: "funnel", title: "From sign-up to the final", icon: "tree-structure", desc: "How many teams made it through each step. The number on the right is the drop from the step before.",
            html: `<section class="card">${funnelChart(s.funnel)}</section>` },
        { id: "signups", title: "Sign-ups", icon: "calendar-blank", desc: "When teams registered.", html: signups },
        { id: "dropped", title: "Where teams dropped out", icon: "prohibit", desc: "Teams that signed up but didn't play, by what happened to them.", html: outcomes },
        { id: "more", title: "Players & games", icon: "trophy", desc: "Who took part and how the games went.",
            html: `<section class="card">${facts([
                { label: "Unique players", value: fmtNum(s.players.unique), hint: "by player ID" },
                { label: "New players", value: fmtNum(s.players.unique - s.players.returning), hint: "first tournament here" },
                { label: "Returning players", value: fmtNum(s.players.returning), hint: pct(returningRate) },
                { label: "Linked to Discord", value: fmtNum(s.players.discord) },
                { label: "Players per team", value: s.players.perTeam ? s.players.perTeam.toFixed(1) : "—" },
                { label: "Games played", value: fmtNum(s.games.played) },
                { label: "Kills", value: fmtNum(s.games.kills), hint: s.games.played ? `${(s.games.kills / s.games.played).toFixed(1)} per game` : "" },
                { label: "VIP slots sold", value: fmtNum(s.vip) },
                { label: "Roster changes", value: fmtNum(s.rosterChanges), hint: "approved" },
                { label: "Moved up from the waitlist", value: fmtNum(s.waitlist.movedUp) },
                played != null && placed ? { label: "Got a place but didn't play", value: fmtNum(Math.max(0, placed - played)) } : null,
            ])}</section>` },
    ])}`;
    return tournamentLayout({ ctx, t, active: "stats", title: "Statistics", body });
}

// Every tournament in the server side by side, and whether interest is rising or fading.
export function guildStatsPage({ user, guild, flash, stats }) {
    const { rows, trend } = stats;
    const recent = rows.slice(-12);
    const label = r => (r.t.name.length > 14 ? `${r.t.name.slice(0, 13)}…` : r.t.name);
    const latest = trend?.latest ?? rows.at(-1) ?? null;
    const vs = trend ? `vs the ${trend.compared === 1 ? "one" : trend.compared} before` : "";
    const returningRate = latest ? rate(latest.returning, latest.players) : null;
    const shows = rows.map(r => r.showRate).filter(x => x != null);
    const avgShow = shows.length ? shows.reduce((a, b) => a + b, 0) / shows.length : null;
    const tiles = kpis([
        kpi({ label: "Tournaments", value: fmtNum(rows.length), icon: "trophy", sub: "not counting test mode" }),
        kpi({ label: "Latest sign-ups", value: latest ? fmtNum(latest.signups) : "—", icon: "users-three", tone: "teal",
            delta: trend ? deltaTag(trend.signups, { vs }) : "", sub: trend ? "" : latest ? h(latest.t.name) : "", spark: recent.map(r => r.signups) }),
        kpi({ label: "Latest players", value: latest ? fmtNum(latest.players) : "—", icon: "crown", tone: "blue",
            delta: trend ? deltaTag(trend.players, { vs }) : "", spark: recent.map(r => r.players) }),
        kpi({ label: "Returning players", value: pct(returningRate), icon: "clock-counter-clockwise", tone: "amber",
            sub: avgShow != null ? `${pct(avgShow)} show-up rate on average` : "in the latest tournament" }),
    ]);
    const before = trend ? (trend.compared === 1 ? "the tournament before it" : `the ${trend.compared} tournaments before it`) : "";
    const verdictText = !trend ? null : {
        up: ["Interest is growing", `${h(trend.latest.t.name)} drew ${pct(Math.abs(trend.signups))} more sign-ups than ${before}.`],
        down: ["Interest is dropping", `${h(trend.latest.t.name)} drew ${pct(Math.abs(trend.signups))} fewer sign-ups than ${before}. ${returningRate != null && returningRate < 0.4
            ? "Few players came back, so it may help to ask past teams what would bring them back."
            : "Most players still come back, so the drop is in new teams: promoting the next one more widely may help."}`],
        steady: ["Interest is steady", `${h(trend.latest.t.name)} drew about as many sign-ups as ${before} (${trend.signups > 0 ? "+" : ""}${Math.round((trend.signups ?? 0) * 100)}%).`],
    }[trend.direction];
    const verdict = !trend ? `<section class="card verdict"><p class="muted">Run two tournaments to compare them here.</p></section>`
        : `<section class="card verdict verdict-${trend.direction}"><span class="verdict-icon">${icon(trend.direction === "down" ? "prohibit" : trend.direction === "up" ? "chart-bar" : "check-circle")}</span>
  <div><h2>${verdictText[0]}</h2><p class="muted">${verdictText[1]}</p></div></section>`;
    const charts = rows.length ? `<div class="chart-pair">
  <section class="card chart-card"><div class="chart-head"><div><h2>Teams signed up</h2><p class="muted small">Per tournament, oldest first.</p></div></div>
    ${columnChart(recent.map(r => ({ label: label(r), value: r.signups, tip: `${r.t.name}: ${r.signups} sign-ups of ${r.t.max_teams} places` })))}</section>
  <section class="card chart-card"><div class="chart-head"><div><h2>Players</h2><p class="muted small">New players against ones who played here before.</p></div></div>
    ${columnChart(recent.map(r => ({ label: label(r), parts: [r.newPlayers, r.returning], tip: `${r.t.name}: ${r.newPlayers} new, ${r.returning} returning` })), { series: ["New", "Returning"] })}</section>
</div>` : "";
    const tableRows = [...rows].reverse().map(r => `<tr>
  <td><a href="${base(guild, r.t)}/stats">${h(r.t.name)}</a></td>
  <td class="muted nowrap">${fmtDate(r.t.created_at).split(",")[0]}</td>
  <td>${badge(STATUS_LABELS[r.t.status], r.t.status)}</td>
  <td class="num">${fmtNum(r.signups)}</td><td class="num">${pct(r.fill)}</td><td class="num">${fmtNum(r.placed)}</td>
  <td class="num">${r.played == null ? "—" : fmtNum(r.played)}</td><td class="num">${pct(r.showRate)}</td>
  <td class="num">${fmtNum(r.players)}</td><td class="num">${pct(rate(r.returning, r.players))}</td>
</tr>`).join("");
    const table = `<section class="card">${rows.length ? `<div class="scroll"><table class="compact"><thead><tr><th>Tournament</th><th>Created</th><th>Status</th>
  <th class="num">Signed up</th><th class="num">Filled</th><th class="num">Got a place</th><th class="num">Played</th><th class="num">Showed up</th><th class="num">Players</th><th class="num">Returning</th></tr></thead>
  <tbody>${tableRows}</tbody></table></div>` : `<p class="muted">No tournaments yet.</p>`}</section>`;
    const body = `<div class="page-head"><div><h1>Statistics</h1><p class="muted">How this server's tournaments compare, so you can see whether interest is growing or fading.</p></div></div>
${tiles}
${verdict}
${sections([
        { id: "trend", title: "Over time", icon: "chart-bar", desc: "The last 12 tournaments. Hover a column for its numbers.", html: charts },
        { id: "all", title: "Every tournament", icon: "list-checks", desc: "Newest first. Open one for its own statistics.", html: table },
    ], { links: false })}`;
    return layout({ title: "Statistics", user, guild, flash, crumbs: [[guild.name, base(guild)], ["Statistics"]], nav: guildNav(guild, "stats"), body });
}

// ---------- VIP ticket transcript ----------

const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const fileSize = bytes => (bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

// Discord message text for the page: escaped, then **bold**, *italic*, and mentions as
// names (roles: the role's name). names: Map of user id -> "@name".
function discordText(text, names, roles) {
    return h(text)
        .replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")
        .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<i>$2</i>")
        .replace(/&lt;@!?(\d{5,25})&gt;/g, (m, id) => `<span class="mention">${h(names.get(id) ?? "@unknown member")}</span>`)
        .replace(/&lt;@&amp;(\d{5,25})&gt;/g, (m, id) => `<span class="mention">@${h(roles.get(id) ?? "role")}</span>`)
        .replace(/&lt;#(\d{5,25})&gt;/g, () => `<span class="mention">#channel</span>`);
}

// A ticket channel as it was before it was deleted: every message and its files.
export function vipTicketPage({ ctx, t, transcript, names, roles = new Map(), stageName }) {
    const url = `${base(ctx.guild, t)}/vip`;
    const { ticket, messages } = transcript;
    const STATUS = { open: "Open", paid: "Paid", closed: "Closed" };
    const file = f => {
        const href = `${url}/files/${h(f.id)}`;
        if (!f.kept) return `<div class="file missing">${icon("prohibit")}<span>${h(f.name)} <span class="muted small">${fileSize(f.size)}, too large to keep</span></span></div>`;
        if (IMAGE_TYPES.includes(f.mime)) return `<a class="file-image" href="${href}" target="_blank" rel="noopener"><img src="${href}" alt="${h(f.name)}" loading="lazy"></a>`;
        return `<a class="file" href="${href}">${icon("squares-four")}<span>${h(f.name)} <span class="muted small">${fileSize(f.size)}</span></span></a>`;
    };
    const list = messages.map(m => `<div class="msg${m.is_bot ? " msg-bot" : ""}">
  <div class="msg-head"><b>${h(m.author_name)}</b>${m.is_bot ? ` ${badge("Bot", "wait")}` : ""}<span class="muted small">${h(formatTime(m.sent_at))}</span></div>
  ${m.content ? `<div class="msg-text">${discordText(m.content, names, roles)}</div>` : ""}
  ${m.files.length ? `<div class="msg-files">${m.files.map(file).join("")}</div>` : ""}
</div>`).join("");
    const receipts = messages.reduce((n, m) => n + m.files.length, 0);
    const body = `<div class="page-head"><div><h1>VIP ticket #${ticket.id} ${badge(STATUS[ticket.status], ticket.status === "paid" ? "accepted" : ticket.status === "open" ? "pending" : "denied")}</h1>
  <p class="muted">${h(ticket.team_name ?? "Team removed")}${ticket.team_tag ? ` [${h(ticket.team_tag)}]` : ""} · ${h(stageName)} · bought by ${h(names.get(ticket.user_id) ?? ticket.user_id)}</p></div>
  <a class="button" href="${url}#tickets">${icon("arrow-left")} All tickets</a></div>
${kpis([
        kpi({ label: "Opened", value: `<span class="kpi-date">${h(formatTime(ticket.created_at))}</span>`, icon: "clock-counter-clockwise" }),
        kpi({ label: "Closed", value: ticket.closed_at ? `<span class="kpi-date">${h(formatTime(ticket.closed_at))}</span>` : "—", icon: "check-circle", tone: "teal" }),
        kpi({ label: "Messages", value: fmtNum(messages.length), icon: "chat-circle-text", tone: "blue", sub: `${receipts} file${receipts === 1 ? "" : "s"}` }),
    ])}
<section class="card transcript">${list || `<p class="muted">The ticket channel had no messages.</p>`}</section>`;
    return tournamentLayout({ ctx, t, active: "vip", title: `VIP ticket #${ticket.id}`, width: "narrow", body,
        crumb: [["VIP slots", url], [`Ticket #${ticket.id}`]] });
}
