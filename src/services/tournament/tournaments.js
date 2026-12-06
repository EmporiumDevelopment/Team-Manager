import { q, placeholders, withTransaction, TournamentError } from "./db.js";
import { emit } from "./events.js";
import { MESSAGE_KINDS, MESSAGE_LIMIT, presetInfo, presetRules } from "./presets.js";
import { parsePlacementPoints } from "./scoring.js";
import { buildSchedule, syncSchedule } from "./schedule.js";

// Tournament records and their lifecycle:
//   draft -> registration (sign-ups + roster edits open) -> closed -> in_progress -> completed
//   cancelled from anywhere. closed -> registration reopens sign-ups until groups are drawn.

export const STATUS_LABELS = {
    draft: "Draft",
    registration: "Registration open",
    closed: "Registration closed",
    in_progress: "In progress",
    completed: "Completed",
    cancelled: "Cancelled",
};

// Settings an admin can change, with their limits. Player rules lock once
// registration closes; the rest lock once groups are drawn.
export const SETTINGS = {
    name: { type: "text", max: 100, label: "Name" },
    max_teams: { type: "int", min: 2, max: 512, label: "Max teams" },
    min_teams: { type: "int", min: 2, max: 512, label: "Min teams to draw groups" },
    teams_per_group: { type: "int", min: 2, max: 25, label: "Max teams per group" },
    games_per_stage: { type: "int", min: 1, max: 20, label: "Games per stage" },
    finals_games: { type: "int", min: 0, max: 20, label: "Games in the finals (0 = same)" },
    vip_tickets: { type: "int", min: 0, max: 512, label: "VIP tickets" },
    min_players: { type: "int", min: 1, max: 10, label: "Min players", playerRule: true },
    max_players: { type: "int", min: 1, max: 10, label: "Max players", playerRule: true },
    min_tagged_players: { type: "int", min: 0, max: 10, label: "Players needing the tag", playerRule: true },
    // Scoring can change until the tournament is over (standings recalculate).
    placement_points: { type: "points", label: "Placement points (1st, 2nd, ...)", scoring: true },
    kill_points: { type: "int", min: 0, max: 10, label: "Points per kill", scoring: true },
};

const DEFAULTS = { max_teams: 64, min_teams: 16, teams_per_group: 16, games_per_stage: 4, finals_games: 0, vip_tickets: 0, min_players: 4, max_players: 6, min_tagged_players: 3 };

// The panel sends placement points as one box per place (place_1, place_2, ...); an
// empty box is 0 points. Turns them into the stored "10,6,5,..." list.
export function placementFromBoxes(input) {
    const places = Object.keys(input ?? {}).map(k => k.match(/^place_(\d+)$/)?.[1]).filter(Boolean).map(Number);
    if (!places.length) return undefined;
    const values = Array.from({ length: Math.min(25, Math.max(...places)) }, (_, i) => {
        const raw = String(input[`place_${i + 1}`] ?? "").trim();
        if (raw === "") return 0;
        const n = Number(raw);
        if (!Number.isInteger(n) || n < 0 || n > 100) throw new TournamentError(`Points for place ${i + 1} must be a whole number from 0 to 100.`);
        return n;
    });
    while (values.length > 1 && values.at(-1) === 0) values.pop();
    return values.join(",");
}

export function parseSettings(input, { partial = false } = {}) {
    const boxes = placementFromBoxes(input);
    if (boxes !== undefined) input = { ...input, placement_points: boxes };
    const out = {};
    for (const [key, spec] of Object.entries(SETTINGS)) {
        const raw = input[key];
        if (raw === undefined || raw === null || raw === "") {
            if (!partial && key === "name") throw new TournamentError("Name is required.");
            continue;
        }
        if (spec.type === "points") {
            try {
                out[key] = Object.values(parsePlacementPoints(raw)).join(",");
            } catch (error) {
                throw new TournamentError(error.message);
            }
        } else if (spec.type === "text") {
            const text = String(raw).trim();
            if (!text || text.length > spec.max) throw new TournamentError(`${spec.label} must be 1-${spec.max} characters.`);
            out[key] = text;
        } else {
            const n = Number(raw);
            if (!Number.isInteger(n) || n < spec.min || n > spec.max) throw new TournamentError(`${spec.label} must be a whole number from ${spec.min} to ${spec.max}.`);
            out[key] = n;
        }
    }
    return out;
}

