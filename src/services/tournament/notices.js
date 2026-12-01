import { q } from "./db.js";

// Messages the bot couldn't deliver to someone who isn't an accepted captain yet (DMs
// closed, no access to captain-chat). They're shown privately the next time that
// person presses "My team" on the sign-up message, then removed.

const MAX_PER_USER = 10;

// The reusable private thread for someone whose DMs are closed.
export async function getDmThread(tournamentId, userId) {
    const [row] = await q(null, "SELECT thread_id FROM tournament_dm_threads WHERE tournament_id = ? AND user_id = ?", [tournamentId, String(userId)]);
    return row?.thread_id ?? null;
}

export async function setDmThread(tournamentId, userId, threadId) {
    await q(null, `INSERT INTO tournament_dm_threads (tournament_id, user_id, thread_id) VALUES (?, ?, ?)
        ON DUPLICATE KEY UPDATE thread_id = VALUES(thread_id)`, [tournamentId, String(userId), threadId]);
}

export async function addNotice(tournamentId, userId, text) {
    const clean = String(text ?? "").trim().slice(0, 1500);
    if (!clean) return;
    await q(null, "INSERT INTO tournament_notices (tournament_id, user_id, text, created_at) VALUES (?, ?, ?, ?)",
        [tournamentId, String(userId), clean, Date.now()]);
}

// Returns the person's waiting messages, oldest first, and clears them.
export async function takeNotices(tournamentId, userId) {
    const rows = await q(null, "SELECT id, text, created_at FROM tournament_notices WHERE tournament_id = ? AND user_id = ? ORDER BY id",
        [tournamentId, String(userId)]);
    if (rows.length) await q(null, "DELETE FROM tournament_notices WHERE tournament_id = ? AND user_id = ?", [tournamentId, String(userId)]);
    return rows.slice(-MAX_PER_USER);
}
