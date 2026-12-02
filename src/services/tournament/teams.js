import { q, placeholders, withTransaction, TournamentError } from "./db.js";
import { checkRoster, normalizeName } from "./rules.js";
import { BLOCKED_MESSAGE, findBans, isApplicationBlocked } from "./bans.js";
import { emit } from "./events.js";

// Team sign-ups, roster edits, admin verification, the waitlist and VIP tickets.
//
// A roster is { name, tag, logoUrl, captainId, players: [{ ign, gameId, discordId }] }.
//
// Flow: register -> automatic checks (shape, tag, bans, duplicates) deny straight away
// -> "pending" until an admin ticks the manual checks (level 30, no emulator, no in-game
// ban) and accepts -> "accepted" if a slot is free, else "waitlisted". Waitlisted teams
// are promoted as slots free up: VIP-ticket teams first, then in the order they queued.

const ACTIVE = ["pending", "accepted", "waitlisted"];
const SLOT_STATUSES = ["registration", "closed"];

export const TEAM_STATUS_LABELS = {
    pending: "Awaiting verification",
    accepted: "Accepted",
    waitlisted: "Waitlisted",
    denied: "Denied",
    withdrawn: "Withdrawn",
};

// ---------- reads ----------

export async function getTeam(tournamentId, teamId) {
    const rows = await q(null, "SELECT * FROM tournament_teams WHERE id = ? AND tournament_id = ?", [Number(teamId) || 0, tournamentId]);
    if (!rows[0]) return null;
    rows[0].players = await q(null, "SELECT * FROM tournament_players WHERE team_id = ? ORDER BY slot", [rows[0].id]);
    return rows[0];
}

export async function requireTeam(tournamentId, teamId) {
    const team = await getTeam(tournamentId, teamId);
    if (!team) throw new TournamentError("Team not found.");
    return team;
}

export async function listTeams(tournamentId) {
    const teams = await q(null, `
        SELECT * FROM tournament_teams WHERE tournament_id = ?
        ORDER BY FIELD(status, 'pending', 'accepted', 'waitlisted', 'denied', 'withdrawn'), vip DESC, queued_at, registered_at
    `, [tournamentId]);
    if (!teams.length) return teams;
    const players = await q(null, "SELECT * FROM tournament_players WHERE tournament_id = ? ORDER BY team_id, slot", [tournamentId]);
    const byTeam = new Map(teams.map(t => [t.id, Object.assign(t, { players: [] })]));
    for (const p of players) byTeam.get(p.team_id)?.players.push(p);
    return teams;
}

// The active team this user captains or registered, if any.
export async function findTeamForUser(tournamentId, userId) {
    const rows = await q(null, `
        SELECT id FROM tournament_teams
        WHERE tournament_id = ? AND status IN ('pending', 'accepted', 'waitlisted')
          AND (captain_discord_id = ? OR registered_by = ?)
        ORDER BY id DESC
    `, [tournamentId, userId, userId]);
    return rows[0] ? getTeam(tournamentId, rows[0].id) : null;
}

// Things worth a second look when verifying a team, found automatically:
//  - another active team here has a player with the same in-game name but a different ID
//  - a player ID played in an earlier tournament on this server under another name
// Returns [{ playerId, text }].
export async function rosterFlags(tournament, team) {
    const flags = [];
    const others = await q(null, `
        SELECT p.ign, p.game_id, t.name FROM tournament_players p JOIN tournament_teams t ON t.id = p.team_id
        WHERE p.tournament_id = ? AND t.id <> ? AND t.status IN ('pending', 'accepted', 'waitlisted')
    `, [tournament.id, team.id]);
    for (const player of team.players) {
        const key = normalizeName(player.ign);
        for (const other of others) {
            if (other.game_id !== player.game_id && normalizeName(other.ign) === key) {
                flags.push({ playerId: player.id, text: `"${player.ign}" is also on ${other.name} with a different player ID (${other.game_id}).` });
            }
        }
    }
    const ids = team.players.map(p => p.game_id);
    if (ids.length) {
        const history = await q(null, `
            SELECT DISTINCT p.game_id, p.ign, tr.name AS tournament FROM tournament_players p
            JOIN tournaments tr ON tr.id = p.tournament_id
            WHERE tr.guild_id = ? AND tr.id <> ? AND p.game_id IN (${placeholders(ids)})
        `, [tournament.guild_id, tournament.id, ...ids]);
        for (const player of team.players) {
            for (const past of history.filter(h => h.game_id === player.game_id)) {
                if (normalizeName(past.ign) !== normalizeName(player.ign)) {
                    flags.push({ playerId: player.id, text: `Player ID ${player.game_id} played in ${past.tournament} as "${past.ign}".` });
                }
            }
        }
    }
    return flags;
}