function checkConsistency(t) {
    if (t.min_teams > t.max_teams) throw new TournamentError("Min teams can't be more than max teams.");
    if (t.min_players > t.max_players) throw new TournamentError("Min players can't be more than max players.");
    if (t.min_tagged_players > t.min_players) throw new TournamentError("Players needing the tag can't be more than min players.");
}

export async function createTournament(guildId, input, createdBy) {
    const settings = { ...DEFAULTS, ...parseSettings(input) };
    checkConsistency(settings);
    settings.test_mode = input.test_mode === true || input.test_mode === "1" ? 1 : 0;
    settings.rules_text = presetRules(settings);
    settings.info_text = presetInfo(settings);
    const keys = Object.keys(settings);
    const id = await withTransaction(async conn => {
        const result = await q(conn, `
            INSERT INTO tournaments (guild_id, created_by, ${keys.join(", ")})
            VALUES (?, ?, ${keys.map(() => "?").join(", ")})
        `, [guildId, createdBy, ...keys.map(k => settings[k])]);
        // MariaDB / MySQL can hand out the ID of a deleted tournament again; anything
        // still filed under that ID belongs to the old one, so clear it out.
        await purgeTournamentRows(conn, result.insertId);
        // Every tournament starts with a schedule planned from its settings.
        await buildSchedule(conn, { ...settings, id: result.insertId });
        return result.insertId;
    });
    return getTournament(id, guildId);
}

// Deletes everything filed under a tournament ID (not the tournament row itself).
async function purgeTournamentRows(conn, tournamentId) {
    const groups = (await q(conn, "SELECT id FROM tournament_groups WHERE tournament_id = ?", [tournamentId])).map(g => g.id);
    const stages = (await q(conn, "SELECT id FROM tournament_stages WHERE tournament_id = ?", [tournamentId])).map(s => s.id);
    if (groups.length) {
        await q(conn, `DELETE FROM tournament_results WHERE group_id IN (${placeholders(groups)})`, groups);
        await q(conn, `DELETE FROM tournament_group_teams WHERE group_id IN (${placeholders(groups)})`, groups);
    }
    if (stages.length) await q(conn, `DELETE FROM tournament_checkins WHERE stage_id IN (${placeholders(stages)})`, stages);
    for (const table of ["tournament_groups", "tournament_stages", "tournament_players", "tournament_roster_requests", "tournament_captain_grants", "tournament_teams",
        "tournament_schedule_slots", "tournament_schedule_days", "tournament_schedule_sections", "tournament_captain_transfers",
        "tournament_vip_tickets", "tournament_vip_ticket_messages", "tournament_vip_ticket_files", "tournament_vip_stages", "tournament_penalties", "tournament_result_submissions"]) {
        await q(conn, `DELETE FROM ${table} WHERE tournament_id = ?`, [tournamentId]);
    }
}

// Removes a tournament and everything in it for good. The Discord side (group spaces,
// captain roles, posted messages) must be cleaned up before this runs.
export async function deleteTournament(t) {
    await withTransaction(async conn => {
        await purgeTournamentRows(conn, t.id);
        await q(conn, "DELETE FROM tournaments WHERE id = ? AND guild_id = ?", [t.id, t.guild_id]);
    });
}

// guildId is required so one server can never read or change another's tournament.
export async function getTournament(id, guildId) {
    const rows = await q(null, "SELECT * FROM tournaments WHERE id = ? AND guild_id = ?", [Number(id) || 0, guildId]);
    return rows[0] ?? null;
}

export async function requireTournament(id, guildId) {
    const t = await getTournament(id, guildId);
    if (!t) throw new TournamentError("Tournament not found.");
    return t;
}

export async function listTournaments(guildId, { activeOnly = false } = {}) {
    return q(null, `
        SELECT t.*,
            (SELECT COUNT(*) FROM tournament_teams tt WHERE tt.tournament_id = t.id AND tt.status = 'accepted') AS accepted_count
        FROM tournaments t
        WHERE t.guild_id = ? ${activeOnly ? "AND t.status NOT IN ('completed', 'cancelled')" : ""}
        ORDER BY t.id DESC
    `, [guildId]);
}

