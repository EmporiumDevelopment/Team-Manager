import crypto from "crypto";
import { q, placeholders, withTransaction, TournamentError } from "./db.js";
import { emit } from "./events.js";
import { getStructure } from "./draw.js";
import { shuffle } from "./stages.js";
import { getCheckInState, setCheckedIn } from "./checkin.js";
import { saveGroupResults } from "./results.js";

// Test mode, for rehearsing a full tournament with only a few real people: generated
// bot teams fill the slots, bot captains can check in (or miss) on command, and
// results can be filled with random scores. Bot teams never get DMs, captain roles or
// group roles (their captain IDs aren't real Discord accounts).

const FIRST = ["Phantom", "Night", "Red", "Iron", "Ghost", "Silent", "Apex", "Dark", "Neon", "Shadow", "Blaze", "Frost", "Rogue", "Titan", "Echo",
    "Lunar", "Crimson", "Storm", "Venom", "Onyx", "Toxic", "Savage", "Royal", "Golden", "Cyber", "Atomic", "Wild", "Lethal", "Rapid", "Elite"];
const SECOND = ["Wolves", "Owls", "Vipers", "Squad", "Unit", "Hunters", "Matter", "Tigers", "Fox", "Gaming", "Esports", "Wave", "Force", "Pack",
    "Tide", "Riders", "Hydra", "Reapers", "Kings", "Legion", "Raptors", "Falcons", "Sharks", "Ravens", "Ninjas", "Dragons", "Spartans", "Bandits"];
const PLAYERS = ["Ace", "Blitz", "Cobra", "Drift", "Ember", "Flick", "Ghost", "Hex", "Ion", "Jinx", "Kilo", "Lynx", "Mako", "Nova", "Onyx", "Pulse", "Quill", "Rift", "Snipe", "Tank"];

const pick = list => list[crypto.randomInt(list.length)];
export const BOT_CAPTAIN_PREFIX = "bot-";
export const isBotCaptain = id => String(id ?? "").startsWith(BOT_CAPTAIN_PREFIX);

function requireTestMode(t) {
    if (!t.test_mode) throw new TournamentError("This only works in test mode tournaments.");
}

// Adds `count` bot teams: accepted while there are slots, waitlisted after that.
export async function addBotTeams(t, count) {
    requireTestMode(t);
    const n = Number(count);
    if (!Number.isInteger(n) || n < 1 || n > 256) throw new TournamentError("Add between 1 and 256 bot teams at a time.");
    if (!["draft", "registration", "closed"].includes(t.status)) throw new TournamentError("Bot teams can only be added before the groups are drawn.");

    const added = await withTransaction(async conn => {
        const [locked] = await q(conn, "SELECT * FROM tournaments WHERE id = ? FOR UPDATE", [t.id]);
        const taken = new Set((await q(conn, "SELECT name FROM tournament_teams WHERE tournament_id = ?", [t.id])).map(r => r.name.toLowerCase()));
        const [{ n: accepted }] = await q(conn, "SELECT COUNT(*) AS n FROM tournament_teams WHERE tournament_id = ? AND status = 'accepted'", [t.id]);
        let slots = locked.max_teams - Number(accepted);
        const ids = [];
        for (let i = 0; i < n; i++) {
            let name;
            for (let tries = 0; tries < 50 && (!name || taken.has(name.toLowerCase())); tries++) name = `${pick(FIRST)} ${pick(SECOND)}`;
            if (taken.has(name.toLowerCase())) name = `${name} ${crypto.randomInt(100, 999)}`;
            taken.add(name.toLowerCase());
            const tag = name.split(" ").map(w => w[0]).join("").toUpperCase() + crypto.randomInt(10, 99);
            const captain = `${BOT_CAPTAIN_PREFIX}${crypto.randomBytes(6).toString("hex")}`;
            const status = slots > 0 ? "accepted" : "waitlisted";
            if (slots > 0) slots--;
            const team = await q(conn, `
                INSERT INTO tournament_teams (tournament_id, name, tag, captain_discord_id, registered_by, status, is_bot, check_level, check_emulator, check_ingame_ban, queued_at, reviewed_by, reviewed_at)
                VALUES (?, ?, ?, ?, ?, ?, 1, 1, 1, 1, NOW(), 'test-mode', NOW())
            `, [t.id, name, tag, captain, captain, status]);
            const size = 4 + crypto.randomInt(3); // 4-6 players
            for (let slot = 1; slot <= size; slot++) {
                const ign = slot <= 3 ? `${tag}丶${pick(PLAYERS)}${slot}` : `${pick(PLAYERS)}${crypto.randomInt(10, 99)}`;
                await q(conn, "INSERT INTO tournament_players (team_id, tournament_id, slot, ign, game_id, discord_id) VALUES (?, ?, ?, ?, ?, NULL)",
                    [team.insertId, t.id, slot, ign, String(9000000000 + crypto.randomInt(999999999))]);
            }
            ids.push({ id: team.insertId, status });
        }
        return ids;
    });
    emit("changed", { tournament: t });
    return { accepted: added.filter(a => a.status === "accepted").length, waitlisted: added.filter(a => a.status === "waitlisted").length };
}

