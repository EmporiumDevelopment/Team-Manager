import { q, placeholders, TournamentError } from "./db.js";
import { GAME_ID_PATTERN } from "./rules.js";

// Tournament ban list per server: by PUBG player ID, Discord account, or both.

export async function listBans(guildId) {
    return q(null, "SELECT * FROM tournament_bans WHERE guild_id = ? ORDER BY id DESC", [guildId]);
}

export async function addBan(guildId, { gameId, discordId, reason }, createdBy) {
    gameId = gameId?.trim() || null;
    discordId = discordId?.trim() || null;
    if (!gameId && !discordId) throw new TournamentError("Enter a player ID or a Discord user ID.");
    if (gameId && !GAME_ID_PATTERN.test(gameId)) throw new TournamentError("Player ID must be 5-15 digits.");
    if (discordId && !/^\d{15,25}$/.test(discordId)) throw new TournamentError("Discord user ID must be 15-25 digits.");
    await q(null, `
        INSERT INTO tournament_bans (guild_id, game_id, discord_id, reason, created_by) VALUES (?, ?, ?, ?, ?)
    `, [guildId, gameId, discordId, reason?.trim().slice(0, 500) || null, createdBy]);
}

export async function removeBan(guildId, banId) {
    await q(null, "DELETE FROM tournament_bans WHERE id = ? AND guild_id = ?", [Number(banId) || 0, guildId]);
}

// ---------- application blocks ----------
// A blocked user can't send applications or roster edits in this server's tournaments.

export const BLOCKED_MESSAGE = "You've been blocked from sending tournament applications in this server. Contact an admin if you think this is a mistake.";

export async function listApplicationBlocks(guildId) {
    return q(null, "SELECT * FROM tournament_application_blocks WHERE guild_id = ? ORDER BY created_at DESC", [guildId]);
}

export async function blockApplicant(guildId, discordId, reason, createdBy) {
    discordId = String(discordId ?? "").trim();
    if (!/^\d{15,25}$/.test(discordId)) throw new TournamentError("Discord user ID must be 15-25 digits.");
    await q(null, `
        INSERT INTO tournament_application_blocks (guild_id, discord_id, reason, created_by) VALUES (?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE reason = VALUES(reason), created_by = VALUES(created_by)
    `, [guildId, discordId, reason?.trim().slice(0, 500) || null, createdBy]);
}

export async function unblockApplicant(guildId, discordId) {
    await q(null, "DELETE FROM tournament_application_blocks WHERE guild_id = ? AND discord_id = ?", [guildId, String(discordId)]);
}

export async function isApplicationBlocked(conn, guildId, discordId) {
    const rows = await q(conn, "SELECT 1 FROM tournament_application_blocks WHERE guild_id = ? AND discord_id = ?", [guildId, discordId]);
    return rows.length > 0;
}

// Bans matching any of the given player IDs or Discord IDs.
export async function findBans(conn, guildId, gameIds, discordIds) {
    const clauses = [];
    const params = [guildId];
    if (gameIds.length) { clauses.push(`game_id IN (${placeholders(gameIds)})`); params.push(...gameIds); }
    if (discordIds.length) { clauses.push(`discord_id IN (${placeholders(discordIds)})`); params.push(...discordIds); }
    if (!clauses.length) return [];
    return q(conn, `SELECT * FROM tournament_bans WHERE guild_id = ? AND (${clauses.join(" OR ")})`, params);
}