export async function updateSettings(t, input) {
    const changes = parseSettings(input, { partial: true });
    const locked = ["in_progress", "completed", "cancelled"].includes(t.status);
    for (const key of Object.keys(changes)) {
        if (key === "name") continue;
        if (SETTINGS[key].scoring) {
            if (["completed", "cancelled"].includes(t.status)) throw new TournamentError("Scoring is locked once the tournament is over.");
            continue;
        }
        if (locked) throw new TournamentError("Settings are locked once groups are drawn.");
        if (SETTINGS[key].playerRule && t.status !== "draft" && t.status !== "registration") {
            throw new TournamentError("Player rules are locked once registration closes.");
        }
    }
    checkConsistency({ ...t, ...changes });
    const keys = Object.keys(changes);
    if (!keys.length) return t;
    await q(null, `UPDATE tournaments SET ${keys.map(k => `${k} = ?`).join(", ")} WHERE id = ?`, [...keys.map(k => changes[k]), t.id]);
    const updated = { ...t, ...changes };
    await syncSchedule(t, updated);
    return updated;
}

const TRANSITIONS = {
    open: { from: ["draft", "closed"], to: "registration" },
    close: { from: ["registration"], to: "closed" },
    cancel: { from: ["draft", "registration", "closed", "in_progress"], to: "cancelled" },
};

export async function setStatus(t, action) {
    const rule = TRANSITIONS[action];
    if (!rule) throw new TournamentError("Unknown action.");
    if (!rule.from.includes(t.status)) {
        throw new TournamentError(`Can't ${action} a tournament that is "${STATUS_LABELS[t.status]}".`);
    }
    // A manual open/close replaces the matching timed one, so the scheduler can't undo it.
    const clear = action === "open" ? ", registration_opens_at = NULL" : action === "close" ? ", registration_closes_at = NULL" : "";
    const reveal = action === "open" ? ", channels_public = 1" : "";
    await q(null, `UPDATE tournaments SET status = ?${clear}${reveal} WHERE id = ? AND status = ?`, [rule.to, t.id, t.status]);
    const updated = { ...t, status: rule.to };
    if (action === "open") Object.assign(updated, { registration_opens_at: null, channels_public: 1 });
    if (action === "close") updated.registration_closes_at = null;
    emit("changed", { tournament: updated });
    // Opening / closing (by hand, by command or on schedule) is announced once.
    if (action === "open" || action === "close") emit("registration", { tournament: updated, action });
    return updated;
}

// ---------- timed registration ----------

// times: { opensAt, closesAt } as unix ms or null (null clears).
export async function setRegistrationSchedule(t, { opensAt, closesAt }) {
    if (opensAt && closesAt && closesAt <= opensAt) throw new TournamentError("Registration must close after it opens.");
    if (opensAt && t.status !== "draft" && t.status !== "closed") throw new TournamentError("An opening time only applies before registration opens.");
    if (closesAt && ["in_progress", "completed", "cancelled"].includes(t.status)) throw new TournamentError("Registration is already over.");
    await q(null, "UPDATE tournaments SET registration_opens_at = ?, registration_closes_at = ? WHERE id = ?", [opensAt || null, closesAt || null, t.id]);
    return { ...t, registration_opens_at: opensAt || null, registration_closes_at: closesAt || null };
}

// Opens / closes registration for every tournament whose time has come. Returns
// [{ tournament, action }] for logging. Each time is cleared once it fires.
export async function runScheduledRegistration(now = Date.now()) {
    const due = await q(null, `
        SELECT * FROM tournaments
        WHERE (status IN ('draft', 'closed') AND registration_opens_at IS NOT NULL AND registration_opens_at <= ?)
           OR (status = 'registration' AND registration_closes_at IS NOT NULL AND registration_closes_at <= ?)
    `, [now, now]);
    const done = [];
    for (const t of due) {
        const action = t.status === "registration" ? "close" : "open";
        try {
            done.push({ tournament: await setStatus(t, action), action });
        } catch (error) {
            console.error(`[tournament] Scheduled ${action} failed for tournament ${t.id}:`, error.message);
        }
    }
    return done;
}

// Captain role given to accepted teams' captains (null = none). The Discord side
// moves existing grants over when this changes (see tournament/captainRoles.js).
export async function setCaptainRole(t, roleId) {
    await q(null, "UPDATE tournaments SET captain_role_id = ? WHERE id = ?", [roleId || null, t.id]);
    const updated = { ...t, captain_role_id: roleId || null };
    emit("captainRole", { tournament: updated });
    return updated;
}

// ---------- server-wide tournament settings ----------

