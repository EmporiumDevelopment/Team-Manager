import { STATUS_LABELS, SETTINGS } from "../services/tournament/tournaments.js";
import { TEAM_STATUS_LABELS } from "../services/tournament/teams.js";
import { VISIBILITY_LABELS } from "../services/tournament/results.js";
import { PLACEMENT_POINTS, KILL_POINTS } from "../services/tournament/scoring.js";
import { ignHasTag } from "../services/tournament/rules.js";

// Server-rendered pages for the web panel. Every value from the database or Discord
// goes through h() before it reaches the HTML.

export const h = value => String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[c]);

const base = (g, t) => `/g/${g.id}` + (t ? `/t/${t.id}` : "");
const fmtDate = d => (d ? new Date(d).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" }) : "");
const badge = (text, kind) => `<span class="badge badge-${h(kind)}">${h(text)}</span>`;

function layout({ title, user, guild, crumbs = [], flash = {}, body }) {
    const avatar = user?.avatar ? `https://cdn.discordapp.com/avatars/${h(user.id)}/${h(user.avatar)}.png?size=64` : null;
    const trail = [`<a href="/">Panel</a>`, ...crumbs.map(([label, href]) => (href ? `<a href="${h(href)}">${h(label)}</a>` : `<span>${h(label)}</span>`))].join(" › ");
    return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${h(title)} · Team Manager</title>
<link rel="stylesheet" href="/static/panel.css">
<script src="/static/panel.js" defer></script>
</head><body>
<header class="top">
  <div class="brand">🏆 Team Manager${guild ? ` <span class="muted">· ${h(guild.name)}</span>` : ""}</div>
  ${user ? `<div class="me">${avatar ? `<img src="${avatar}" alt="">` : ""}<span>${h(user.name)}</span>
    <form method="post" action="/logout"><button class="link">Log out</button></form></div>` : ""}
</header>
<main>
  ${user ? `<nav class="crumbs">${trail}</nav>` : ""}
  ${flash.ok ? `<div class="flash ok">${h(flash.ok)}</div>` : ""}
  ${flash.err ? `<div class="flash err">${h(flash.err)}</div>` : ""}
  ${body}
</main></body></html>`;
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
    const list = guilds.map(g => `<a class="guild" href="/g/${h(g.id)}">${g.icon ? `<img src="${h(g.icon)}" alt="">` : "<span class=\"noicon\">🏠</span>"}<span>${h(g.name)}</span></a>`).join("");
    return layout({ title: "Servers", user, flash, body: `<h1>Your servers</h1><div class="guilds">${list}</div>` });
}

// ---------- server home ----------

export function guildHomePage({ user, guild, flash, tournaments, logChannelId, channels }) {
    const logOptions = channels.map(c => `<option value="${h(c.id)}"${c.id === logChannelId ? " selected" : ""}>#${h(c.name)}</option>`).join("");
    const logsCard = `<section class="card side">
  <h2>Tournament logs</h2>
  <p class="muted small">Registrations, reviews, draws, results, bans and captain roles are logged here instead of the general bot logs.</p>
  <form method="post" action="/g/${h(guild.id)}/settings/logs" class="stack">
    <select name="channel_id"><option value="">Use the general bot logs</option>${logOptions}</select>
    <button>Save</button>
  </form>
</section>`;
    const rows = tournaments.map(t => `<tr>
  <td><a href="${base(guild, t)}">${h(t.name)}</a></td>
  <td>${badge(STATUS_LABELS[t.status], t.status)}</td>
  <td>${h(t.accepted_count)}/${h(t.max_teams)}</td>
  <td class="muted">${fmtDate(t.created_at)}</td>
</tr>`).join("");
    return layout({
        title: guild.name, user, guild, flash,
        crumbs: [[guild.name]],
        body: `<div class="split">
<section class="card grow">
  <div class="row-between"><h2>Tournaments</h2><a class="button" href="/g/${h(guild.id)}/bans">Ban list</a></div>
  ${tournaments.length ? `<table><thead><tr><th>Name</th><th>Status</th><th>Teams</th><th>Created</th></tr></thead><tbody>${rows}</tbody></table>` : `<p class="muted">No tournaments yet.</p>`}
</section>
<section class="card side">
  <h2>New tournament</h2>
  <form method="post" action="/g/${h(guild.id)}/tournaments" class="stack">
    <label>Name<input name="name" required maxlength="100"></label>
    <label>Max teams<input name="max_teams" type="number" min="2" max="512" value="64"></label>
    <label>Min teams to draw groups<input name="min_teams" type="number" min="2" max="512" value="16"></label>
    <label>VIP tickets<input name="vip_tickets" type="number" min="0" max="512" value="0"></label>
    <button class="primary">Create</button>
  </form>
  <p class="muted small">More settings are on the tournament page. You can also use <code>/tournament create</code>.</p>
</section></div>
<div class="split">${logsCard}</div>`,
    });
}

// ---------- tournament overview ----------

function channelSelect(name, channels, selected) {
    return `<select name="${h(name)}" required><option value="">Pick a channel…</option>${channels.map(c =>
        `<option value="${h(c.id)}"${c.id === selected ? " selected" : ""}>#${h(c.name)}</option>`).join("")}</select>`;
}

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
    if (["in_progress", "completed"].includes(t.status)) buttons.push(`<a class="button primary" href="${base(guild, t)}/draw">Stages &amp; results</a>`);
    if (!["completed", "cancelled"].includes(t.status)) buttons.push(action("cancel", "Cancel tournament", "danger", "Cancel this tournament for good?"));
    return `<div class="actions">${buttons.join("")}</div>`;
}