// Next / previous team awaiting verification, oldest first.
export async function verificationQueue(tournamentId) {
    const rows = await q(null, "SELECT id FROM tournament_teams WHERE tournament_id = ? AND status = 'pending' ORDER BY registered_at, id", [tournamentId]);
    return rows.map(r => r.id);
}

// This user's most recent denied application, used to pre-fill a new one.
export async function findLastDeniedTeam(tournamentId, userId) {
    const rows = await q(null, `
        SELECT id FROM tournament_teams WHERE tournament_id = ? AND registered_by = ? AND status = 'denied'
        ORDER BY reviewed_at DESC, id DESC
    `, [tournamentId, userId]);
    return rows[0] ? getTeam(tournamentId, rows[0].id) : null;
}

// Admin only: removes a denied or withdrawn application for good.
export async function deleteTeam(tournament, teamId) {
    const team = await requireTeam(tournament.id, teamId);
    if (!["denied", "withdrawn"].includes(team.status)) throw new TournamentError("Only denied or withdrawn applications can be deleted.");
    await withTransaction(async conn => {
        await q(conn, "DELETE FROM tournament_players WHERE team_id = ?", [team.id]);
        await q(conn, "DELETE FROM tournament_roster_requests WHERE team_id = ?", [team.id]);
        await q(conn, "DELETE FROM tournament_teams WHERE id = ?", [team.id]);
    });
    return team;
}

export function teamToRoster(team) {
    return {
        name: team.name,
        tag: team.tag,
        logoUrl: team.logo_url,
        captainId: team.captain_discord_id,
        players: team.players.map(p => ({ ign: p.ign, gameId: p.game_id, discordId: p.discord_id })),
    };
}

// ---------- checks ----------

// Everything that needs the database. excludeTeamId: the team being edited.
async function databaseProblems(conn, tournament, roster, { excludeTeamId = 0, userId } = {}) {
    const problems = [];
    const gameIds = roster.players.map(p => p.gameId);
    const discordIds = [...new Set([roster.captainId, userId, ...roster.players.map(p => p.discordId)].filter(Boolean))];

    const bans = await findBans(conn, tournament.guild_id, gameIds, discordIds);
    for (const ban of bans) {
        const who = ban.game_id && gameIds.includes(ban.game_id)
            ? `Player ID ${ban.game_id}`
            : `<@${ban.discord_id}>`;
        problems.push(`${who} is banned from tournaments in this server.`);
    }

    if (gameIds.length) {
        const taken = await q(conn, `
            SELECT p.game_id, t.name FROM tournament_players p
            JOIN tournament_teams t ON t.id = p.team_id
            WHERE p.tournament_id = ? AND t.id <> ? AND t.status IN ('pending', 'accepted', 'waitlisted')
              AND p.game_id IN (${placeholders(gameIds)})
        `, [tournament.id, excludeTeamId, ...gameIds]);
        for (const row of taken) problems.push(`Player ID ${row.game_id} is already on team "${row.name}".`);
    }

    const captainTeams = await q(conn, `
        SELECT name FROM tournament_teams
        WHERE tournament_id = ? AND id <> ? AND status IN ('pending', 'accepted', 'waitlisted') AND captain_discord_id = ?
    `, [tournament.id, excludeTeamId, roster.captainId]);
    if (captainTeams.length) problems.push(`<@${roster.captainId}> is already captain of "${captainTeams[0].name}".`);

    const sameName = await q(conn, `
        SELECT id FROM tournament_teams
        WHERE tournament_id = ? AND id <> ? AND status IN ('pending', 'accepted', 'waitlisted') AND name = ?
    `, [tournament.id, excludeTeamId, roster.name.trim()]);
    if (sameName.length) problems.push(`The team name "${roster.name.trim()}" is already taken.`);

    return problems;
}

async function allProblems(conn, tournament, roster, options) {
    const shape = checkRoster(roster, tournament);
    if (shape.length) return shape;
    return databaseProblems(conn, tournament, roster, options);
}

// Locks the tournament row so concurrent sign-ups / promotions can't overfill slots.
async function lockTournament(conn, tournamentId) {
    const rows = await q(conn, "SELECT * FROM tournaments WHERE id = ? FOR UPDATE", [tournamentId]);
    if (!rows[0]) throw new TournamentError("Tournament not found.");
    return rows[0];
}

