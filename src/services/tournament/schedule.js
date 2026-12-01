import { DateTime } from "luxon";
import { q, TournamentError, withTransaction } from "./db.js";
import { planStages } from "./stages.js";
import { emit } from "./events.js";

// The tournament schedule shown under the information embed: sections (group stage,
// quarter finals, ...) with match days, a few info lines each ("18 teams / lobby",
// "4 matches - Erangel, Miramar ...") and a "Live streamed" flag. Each match day has
// staff slots panel admins claim for themselves: at least a host, a spectator and a
// results person, plus extra slots (more spectators, streamers) added as needed.
//
// A schedule is planned from the tournament's settings when it's created; staff then
// edit it on the panel. Every change refreshes the posted information message.

export const ROLES = { host: "Host", spectator: "Spectator", results: "Results", streamer: "Streamer" };
const PLURAL = { host: "Hosts", spectator: "Spectators", results: "Results", streamer: "Streamers" };
const REQUIRED = ["host", "spectator", "results"];
const ZONE = process.env.PANEL_TIMEZONE || "Europe/London";
const DAY_MS = 24 * 60 * 60 * 1000;

// Sections planned from the settings (one match day per lobby, like the club's tours).
export function plannedSections(t, teamCount = t.max_teams) {
    const plan = planStages(Number(teamCount), Number(t.teams_per_group), Number(t.games_per_stage));
    return plan.map((s, i) => {
        const next = plan[i + 1];
        const games = !next && Number(t.finals_games) > 0 ? Number(t.finals_games) : s.games;
        const perLobby = i === 0 ? Math.ceil(Number(teamCount) / s.groupCount) : Number(t.teams_per_group);
        const lines = [`${perLobby} teams / lobby`, `${games} matches`];
        if (next) lines.push(`Top ${s.advancePerGroup} qualify to ${next.name.toLowerCase()}`);
        return { name: s.name, lines: lines.join("\n"), live: next ? 0 : 1, days: s.groupCount };
    });
}

async function insertDay(conn, tournamentId, sectionId, position, startsAt = null) {
    const day = await q(conn, "INSERT INTO tournament_schedule_days (tournament_id, section_id, position, starts_at) VALUES (?, ?, ?, ?)",
        [tournamentId, sectionId, position, startsAt]);
    for (const role of REQUIRED) {
        await q(conn, "INSERT INTO tournament_schedule_slots (tournament_id, day_id, role) VALUES (?, ?, ?)", [tournamentId, day.insertId, role]);
    }
    return day.insertId;
}

// Replaces the tournament's schedule with one planned from its settings.
export async function buildSchedule(conn, t) {
    for (const table of ["tournament_schedule_slots", "tournament_schedule_days", "tournament_schedule_sections"]) {
        await q(conn, `DELETE FROM ${table} WHERE tournament_id = ?`, [t.id]);
    }
    let position = 0;
    for (const s of plannedSections(t)) {
        const section = await q(conn, "INSERT INTO tournament_schedule_sections (tournament_id, position, name, info_lines, live) VALUES (?, ?, ?, ?, ?)",
            [t.id, position++, s.name, s.lines, s.live]);
        for (let d = 0; d < s.days; d++) await insertDay(conn, t.id, section.insertId, d);
    }
}

export async function rebuildSchedule(t) {
    await withTransaction(conn => buildSchedule(conn, t));
    changed(t);
}

function changed(t) {
    emit("schedule", { tournament: t });
}

export async function getSchedule(t) {
    const sections = await q(null, "SELECT * FROM tournament_schedule_sections WHERE tournament_id = ? ORDER BY position, id", [t.id]);
    const days = await q(null, "SELECT * FROM tournament_schedule_days WHERE tournament_id = ? ORDER BY position, id", [t.id]);
    const slots = await q(null, "SELECT * FROM tournament_schedule_slots WHERE tournament_id = ? ORDER BY id", [t.id]);
    const roleOrder = Object.keys(ROLES);
    return sections.map(section => ({
        ...section,
        days: days.filter(d => d.section_id === section.id).map(day => ({
            ...day,
            slots: slots.filter(s => s.day_id === day.id).sort((a, b) => roleOrder.indexOf(a.role) - roleOrder.indexOf(b.role) || a.id - b.id),
        })),
    }));
}