function settingsForm(guild, t) {
    const locked = ["in_progress", "completed", "cancelled"].includes(t.status);
    const playerLocked = !["draft", "registration"].includes(t.status);
    const fields = Object.entries(SETTINGS).map(([key, spec]) => {
        const disabled = key !== "name" && (locked || (spec.playerRule && playerLocked));
        const attrs = spec.type === "int" ? `type="number" min="${spec.min}" max="${spec.max}"` : `maxlength="${spec.max}"`;
        return `<label>${h(spec.label)}<input name="${key}" ${attrs} value="${h(t[key])}"${disabled ? " disabled" : ""}></label>`;
    }).join("");
    return `<form method="post" action="${base(guild, t)}/settings" class="grid-form">${fields}<div><button>Save settings</button></div></form>
<p class="muted small">Games per stage is a placeholder (1 day = ${h(t.games_per_stage)} games). Player rules lock when registration closes; everything except the name locks when groups are drawn.</p>`;
}

function playerTable(team, names) {
    const rows = team.players.map((p, i) => `<tr>
  <td>${i + 1}${i >= team.min_players ? ` <span class="muted small">sub</span>` : ""}</td>
  <td>${ignHasTag(p.ign, team.tag) ? "🏷️ " : ""}${h(p.ign)}</td>
  <td><code>${h(p.game_id)}</code></td>
  <td>${p.discord_id ? h(names.get(p.discord_id) ?? p.discord_id) : `<span class="muted">—</span>`}</td>
</tr>`).join("");
    return `<table class="compact"><thead><tr><th>#</th><th>In-game name</th><th>Player ID</th><th>Discord</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function blockControls(url, team, names, blocked) {
    const who = h(names.get(team.registered_by) ?? team.registered_by);
    if (blocked.has(team.registered_by)) {
        return `<form method="post" action="${url}/unblock" class="inline-form">
  ${badge("🚫 Applicant blocked", "bad")}<button>Unblock ${who}</button></form>`;
    }
    return `<form method="post" action="${url}/block" class="inline-form" data-confirm="Stop ${who} from sending applications and roster edits in every tournament here?">
  <input name="reason" placeholder="Reason for blocking (optional)" maxlength="500">
  <button class="danger">🚫 Block ${who} from applying</button>
</form>`;
}

function teamCard(guild, t, team, names, blocked) {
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
  <button>${team.vip ? "Remove VIP ticket" : "⭐ Give VIP ticket"}</button>
</form>`;
    }
    if (!active) {
        controls += `<form method="post" action="${url}/delete" class="inline-form" data-confirm="Delete the application from ${h(team.name)} for good?">
  <button class="danger">Delete application</button></form>`;
    }
    controls += blockControls(url, team, names, blocked);
    const kind = { pending: "pending", accepted: "ok", waitlisted: "wait", denied: "bad", withdrawn: "bad" }[team.status];
    return `<article class="team">
  <div class="team-head">
    ${team.logo_url ? `<img class="logo" src="${h(team.logo_url)}" alt="" referrerpolicy="no-referrer">` : ""}
    <div><strong>${h(team.name)}</strong> <span class="muted">[${h(team.tag)}]</span> ${team.vip ? badge("⭐ VIP", "vip") : ""} ${badge(TEAM_STATUS_LABELS[team.status], kind)}
    <div class="muted small">Captain ${h(names.get(team.captain_discord_id) ?? team.captain_discord_id)}${team.registered_by !== team.captain_discord_id ? ` · applied by ${h(names.get(team.registered_by) ?? team.registered_by)}` : ""} · registered ${fmtDate(team.registered_at)}${team.status_reason ? ` · ${h(team.status_reason)}` : ""}</div></div>
  </div>
  ${playerTable({ ...team, min_players: t.min_players }, names)}
  ${controls}
</article>`;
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