export async function getTournamentLogChannel(guildId) {
    const rows = await q(null, "SELECT log_channel_id FROM tournament_guild_settings WHERE guild_id = ?", [guildId]);
    return rows[0]?.log_channel_id ?? null;
}

export async function setTournamentLogChannel(guildId, channelId) {
    await q(null, `
        INSERT INTO tournament_guild_settings (guild_id, log_channel_id) VALUES (?, ?)
        ON DUPLICATE KEY UPDATE log_channel_id = VALUES(log_channel_id)
    `, [guildId, channelId || null]);
}

// ---------- rules / information embeds ----------

// The text to show for "rules" or "info": what an admin saved, or the preset for
// tournaments created before these existed.
export function messageText(t, kind) {
    return t[`${kind}_text`] ?? MESSAGE_KINDS[kind].preset(t);
}

export async function setMessageText(t, kind, text) {
    if (!MESSAGE_KINDS[kind]) throw new TournamentError("Unknown message.");
    const clean = String(text ?? "").replace(/\r\n/g, "\n").trim();
    if (!clean) throw new TournamentError(`${MESSAGE_KINDS[kind].label} text can't be empty.`);
    if (clean.length > MESSAGE_LIMIT) throw new TournamentError(`${MESSAGE_KINDS[kind].label} text is ${clean.length} characters; the limit is ${MESSAGE_LIMIT}.`);
    await q(null, `UPDATE tournaments SET ${kind}_text = ? WHERE id = ?`, [clean, t.id]);
    return { ...t, [`${kind}_text`]: clean };
}

// Public / private channels, and (test mode) who may see the public version.
export async function setChannelVisibility(t, { isPublic, testRoleId, testUserIds }) {
    const ids = String(testUserIds ?? "").split(/[\s,]+/).map(s => s.replace(/[<@!>]/g, "")).filter(Boolean);
    if (ids.some(id => !/^\d{17,20}$/.test(id))) throw new TournamentError("Test viewers must be Discord user IDs (right-click a member, Copy User ID).");
    if (ids.length > 25) throw new TournamentError("Add at most 25 test viewers; use a role for more.");
    const fields = {
        channels_public: isPublic === undefined ? Number(t.channels_public) : (isPublic ? 1 : 0),
        test_viewer_role_id: testRoleId === undefined ? t.test_viewer_role_id : (testRoleId || null),
        test_viewer_ids: testUserIds === undefined ? t.test_viewer_ids : ([...new Set(ids)].join(",") || null),
    };
    await q(null, "UPDATE tournaments SET channels_public = ?, test_viewer_role_id = ?, test_viewer_ids = ? WHERE id = ?",
        [fields.channels_public, fields.test_viewer_role_id, fields.test_viewer_ids, t.id]);
    const updated = { ...t, ...fields };
    emit("visibility", { tournament: updated });
    return updated;
}

export async function setChannels(tournamentId, fields) {
    const allowed = [
        "signup_channel_id", "signup_message_id", "results_channel_id",
        "rules_channel_id", "rules_message_id", "info_channel_id", "info_message_id", "announce_channel_id", "announce_role_id",
        "schedule_channel_id", "schedule_message_id", "vip_channel_id", "vip_category_id", "captain_chat_channel_id", "staff_chat_channel_id", "discord_category_id",
        "support_channel_id", "support_message_id", "support_category_id",
        // Wrapping up (see tournament/finish.js).
        "winners_announced_at", "winners_message_id", "archived_at", "vip_message_id",
    ];
    const keys = Object.keys(fields).filter(k => allowed.includes(k));
    if (!keys.length) return;
    await q(null, `UPDATE tournaments SET ${keys.map(k => `${k} = ?`).join(", ")} WHERE id = ?`, [...keys.map(k => fields[k]), tournamentId]);
}

export async function teamCounts(tournamentId) {
    const rows = await q(null, `
        SELECT status, COUNT(*) AS n, SUM(vip = 1 AND vip_by_admin = 0) AS vip FROM tournament_teams WHERE tournament_id = ? GROUP BY status
    `, [tournamentId]);
    const counts = { pending: 0, accepted: 0, waitlisted: 0, denied: 0, withdrawn: 0, vipUsed: 0 };
    for (const row of rows) {
        counts[row.status] = Number(row.n);
        if (row.status !== "denied" && row.status !== "withdrawn") counts.vipUsed += Number(row.vip || 0);
    }
    return counts;
}