// ---------- editing ----------

const cleanText = (value, max, label) => {
    const text = String(value ?? "").trim();
    if (text.length > max) throw new TournamentError(`${label} can be at most ${max} characters.`);
    return text;
};

async function owned(table, t, id) {
    const [row] = await q(null, `SELECT * FROM ${table} WHERE id = ? AND tournament_id = ?`, [Number(id) || 0, t.id]);
    if (!row) throw new TournamentError("That part of the schedule no longer exists.");
    return row;
}

export async function setScheduleOptions(t, { note, showStaff, imageUrl, footer }) {
    const image = cleanText(imageUrl, 500, "The banner link");
    if (image && !/^https:\/\/\S+$/i.test(image)) throw new TournamentError("The banner must be an https:// image link.");
    await q(null, "UPDATE tournaments SET schedule_note = ?, schedule_show_staff = ?, schedule_image_url = ?, schedule_footer = ? WHERE id = ?",
        [cleanText(note, 200, "The note") || null, showStaff ? 1 : 0, image || null, cleanText(footer, 100, "The footer") || null, t.id]);
    changed(t);
}

export async function addSection(t, name) {
    const clean = cleanText(name, 60, "The name");
    if (!clean) throw new TournamentError("Give the section a name, e.g. Quarter finals.");
    const [{ next }] = await q(null, "SELECT COALESCE(MAX(position), -1) + 1 AS next FROM tournament_schedule_sections WHERE tournament_id = ?", [t.id]);
    const id = await withTransaction(async conn => {
        const section = await q(conn, "INSERT INTO tournament_schedule_sections (tournament_id, position, name, info_lines, live) VALUES (?, ?, ?, '', 0)", [t.id, next, clean]);
        await insertDay(conn, t.id, section.insertId, 0);
        return section.insertId;
    });
    changed(t);
    return id;
}

export async function updateSection(t, sectionId, { name, lines, live }) {
    const section = await owned("tournament_schedule_sections", t, sectionId);
    const clean = cleanText(name, 60, "The name");
    if (!clean) throw new TournamentError("The section needs a name.");
    await q(null, "UPDATE tournament_schedule_sections SET name = ?, info_lines = ?, live = ? WHERE id = ?",
        [clean, cleanText(lines, 600, "The info lines"), live ? 1 : 0, section.id]);
    changed(t);
}

export async function deleteSection(t, sectionId) {
    const section = await owned("tournament_schedule_sections", t, sectionId);
    await withTransaction(async conn => {
        await q(conn, "DELETE s FROM tournament_schedule_slots s JOIN tournament_schedule_days d ON d.id = s.day_id WHERE d.section_id = ?", [section.id]);
        await q(conn, "DELETE FROM tournament_schedule_days WHERE section_id = ?", [section.id]);
        await q(conn, "DELETE FROM tournament_schedule_sections WHERE id = ?", [section.id]);
    });
    changed(t);
}

export async function addDay(t, sectionId) {
    const section = await owned("tournament_schedule_sections", t, sectionId);
    const [last] = await q(null, "SELECT position, starts_at FROM tournament_schedule_days WHERE section_id = ? ORDER BY position DESC, id DESC LIMIT 1", [section.id]);
    // The day after the section's last one, at the same time.
    await withTransaction(conn => insertDay(conn, t.id, section.id, (last?.position ?? -1) + 1, last?.starts_at ? Number(last.starts_at) + DAY_MS : null));
    changed(t);
}

export async function updateDay(t, dayId, { startsAt, label }) {
    const day = await owned("tournament_schedule_days", t, dayId);
    await q(null, "UPDATE tournament_schedule_days SET starts_at = ?, label = ? WHERE id = ?", [startsAt ?? null, cleanText(label, 100, "The label") || null, day.id]);
    changed(t);
}