export function tournamentPage({ user, guild, flash, t, counts, teams, requests, channels, roles, names, blocked }) {
    const card = team => teamCard(guild, t, team, names, blocked);
    const section = (status, title) => {
        const list = teams.filter(team => team.status === status);
        if (!list.length) return "";
        return `<h3>${h(title)} (${list.length})</h3>${list.map(card).join("")}`;
    };
    const inactive = teams.filter(team => ["denied", "withdrawn"].includes(team.status));
    return layout({
        title: t.name, user, guild, flash,
        crumbs: [[guild.name, base(guild)], [t.name]],
        body: `<div class="row-between"><h1>${h(t.name)} ${badge(STATUS_LABELS[t.status], t.status)}</h1>${statusActions(guild, t)}</div>
<div class="stats">
  <div><b>${counts.accepted}</b>/${h(t.max_teams)}<span>accepted</span></div>
  <div><b>${counts.pending}</b><span>awaiting verification</span></div>
  <div><b>${counts.waitlisted}</b><span>waitlisted</span></div>
  <div><b>${counts.vipUsed}</b>/${h(t.vip_tickets)}<span>VIP tickets used</span></div>
  <div><b>${requests.length}</b><span>roster changes</span></div>
</div>
<div class="split">
<section class="card grow">
  ${requests.length ? `<h2>Roster change requests</h2>${requests.map(r => requestCard(guild, t, r, names)).join("")}` : ""}
  <h2>Teams</h2>
  ${teams.length ? "" : `<p class="muted">No teams yet. Post the sign-up message and open registration.</p>`}
  ${section("pending", "Awaiting verification")}
  ${section("accepted", "Accepted")}
  ${section("waitlisted", "Waitlist (VIP first, then queue order)")}
  ${inactive.length ? `<details><summary>Denied / withdrawn (${inactive.length})</summary>${inactive.map(card).join("")}</details>` : ""}
</section>
<aside class="side">
  <section class="card">
    <h2>Sign-up message</h2>
    <p class="muted small">${t.signup_message_id ? `Posted in #${h(channels.find(c => c.id === t.signup_channel_id)?.name ?? "deleted channel")}. Posting again replaces it.` : "Not posted yet."}</p>
    <form method="post" action="${base(guild, t)}/signup" class="stack">${channelSelect("channel_id", channels, t.signup_channel_id)}<button>Post sign-up message</button></form>
  </section>
  <section class="card">
    <h2>Results channel</h2>
    <p class="muted small">Public standings are posted here.</p>
    <form method="post" action="${base(guild, t)}/results-channel" class="stack">${channelSelect("channel_id", channels, t.results_channel_id)}<button>Save</button></form>
  </section>
  ${captainRoleCard(guild, t, roles)}
  <section class="card"><h2>Settings</h2>${settingsForm(guild, t)}</section>
</aside></div>`,
    });
}

// ---------- draw / stages ----------

function planTable(plan) {
    return `<table><thead><tr><th>Stage</th><th>Groups</th><th>Qualify per group</th><th>Wildcards</th><th>Games</th></tr></thead><tbody>${plan.map(s => `<tr>
  <td>${h(s.name)}</td><td>${h(s.groupCount ?? s.group_count)}</td><td>${h((s.advancePerGroup ?? s.advance_per_group) || "—")}</td><td>${h(s.wildcards || "—")}</td><td>${h(s.games)}</td>
</tr>`).join("")}</tbody></table>`;
}

export function drawPage({ user, guild, flash, t, preview, stages, teamNames }) {
    const drawn = stages.length > 0;
    const button = preview.blocker
        ? `<p class="flash err">${h(preview.blocker)}</p>`
        : `<form method="post" action="${base(guild, t)}/draw" data-confirm="${drawn ? "Redraw every group? The current draw is thrown away." : "Draw groups now? Settings lock and the tournament starts."}">
  <button class="primary">${drawn ? "Redraw groups" : "Draw groups"}</button></form>`;
    const stageList = stages.map(s => `<section class="card">
  <div class="row-between"><h2>${h(s.name)} ${badge(s.status, s.status)} ${badge(VISIBILITY_LABELS[s.results_visibility], s.results_visibility)}</h2>
  ${s.groups.length ? `<a class="button" href="${base(guild, t)}/stages/${s.id}">Results</a>` : ""}</div>
  ${s.groups.length ? `<div class="groups">${s.groups.map(g => `<div class="group"><h4>Group ${g.group_number} <span class="muted">(${g.teamIds.length})</span></h4><ol>${g.teamIds.map(id => `<li>${h(teamNames.get(id) ?? id)}</li>`).join("")}</ol></div>`).join("")}</div>` : `<p class="muted">Filled when the previous stage finishes.</p>`}
</section>`).join("");
    return layout({
        title: `${t.name} · Stages`, user, guild, flash,
        crumbs: [[guild.name, base(guild)], [t.name, base(guild, t)], ["Stages"]],
        body: `<h1>Stages · ${h(t.name)}</h1>
<section class="card">
  <h2>${drawn ? "Draw" : "Plan"} for ${preview.teamCount} accepted teams</h2>
  ${preview.plan.length ? planTable(drawn ? stages : preview.plan) : `<p class="muted">Not enough teams to plan stages.</p>`}
  <p class="muted small">Up to ${h(t.teams_per_group)} teams per group. The top teams of each group go through; leftover slots go to the best of the rest (wildcards). ${drawn ? "You can redraw until the first result is entered." : ""}</p>
  ${t.status === "completed" ? "" : button}
</section>
${stageList}`,
    });
}

function standingsTable(standings, games) {
    const head = `<tr><th>#</th><th>Team</th>${Array.from({ length: games }, (_, i) => `<th>G${i + 1}</th>`).join("")}<th>WWCD</th><th>Place pts</th><th>Kills</th><th>Total</th></tr>`;
    const rows = standings.map(row => `<tr>
  <td>${row.rank}</td><td>${h(row.team?.name)}</td>
  ${Array.from({ length: games }, (_, i) => { const g = row.byGame[i + 1]; return `<td class="muted">${g ? `#${g.placement} · ${g.kills}k` : "—"}</td>`; }).join("")}
  <td>${row.wins}</td><td>${row.placementPoints}</td><td>${row.kills}</td><td><b>${row.total}</b></td>
</tr>`).join("");
    return `<table class="compact">${head}${rows}</table>`;
}

export function stagePage({ user, guild, flash, t, stage }) {
    const visibility = `<form method="post" action="${base(guild, t)}/stages/${stage.id}/visibility" class="inline-form">
  <select name="visibility">${Object.entries(VISIBILITY_LABELS).map(([v, label]) => `<option value="${v}"${v === stage.results_visibility ? " selected" : ""}>${h(label)}</option>`).join("")}</select>
  <button>Set visibility</button></form>`;
    const advance = stage.status === "active"
        ? `<form method="post" action="${base(guild, t)}/stages/${stage.id}/advance" data-confirm="Finish ${h(stage.name)}? Qualifiers are drawn into the next stage and results here lock.">
  <button class="primary">Finish stage &amp; advance</button></form>`
        : "";
    const groups = stage.groups.map(g => `<section class="card">
  <div class="row-between"><h2>${stage.group_count > 1 ? `Group ${g.group_number}` : h(stage.name)} <span class="muted small">${g.resultCount}/${g.teamIds.length * stage.games} results</span></h2>
  ${stage.status === "active" ? `<a class="button" href="${base(guild, t)}/groups/${g.id}">Enter results</a>` : ""}</div>
  ${standingsTable(g.standings, stage.games)}
</section>`).join("");
    return layout({
        title: `${t.name} · ${stage.name}`, user, guild, flash,
        crumbs: [[guild.name, base(guild)], [t.name, base(guild, t)], ["Stages", `${base(guild, t)}/draw`], [stage.name]],
        body: `<div class="row-between"><h1>${h(stage.name)} ${badge(stage.status, stage.status)}</h1><div class="actions">${visibility}${advance}</div></div>
<p class="muted small">Visibility: <b>${h(VISIBILITY_LABELS[stage.results_visibility])}</b>. Public standings are posted to the results channel${t.results_channel_id ? "" : " (none set yet — pick one on the tournament page)"} and update when you save results. Top ${h(stage.advance_per_group || "—")} per group${stage.wildcards ? ` + ${h(stage.wildcards)} wildcards` : ""} advance.</p>
${groups}`,
    });
}

export function groupPage({ user, guild, flash, t, detail }) {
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
    const points = h(JSON.stringify({ placement: PLACEMENT_POINTS, kill: KILL_POINTS }));
    return layout({
        title: `${t.name} · Group ${group.group_number}`, user, guild, flash,
        crumbs: [[guild.name, base(guild)], [t.name, base(guild, t)], [stage.name, `${base(guild, t)}/stages/${stage.id}`], [`Group ${group.group_number}`]],
        body: `<h1>${h(stage.name)} · Group ${group.group_number}</h1>
<section class="card">
  <p class="muted small">Enter each team's placement (1-${teams.length}) and kills per game. Leave a placement blank if the game hasn't been played. Totals update as you type; standings update when you save.</p>
  <form method="post" action="${base(guild, t)}/groups/${group.id}/results">
    <div class="scroll"><table class="results" data-points="${points}">
      <thead><tr><th rowspan="2">Team</th>${gameHeads}<th rowspan="2">Total</th></tr><tr>${subHeads}</tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
    <button class="primary">Save results</button>
  </form>
</section>
<section class="card"><h2>Standings (saved)</h2>${standingsTable(standings, stage.games)}</section>`,
    });
}

// ---------- bans ----------

function blocksSection(guild, blocks, names) {
    const rows = blocks.map(b => `<tr>
  <td>${h(names.get(b.discord_id) ?? b.discord_id)}</td>
  <td>${h(b.reason ?? "")}</td>
  <td class="muted">${h(names.get(b.created_by) ?? b.created_by ?? "")} · ${fmtDate(b.created_at)}</td>
  <td><form method="post" action="/g/${h(guild.id)}/blocks/${h(b.discord_id)}/delete"><button class="small">Unblock</button></form></td>
</tr>`).join("");
    return `<section class="card grow"><h2>Blocked from applying</h2>
${blocks.length ? `<table><thead><tr><th>User</th><th>Reason</th><th>Added</th><th></th></tr></thead><tbody>${rows}</tbody></table>` : `<p class="muted">Nobody is blocked.</p>`}
<p class="muted small">Blocked users can't send applications or roster edits in any tournament here, but can still play on someone else's team. Block someone from a team card on the tournament page, or by ID here.</p>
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
        body: `<div class="split">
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
