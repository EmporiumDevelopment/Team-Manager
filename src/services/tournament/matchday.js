import { q, TournamentError } from "./db.js";

// Match day settings: the map rotation (game 1, 2, ... fills in the room info form) and
// how long before a group's first game its captains get a "starting soon" ping.

export const MAPS = ["Erangel", "Miramar", "Sanhok", "Vikendi", "Livik", "Rondo", "Karakin", "Nusa"];
export const DEFAULT_MAP_ROTATION = ["Erangel", "Miramar", "Rondo", "Erangel"];
export const MAX_ROTATION = 20;

// The tournament's rotation (the default until one is saved).
export function mapRotation(t) {
    const saved = String(t?.map_rotation ?? "").split(",").map(m => m.trim()).filter(m => MAPS.includes(m));
    return saved.length ? saved : DEFAULT_MAP_ROTATION;
}

// The map for game n (1-based); the rotation repeats for longer stages.
export function mapForGame(t, game) {
    const rotation = mapRotation(t);
    const n = Number(game);
    return Number.isInteger(n) && n >= 1 ? rotation[(n - 1) % rotation.length] : null;
}

// maps: ["Erangel", "", "Rondo", ...] for game 1, 2, ...; trailing empty games are dropped.
// reminderMinutes: 0 turns the first-game ping off.
export async function setMatchdaySettings(t, { maps, reminderMinutes }) {
    const fields = {};
    if (maps !== undefined) {
        const list = [maps].flat().map(m => String(m ?? "").trim());
        while (list.length && !list.at(-1)) list.pop();
        if (list.length > MAX_ROTATION) throw new TournamentError(`The rotation can have at most ${MAX_ROTATION} games.`);
        const unknown = list.find(m => m && !MAPS.includes(m));
        if (unknown) throw new TournamentError(`Unknown map "${unknown}".`);
        if (list.some(m => !m)) throw new TournamentError("Pick a map for every game up to the last one (or leave the last ones empty).");
        fields.map_rotation = list.length ? list.join(",") : null;
    }
    if (reminderMinutes !== undefined) {
        const n = Number(reminderMinutes);
        if (!Number.isInteger(n) || n < 0 || n > 24 * 60) throw new TournamentError("The reminder must be 0-1440 minutes before the first game.");
        fields.reminder_minutes = n;
    }
    const keys = Object.keys(fields);
    if (!keys.length) return t;
    await q(null, `UPDATE tournaments SET ${keys.map(k => `${k} = ?`).join(", ")} WHERE id = ?`, [...keys.map(k => fields[k]), t.id]);
    return { ...t, ...fields };
}

// Groups of running stages whose first-game reminder is due: [{ t, stage, group, gameAt }].
// startTimes(t, stage) gives each group's first game (from the schedule).
export async function dueReminders(now, startTimes, getStructure) {
    const due = [];
    const tournaments = await q(null, "SELECT * FROM tournaments WHERE status = 'in_progress' AND reminder_minutes > 0");
    for (const t of tournaments) {
        const lead = Number(t.reminder_minutes) * 60 * 1000;
        for (const stage of (await getStructure(t.id)).filter(s => s.status === "active")) {
            const starts = await startTimes(t, stage);
            for (const group of stage.groups) {
                if (group.reminder_sent_at) continue;
                const gameAt = starts[group.group_number - 1];
                if (gameAt && now >= gameAt - lead && now < gameAt) due.push({ t, stage, group, gameAt });
            }
        }
    }
    return due;
}

export async function markReminderSent(groupId, at = Date.now()) {
    const result = await q(null, "UPDATE tournament_groups SET reminder_sent_at = ? WHERE id = ? AND reminder_sent_at IS NULL", [at, groupId]);
    return result.affectedRows > 0;
}