async function writeRoster(conn, teamId, tournamentId, roster) {
    await q(conn, `
        UPDATE tournament_teams SET name = ?, tag = ?, logo_url = ?, captain_discord_id = ? WHERE id = ?
    `, [roster.name.trim(), roster.tag.trim(), roster.logoUrl?.trim() || null, roster.captainId, teamId]);
    await q(conn, "DELETE FROM tournament_players WHERE team_id = ?", [teamId]);
    for (const [i, p] of roster.players.entries()) {
        await q(conn, `
            INSERT INTO tournament_players (team_id, tournament_id, slot, ign, game_id, discord_id) VALUES (?, ?, ?, ?, ?, ?)
        `, [teamId, tournamentId, i + 1, p.ign.trim(), p.gameId, p.discordId || null]);
    }
}

// ---------- sign-up and roster edits ----------

// Returns { ok: true, team } or { ok: false, problems } (automatic denial).
export async function registerTeam(tournament, roster, userId) {
    // Whoever registers is the captain; handing the team over is a transfer the new captain accepts.
    roster = { ...roster, captainId: userId };
    const result = await withTransaction(async conn => {
        const t = await lockTournament(conn, tournament.id);
        if (t.status !== "registration") throw new TournamentError("Registration for this tournament is closed.");
        if (await isApplicationBlocked(conn, t.guild_id, userId)) return { ok: false, problems: [BLOCKED_MESSAGE] };

        const existing = await q(conn, `
            SELECT name FROM tournament_teams
            WHERE tournament_id = ? AND status IN ('pending', 'accepted', 'waitlisted') AND registered_by = ?
        `, [t.id, userId]);
        if (existing.length) return { ok: false, problems: [`You already registered "${existing[0].name}". Use **My team** to edit it.`] };

        const problems = await allProblems(conn, t, roster, { userId });
        if (problems.length) return { ok: false, problems };

        const insert = await q(conn, `
            INSERT INTO tournament_teams (tournament_id, name, tag, captain_discord_id, registered_by) VALUES (?, ?, ?, ?, ?)
        `, [t.id, roster.name.trim(), roster.tag.trim(), roster.captainId, userId]);
        await writeRoster(conn, insert.insertId, t.id, roster);
        return { ok: true, teamId: insert.insertId, tournament: t };
    });

    if (!result.ok) return result;
    const team = await getTeam(tournament.id, result.teamId);
    emit("changed", { tournament: result.tournament });
    return { ok: true, team };
}

// An admin registers a team for its captain (e.g. an invited or collab team), from the
// draft until groups are drawn. The automatic checks still run; the manual ones count as
// done, so the team goes straight in, or on the waitlist when the tournament is full.
// vip: the organisers' own VIP place (see setVip). Returns { ok: true, team } or { ok: false, problems }.
export async function adminRegisterTeam(tournament, roster, adminId, { vip = false } = {}) {
    const result = await withTransaction(async conn => {
        const t = await lockTournament(conn, tournament.id);
        if (!["draft", ...SLOT_STATUSES].includes(t.status)) throw new TournamentError("Teams can only be added before groups are drawn.");
        const problems = await allProblems(conn, t, roster, { userId: roster.captainId });
        if (problems.length) return { ok: false, problems };
        const [{ n }] = await q(conn, "SELECT COUNT(*) AS n FROM tournament_teams WHERE tournament_id = ? AND status = 'accepted'", [t.id]);
        const status = Number(n) < t.max_teams ? "accepted" : "waitlisted";
        const insert = await q(conn, `
            INSERT INTO tournament_teams (tournament_id, name, tag, captain_discord_id, registered_by, status, vip, vip_by_admin,
                check_level, check_emulator, check_ingame_ban, queued_at, reviewed_by, reviewed_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 1, NOW(), ?, NOW())
        `, [t.id, roster.name.trim(), roster.tag.trim(), roster.captainId, roster.captainId, status, vip ? 1 : 0, vip ? 1 : 0, adminId]);
        await writeRoster(conn, insert.insertId, t.id, roster);
        return { ok: true, teamId: insert.insertId, status, tournament: t };
    });
    if (!result.ok) return result;
    const team = await getTeam(tournament.id, result.teamId);
    emit("team", { tournament, team, status: result.status, reason: "The organisers registered your team. Use **My team** in the registration channel to see or edit the roster." });
    emit("changed", { tournament: result.tournament });
    return { ok: true, team };
}