// Removes every bot team that isn't in a drawn group yet.
export async function removeBotTeams(t) {
    requireTestMode(t);
    if (!["draft", "registration", "closed"].includes(t.status)) throw new TournamentError("Bot teams can only be removed before the groups are drawn.");
    const bots = await q(null, "SELECT id FROM tournament_teams WHERE tournament_id = ? AND is_bot = 1", [t.id]);
    if (!bots.length) return 0;
    const ids = bots.map(b => b.id);
    await withTransaction(async conn => {
        await q(conn, `DELETE FROM tournament_players WHERE team_id IN (${placeholders(ids)})`, ids);
        await q(conn, `DELETE FROM tournament_roster_requests WHERE team_id IN (${placeholders(ids)})`, ids);
        await q(conn, `DELETE FROM tournament_teams WHERE id IN (${placeholders(ids)})`, ids);
    });
    emit("changed", { tournament: t });
    return ids.length;
}

async function botIds(t) {
    const rows = await q(null, "SELECT id FROM tournament_teams WHERE tournament_id = ? AND is_bot = 1", [t.id]);
    return new Set(rows.map(r => r.id));
}

export async function setBotCheckInPercent(t, percent) {
    requireTestMode(t);
    const p = Number(percent);
    if (!Number.isInteger(p) || p < 0 || p > 100) throw new TournamentError("Percentage must be a whole number from 0 to 100.");
    await q(null, "UPDATE tournaments SET bot_checkin_percent = ? WHERE id = ?", [p, t.id]);
}

// Bot teams still waiting in a stage's check-in: `percent` of them check in now.
export async function botsCheckIn(t, stageId, percent) {
    requireTestMode(t);
    const p = Number(percent);
    if (!Number.isFinite(p) || p < 0 || p > 100) throw new TournamentError("Percentage must be 0-100.");
    const state = await getCheckInState(t, stageId);
    if (state.stage.checkin_status !== "open") throw new TournamentError("Send check-in for this stage first.");
    const bots = await botIds(t);
    const waiting = state.groups.flatMap(g => g.entries).filter(e => e.state === "waiting" && bots.has(e.team.id));
    const chosen = waiting.filter(() => crypto.randomInt(100) < p);
    for (const entry of chosen) await setCheckedIn(t, stageId, entry.team.id, true, "test-mode");
    return { checkedIn: chosen.length, stillWaiting: waiting.length - chosen.length };
}

// Bot teams that haven't checked in miss their deadline right now, so the scheduler
// removes them (and pulls in replacements) on its next run, within 30 seconds.
export async function botsMissCheckIn(t, stageId) {
    requireTestMode(t);
    const bots = [...await botIds(t)];
    if (!bots.length) return 0;
    const result = await q(null, `
        UPDATE tournament_checkins SET deadline = ? WHERE stage_id = ? AND checked_in_at IS NULL AND team_id IN (${placeholders(bots)})
    `, [Date.now() - 1000, Number(stageId) || 0, ...bots]);
    emit("checkin", { tournament: t, stageId: Number(stageId), kind: "changed" });
    return result.affectedRows;
}

// Random placements and kills for every game of every group in the stage (real teams
// included), keeping anything already entered.
export async function fillRandomResults(t, stageId) {
    requireTestMode(t);
    const stage = (await getStructure(t.id)).find(s => s.id === Number(stageId));
    if (!stage) throw new TournamentError("Stage not found.");
    if (stage.status !== "active") throw new TournamentError("Results can only be entered for the stage that's running.");
    let filled = 0;
    for (const group of stage.groups) {
        const existing = await q(null, "SELECT * FROM tournament_results WHERE group_id = ?", [group.id]);
        const cells = existing.map(r => ({ teamId: r.team_id, game: r.game_number, placement: r.placement, kills: r.kills }));
        for (let game = 1; game <= stage.games; game++) {
            if (existing.some(r => r.game_number === game)) continue;
            shuffle(group.teamIds).forEach((teamId, i) => cells.push({ teamId, game, placement: i + 1, kills: Math.max(0, 8 - i + crypto.randomInt(-2, 4)) }));
            filled++;
        }
        await saveGroupResults(t, group.id, cells);
    }
    return filled;
}
