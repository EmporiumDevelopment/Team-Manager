import { q, TournamentError, withTransaction } from "./db.js";
import { emit } from "./events.js";
import { findBans, isApplicationBlocked } from "./bans.js";
import { EDITABLE_STATUSES } from "./teams.js";

// Captain transfers: the captain asks another member to take over the team; nothing
// changes until that member accepts. On acceptance they become the captain and the
// team's owner (registered_by), so the old captain no longer manages it. A request
// lasts 24 hours; a new request from the same team replaces the old one.

export const TRANSFER_TTL_MS = 24 * 60 * 60 * 1000;
const ACTIVE_TEAM = ["pending", "accepted", "waitlisted"];

const fresh = () => Date.now() - TRANSFER_TTL_MS;

async function captainOfOtherTeam(conn, tournamentId, userId, exceptTeamId) {
    const [row] = await q(conn, `
        SELECT name FROM tournament_teams
        WHERE tournament_id = ? AND id <> ? AND status IN ('pending', 'accepted', 'waitlisted') AND (captain_discord_id = ? OR registered_by = ?)
        LIMIT 1
    `, [tournamentId, exceptTeamId, userId, userId]);
    return row?.name ?? null;
}

// Starts a transfer from the team's captain (fromId) to toId. Returns the transfer row.
export async function requestTransfer(t, team, fromId, toId) {
    if (!EDITABLE_STATUSES.includes(t.status)) throw new TournamentError("This tournament is over: the captain can't change any more.");
    if (!ACTIVE_TEAM.includes(team.status)) throw new TournamentError("This team isn't in the tournament any more.");
    if (team.captain_discord_id !== fromId) throw new TournamentError("Only the team's captain can hand the team over.");
    if (!toId || toId === fromId) throw new TournamentError("Pick someone else to be the captain.");
    const other = await captainOfOtherTeam(null, t.id, toId, team.id);
    if (other) throw new TournamentError(`<@${toId}> already runs a team in this tournament (**${other}**).`);
    if (await isApplicationBlocked(null, t.guild_id, toId)) throw new TournamentError(`<@${toId}> is blocked from tournaments on this server.`);
    const id = await withTransaction(async conn => {
        await q(conn, "UPDATE tournament_captain_transfers SET status = 'cancelled' WHERE team_id = ? AND status = 'pending'", [team.id]);
        const result = await q(conn, `
            INSERT INTO tournament_captain_transfers (tournament_id, guild_id, team_id, from_id, to_id, created_at) VALUES (?, ?, ?, ?, ?, ?)
        `, [t.id, t.guild_id, team.id, fromId, toId, Date.now()]);
        return result.insertId;
    });
    return getTransfer(id);
}

export async function getTransfer(id) {
    const [row] = await q(null, "SELECT * FROM tournament_captain_transfers WHERE id = ?", [Number(id) || 0]);
    return row ?? null;
}

// The team's open request, if any.
export async function pendingForTeam(teamId) {
    const [row] = await q(null, "SELECT * FROM tournament_captain_transfers WHERE team_id = ? AND status = 'pending' AND created_at > ? ORDER BY id DESC LIMIT 1",
        [teamId, fresh()]);
    return row ?? null;
}

// Open requests waiting for userId in a tournament, with the team names.
export async function pendingForUser(tournamentId, userId) {
    return q(null, `
        SELECT ct.*, tt.name AS team_name, tt.tag AS team_tag FROM tournament_captain_transfers ct JOIN tournament_teams tt ON tt.id = ct.team_id
        WHERE ct.tournament_id = ? AND ct.to_id = ? AND ct.status = 'pending' AND ct.created_at > ?
        ORDER BY ct.id DESC
    `, [tournamentId, userId, fresh()]);
}

export async function cancelTransfer(team, userId) {
    const result = await q(null, "UPDATE tournament_captain_transfers SET status = 'cancelled' WHERE team_id = ? AND from_id = ? AND status = 'pending'", [team.id, userId]);
    if (!result.affectedRows) throw new TournamentError("There's no open captain request to cancel.");
}