// Captain's edit during registration. A team still awaiting verification is updated
// directly (an admin reviews it anyway); accepted / waitlisted teams get a request an
// admin must approve. Returns { ok, applied | requested, problems }.
// Roster edits: free while registration is open (applied straight away), then through
// admin approval once it has closed, including after the draw (substitutes).
export const EDITABLE_STATUSES = ["registration", "closed", "in_progress"];

export async function submitRosterEdit(tournament, team, roster, userId) {
    if (!EDITABLE_STATUSES.includes(tournament.status)) throw new TournamentError("Rosters can't be changed any more: this tournament is over.");
    if (!ACTIVE.includes(team.status)) throw new TournamentError("This team is no longer in the tournament.");
    if (userId !== team.captain_discord_id && userId !== team.registered_by) throw new TournamentError("Only the team's captain can edit the roster.");

    const result = await withTransaction(async conn => {
        if (await isApplicationBlocked(conn, tournament.guild_id, userId)) return { ok: false, problems: [BLOCKED_MESSAGE] };
        const problems = await allProblems(conn, tournament, roster, { excludeTeamId: team.id, userId });
        if (problems.length) return { ok: false, problems };

        if (tournament.status === "registration") {
            await writeRoster(conn, team.id, tournament.id, roster);
            // A team still awaiting verification gets its manual checks done again.
            if (team.status === "pending") {
                await q(conn, "UPDATE tournament_teams SET check_level = 0, check_emulator = 0, check_ingame_ban = 0 WHERE id = ?", [team.id]);
            }
            await q(conn, "UPDATE tournament_roster_requests SET status = 'superseded' WHERE team_id = ? AND status = 'pending'", [team.id]);
            return { ok: true, applied: true };
        }

        await q(conn, "UPDATE tournament_roster_requests SET status = 'superseded' WHERE team_id = ? AND status = 'pending'", [team.id]);
        await q(conn, `
            INSERT INTO tournament_roster_requests (team_id, tournament_id, requested_by, payload) VALUES (?, ?, ?, ?)
        `, [team.id, tournament.id, userId, JSON.stringify(roster)]);
        return { ok: true, requested: true };
    });
    // The captain may have changed: let the Discord side move roles.
    if (result.applied) emit("roster", { tournament, team: await getTeam(tournament.id, team.id) });
    return result;
}

export async function listRosterRequests(tournamentId) {
    const rows = await q(null, `
        SELECT r.*, t.name AS team_name FROM tournament_roster_requests r
        JOIN tournament_teams t ON t.id = r.team_id
        WHERE r.tournament_id = ? AND r.status = 'pending' ORDER BY r.id
    `, [tournamentId]);
    return rows.map(r => ({ ...r, roster: JSON.parse(r.payload) }));
}

export async function reviewRosterRequest(tournament, requestId, approve, adminId) {
    const outcome = await withTransaction(async conn => {
        const rows = await q(conn, `
            SELECT * FROM tournament_roster_requests WHERE id = ? AND tournament_id = ? AND status = 'pending' FOR UPDATE
        `, [Number(requestId) || 0, tournament.id]);
        const request = rows[0];
        if (!request) throw new TournamentError("That request was already handled.");
        const roster = JSON.parse(request.payload);

        if (approve) {
            const problems = await allProblems(conn, tournament, roster, { excludeTeamId: request.team_id, userId: request.requested_by });
            if (problems.length) throw new TournamentError(`Can't approve: ${problems.join(" ")}`);
            await writeRoster(conn, request.team_id, tournament.id, roster);
        }
        await q(conn, `
            UPDATE tournament_roster_requests SET status = ?, reviewed_by = ?, reviewed_at = NOW() WHERE id = ?
        `, [approve ? "approved" : "denied", adminId, request.id]);
        return request.team_id;
    });

    const team = await getTeam(tournament.id, outcome);
    emit("request", { tournament, team, approved: approve });
    return team;
}

// ---------- admin review ----------

export async function setChecks(tournament, teamId, checks) {
    const team = await requireTeam(tournament.id, teamId);
    await q(null, `
        UPDATE tournament_teams SET check_level = ?, check_emulator = ?, check_ingame_ban = ? WHERE id = ?
    `, [checks.level ? 1 : 0, checks.emulator ? 1 : 0, checks.ingameBan ? 1 : 0, team.id]);
}