export async function deleteDay(t, dayId) {
    const day = await owned("tournament_schedule_days", t, dayId);
    await q(null, "DELETE FROM tournament_schedule_slots WHERE day_id = ?", [day.id]);
    await q(null, "DELETE FROM tournament_schedule_days WHERE id = ?", [day.id]);
    changed(t);
}

// Dates every match day, one a day in schedule order from the first, all at the same time.
export async function fillDates(t, firstStartsAt) {
    if (!firstStartsAt) throw new TournamentError("Pick the date and time of the first match day.");
    const first = DateTime.fromMillis(Number(firstStartsAt), { zone: ZONE });
    let n = 0;
    for (const section of await getSchedule(t)) {
        for (const day of section.days) {
            await q(null, "UPDATE tournament_schedule_days SET starts_at = ? WHERE id = ?", [first.plus({ days: n++ }).toMillis(), day.id]);
        }
    }
    changed(t);
    return n;
}

// Dates one stage: its match days in order from the first, `everyDays` apart, all at
// the same time (e.g. a group stage played one group a day over five days).
export async function fillSectionDates(t, sectionId, firstStartsAt, everyDays = 1) {
    const section = await owned("tournament_schedule_sections", t, sectionId);
    if (!firstStartsAt) throw new TournamentError("Pick the date and time of the stage's first match day.");
    const gap = Number(everyDays);
    if (!Number.isInteger(gap) || gap < 0 || gap > 14) throw new TournamentError("Days between match days must be 0 to 14.");
    const first = DateTime.fromMillis(Number(firstStartsAt), { zone: ZONE });
    const days = await q(null, "SELECT id FROM tournament_schedule_days WHERE section_id = ? ORDER BY position, id", [section.id]);
    for (const [i, day] of days.entries()) {
        await q(null, "UPDATE tournament_schedule_days SET starts_at = ? WHERE id = ?", [first.plus({ days: i * gap }).toMillis(), day.id]);
    }
    changed(t);
    return days.length;
}

// Setup progress for the overview checklist: every stage has match days and every day a date.
export async function scheduleProgress(t) {
    const [row] = await q(null, "SELECT COUNT(*) AS days, SUM(starts_at IS NULL) AS undated FROM tournament_schedule_days WHERE tournament_id = ?", [t.id]);
    return { days: Number(row.days), undated: Number(row.undated ?? 0) };
}

// ---------- staff slots ----------

export async function addSlot(t, dayId, role) {
    if (!ROLES[role]) throw new TournamentError("Unknown role.");
    const day = await owned("tournament_schedule_days", t, dayId);
    const [{ count }] = await q(null, "SELECT COUNT(*) AS count FROM tournament_schedule_slots WHERE day_id = ?", [day.id]);
    if (count >= 20) throw new TournamentError("That day already has 20 staff slots.");
    await q(null, "INSERT INTO tournament_schedule_slots (tournament_id, day_id, role) VALUES (?, ?, ?)", [t.id, day.id, role]);
    changed(t);
}

// Removes an empty slot; every day keeps at least one host, spectator and results slot.
export async function removeSlot(t, slotId) {
    const slot = await owned("tournament_schedule_slots", t, slotId);
    if (slot.user_id) throw new TournamentError("Someone has claimed that slot. Release it first.");
    if (REQUIRED.includes(slot.role)) {
        const [{ count }] = await q(null, "SELECT COUNT(*) AS count FROM tournament_schedule_slots WHERE day_id = ? AND role = ?", [slot.day_id, slot.role]);
        if (count <= 1) throw new TournamentError(`Every match day needs a ${ROLES[slot.role].toLowerCase()} slot.`);
    }
    await q(null, "DELETE FROM tournament_schedule_slots WHERE id = ?", [slot.id]);
    changed(t);
}