// An admin makes userId the captain straight away (no request to accept), e.g. when the
// wrong member was set or the captain left. Open captain requests for the team are
// cancelled. Returns the team as it was before.
export async function changeCaptain(t, teamId, userId) {
    if (!/^\d{15,25}$/.test(String(userId ?? ""))) throw new TournamentError("Pick a Discord member.");
    const team = await withTransaction(async conn => {
        const [row] = await q(conn, "SELECT * FROM tournament_teams WHERE id = ? AND tournament_id = ? FOR UPDATE", [Number(teamId) || 0, t.id]);
        if (!row) throw new TournamentError("Team not found.");
        if (!ACTIVE_TEAM.includes(row.status)) throw new TournamentError("This team is no longer in the tournament.");
        if (!["draft", ...EDITABLE_STATUSES].includes(t.status)) throw new TournamentError("This tournament is over: the captain can't change any more.");
        if (row.captain_discord_id === userId) throw new TournamentError("That member is already the captain.");
        if ((await findBans(conn, t.guild_id, [], [userId])).length) throw new TournamentError(`<@${userId}> is banned from tournaments in this server.`);
        const other = await captainOfOtherTeam(conn, t.id, userId, row.id);
        if (other) throw new TournamentError(`<@${userId}> already runs a team in this tournament (${other}).`);
        await q(conn, "UPDATE tournament_teams SET captain_discord_id = ?, registered_by = ? WHERE id = ?", [userId, userId, row.id]);
        await q(conn, "UPDATE tournament_captain_transfers SET status = 'cancelled' WHERE team_id = ? AND status = 'pending'", [row.id]);
        return row;
    });
    // The captain role and group roles follow the new captain, who is told by DM.
    const updated = { ...team, captain_discord_id: userId, registered_by: userId };
    emit("roster", { tournament: t, team: updated });
    emit("team", { tournament: t, team: updated, status: "captain" });
    emit("changed", { tournament: t });
    return team;
}

// The invited member accepts or declines. Returns { transfer, team } (team as it was before).
export async function respondToTransfer(t, transferId, userId, accept) {
    const outcome = await withTransaction(async conn => {
        const [transfer] = await q(conn, "SELECT * FROM tournament_captain_transfers WHERE id = ? AND tournament_id = ? FOR UPDATE", [Number(transferId) || 0, t.id]);
        if (!transfer || transfer.to_id !== userId) throw new TournamentError("This captain request isn't for you.");
        if (transfer.status !== "pending") throw new TournamentError(`This request was already ${transfer.status === "cancelled" ? "withdrawn" : transfer.status}.`);
        if (Number(transfer.created_at) <= fresh()) {
            await q(conn, "UPDATE tournament_captain_transfers SET status = 'expired' WHERE id = ?", [transfer.id]);
            return { error: "This captain request has expired. Ask the captain to send a new one." };
        }
        const [team] = await q(conn, "SELECT * FROM tournament_teams WHERE id = ? FOR UPDATE", [transfer.team_id]);
        if (!team || !ACTIVE_TEAM.includes(team.status) || team.captain_discord_id !== transfer.from_id) {
            await q(conn, "UPDATE tournament_captain_transfers SET status = 'cancelled' WHERE id = ?", [transfer.id]);
            return { error: "The team has changed since this request was sent, so it no longer applies." };
        }
        if (!accept) {
            await q(conn, "UPDATE tournament_captain_transfers SET status = 'declined', responded_at = ? WHERE id = ?", [Date.now(), transfer.id]);
            return { transfer, team };
        }
        if (!EDITABLE_STATUSES.includes(t.status)) throw new TournamentError("This tournament is over: the captain can't change any more.");
        const other = await captainOfOtherTeam(conn, t.id, userId, team.id);
        if (other) throw new TournamentError(`You already run a team in this tournament (**${other}**).`);
        await q(conn, "UPDATE tournament_teams SET captain_discord_id = ?, registered_by = ? WHERE id = ?", [userId, userId, team.id]);
        await q(conn, "UPDATE tournament_captain_transfers SET status = 'accepted', responded_at = ? WHERE id = ?", [Date.now(), transfer.id]);
        return { transfer, team };
    });
    if (outcome.error) throw new TournamentError(outcome.error);
    // The captain role and group roles follow the new captain.
    if (accept) emit("roster", { tournament: t, team: { ...outcome.team, captain_discord_id: userId } });
    return outcome;
}