export async function acceptTeam(tournament, teamId, adminId) {
    const status = await withTransaction(async conn => {
        const t = await lockTournament(conn, tournament.id);
        if (!SLOT_STATUSES.includes(t.status)) throw new TournamentError("Teams can only be accepted before groups are drawn.");
        const [team] = await q(conn, "SELECT * FROM tournament_teams WHERE id = ? AND tournament_id = ? FOR UPDATE", [Number(teamId) || 0, t.id]);
        if (!team) throw new TournamentError("Team not found.");
        if (team.status !== "pending") throw new TournamentError("Only teams awaiting verification can be accepted.");
        if (!team.check_level || !team.check_emulator || !team.check_ingame_ban) {
            throw new TournamentError("Tick all three manual checks (level 30+, no emulator, not banned in game) first.");
        }
        const [{ n }] = await q(conn, "SELECT COUNT(*) AS n FROM tournament_teams WHERE tournament_id = ? AND status = 'accepted'", [t.id]);
        const next = Number(n) < t.max_teams ? "accepted" : "waitlisted";
        await q(conn, `
            UPDATE tournament_teams SET status = ?, status_reason = NULL, queued_at = NOW(), reviewed_by = ?, reviewed_at = NOW() WHERE id = ?
        `, [next, adminId, team.id]);
        return next;
    });

    const team = await getTeam(tournament.id, teamId);
    emit("team", { tournament, team, status });
    emit("changed", { tournament });
    return team;
}

// Deny (admin) or withdraw (captain or admin). Frees the slot for the waitlist.
export async function removeTeam(tournament, teamId, { status, reason, actorId }) {
    if (!["denied", "withdrawn"].includes(status)) throw new TournamentError("Unknown status.");
    const team = await requireTeam(tournament.id, teamId);
    if (!ACTIVE.includes(team.status)) throw new TournamentError("This team is no longer in the tournament.");
    if (!SLOT_STATUSES.includes(tournament.status) && tournament.status !== "draft") {
        throw new TournamentError("Teams can't be removed once groups are drawn.");
    }
    await q(null, `
        UPDATE tournament_teams SET status = ?, status_reason = ?, reviewed_by = ?, reviewed_at = NOW() WHERE id = ?
    `, [status, reason?.trim().slice(0, 500) || null, actorId, team.id]);
    await q(null, "UPDATE tournament_roster_requests SET status = 'superseded' WHERE team_id = ? AND status = 'pending'", [team.id]);

    emit("team", { tournament, team: { ...team, status }, status, reason });
    if (team.status === "accepted") await fillSlots(tournament);
    emit("changed", { tournament });
}

// An admin gives or takes a team's VIP place. Given by an admin it's the organisers' own
// (e.g. a collab team): it skips the waitlist like a bought one but doesn't use up one of
// the VIP slots on sale, so there's no limit.
export async function setVip(tournament, teamId, vip) {
    const changed = await withTransaction(async conn => {
        const t = await lockTournament(conn, tournament.id);
        const [team] = await q(conn, "SELECT * FROM tournament_teams WHERE id = ? AND tournament_id = ?", [Number(teamId) || 0, t.id]);
        if (!team) throw new TournamentError("Team not found.");
        if (Boolean(team.vip) === vip) return false;
        await q(conn, "UPDATE tournament_teams SET vip = ?, vip_by_admin = ? WHERE id = ?", [vip ? 1 : 0, vip ? 1 : 0, team.id]);
        return true;
    });
    if (!changed) return;
    emit("changed", { tournament });
    if (vip) await fillSlots(tournament);
}

// Promotes waitlisted teams into free slots: VIP first, then by queue time.
export async function fillSlots(tournament) {
    const promoted = await withTransaction(async conn => {
        const t = await lockTournament(conn, tournament.id);
        if (!SLOT_STATUSES.includes(t.status)) return [];
        const [{ n }] = await q(conn, "SELECT COUNT(*) AS n FROM tournament_teams WHERE tournament_id = ? AND status = 'accepted'", [t.id]);
        const free = t.max_teams - Number(n);
        if (free <= 0) return [];
        const waiting = await q(conn, `
            SELECT id FROM tournament_teams WHERE tournament_id = ? AND status = 'waitlisted' ORDER BY vip DESC, queued_at, id
        `, [t.id]);
        const ids = waiting.slice(0, free).map(r => r.id);
        if (ids.length) {
            await q(conn, `UPDATE tournament_teams SET status = 'accepted' WHERE id IN (${placeholders(ids)})`, ids);
        }
        return ids;
    });

    for (const id of promoted) {
        const team = await getTeam(tournament.id, id);
        emit("team", { tournament, team, status: "accepted", reason: "A slot opened up and your team was promoted from the waitlist." });
    }
    if (promoted.length) emit("changed", { tournament });
    return promoted;
}
