import { q } from "./tournament/db.js";

// Every change staff make on the panel (each successful form), kept so the Activity
// page can answer "who did that?". The Discord tournament logs channel still gets the
// same entries; this is the searchable copy.

const clip = (text, n) => String(text ?? "").slice(0, n);

export async function recordActivity({ guildId, tournamentId = null, userId, userName = null, path, text }) {
    await q(null, `
        INSERT INTO panel_activity (guild_id, tournament_id, user_id, user_name, path, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
    `, [guildId, tournamentId || null, userId, clip(userName, 100) || null, clip(path, 200), clip(text, 600) || "Saved.", Date.now()]);
}

// Newest first. filter: { tournamentId, userId, search, before (an id, for older pages) }
export async function listActivity(guildId, { tournamentId = null, userId = null, search = "", before = null, limit = 100 } = {}) {
    const where = ["guild_id = ?"];
    const params = [guildId];
    if (tournamentId) { where.push("tournament_id = ?"); params.push(Number(tournamentId)); }
    if (userId) { where.push("user_id = ?"); params.push(String(userId)); }
    if (search) { where.push("text LIKE ?"); params.push(`%${String(search).replace(/[\\%_]/g, c => `\\${c}`)}%`); }
    if (before) { where.push("id < ?"); params.push(Number(before)); }
    const size = Math.min(500, Math.max(1, Number(limit) || 100));
    const rows = await q(null, `SELECT * FROM panel_activity WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT ${size + 1}`, params);
    return { rows: rows.slice(0, size), more: rows.length > size };
}

// Who has done something in this server (for the filter).
export async function activityPeople(guildId) {
    return q(null, `
        SELECT user_id, MAX(user_name) AS user_name, COUNT(*) AS n FROM panel_activity WHERE guild_id = ? GROUP BY user_id ORDER BY n DESC LIMIT 100
    `, [guildId]);
}