// Claims an open slot for userId. Returns { role, day } for the log.
export async function claimSlot(t, slotId, userId) {
    const slot = await owned("tournament_schedule_slots", t, slotId);
    const [taken] = await q(null, "SELECT id FROM tournament_schedule_slots WHERE day_id = ? AND role = ? AND user_id = ?", [slot.day_id, slot.role, userId]);
    if (taken) throw new TournamentError(`You're already a ${ROLES[slot.role].toLowerCase()} on that day.`);
    const result = await q(null, "UPDATE tournament_schedule_slots SET user_id = ?, claimed_at = ? WHERE id = ? AND user_id IS NULL", [userId, Date.now(), slot.id]);
    if (!result.affectedRows) throw new TournamentError("Someone else has just claimed that slot.");
    changed(t);
    return { role: ROLES[slot.role], day: await dayName(slot.day_id) };
}

// Frees a claimed slot. Returns { role, day, userId } for the log. Without
// mayReleaseOthers, only the person on the slot (actorId) can leave it.
export async function releaseSlot(t, slotId, { actorId = null, mayReleaseOthers = true } = {}) {
    const slot = await owned("tournament_schedule_slots", t, slotId);
    if (!slot.user_id) throw new TournamentError("That slot is already open.");
    if (!mayReleaseOthers && slot.user_id !== actorId) throw new TournamentError("You can only leave your own slots.");
    await q(null, "UPDATE tournament_schedule_slots SET user_id = NULL, claimed_at = NULL WHERE id = ?", [slot.id]);
    changed(t);
    return { role: ROLES[slot.role], day: await dayName(slot.day_id), userId: slot.user_id };
}

async function dayName(dayId) {
    const [day] = await q(null, `
        SELECT d.starts_at, d.position, s.name FROM tournament_schedule_days d JOIN tournament_schedule_sections s ON s.id = d.section_id WHERE d.id = ?
    `, [dayId]);
    if (!day) return "a match day";
    return day.starts_at ? `${day.name} · ${formatDay(day.starts_at)}` : `${day.name} · day ${day.position + 1}`;
}

// "Monday 9.3", like the club's schedules.
export function formatDay(ms) {
    return DateTime.fromMillis(Number(ms), { zone: ZONE }).toFormat("cccc d.L");
}

// ---------- the public embed ----------

// Description for the schedule embed, or null when there's nothing to show.
export function scheduleText(t, sections) {
    if (!sections.length) return null;
    const out = [];
    for (const section of sections) {
        out.push(`__**${section.name.toUpperCase()}**__`);
        let labels = [];
        section.days.forEach((day, i) => {
            const when = day.starts_at ? `**${formatDay(day.starts_at)}** · <t:${Math.floor(Number(day.starts_at) / 1000)}:t>` : `**Day ${i + 1}**`;
            // Lobbies on the same night share a line: "A and B **Sunday 15.3**".
            const prev = section.days[i - 1];
            if (!t.schedule_show_staff && day.starts_at && Number(prev?.starts_at) === Number(day.starts_at)) {
                labels.push(day.label || "lobby");
                const names = labels.length > 2 ? `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}` : labels.join(" and ");
                out[out.length - 1] = `${names} ${when}`;
                return;
            }
            labels = [day.label || "lobby"];
            out.push(`${day.label ? `${day.label} ` : ""}${when}`);
            if (t.schedule_show_staff) {
                const staff = Object.keys(ROLES).map(role => {
                    const people = day.slots.filter(s => s.role === role && s.user_id).map(s => `<@${s.user_id}>`);
                    return people.length ? `${people.length > 1 ? PLURAL[role] : ROLES[role]}: ${people.join(", ")}` : null;
                }).filter(Boolean);
                if (staff.length) out.push(`-# ${staff.join(" · ")}`);
            }
        });
        for (const line of String(section.info_lines ?? "").split("\n").map(l => l.trim()).filter(Boolean)) out.push(`*${line}*`);
        if (section.live) out.push("🔴 **Live streamed**");
        out.push("");
    }
    if (t.schedule_note) out.push(`ℹ️ **${t.schedule_note}**`);
    const text = out.join("\n").trim();
    return text.length > 4096 ? `${text.slice(0, 4090)}\n…` : text;
}
