import { q, withTransaction, TournamentError } from "./db.js";
import { emit } from "./events.js";
import { planStages } from "./stages.js";
import { stageStartTimes } from "./schedule.js";
import { groupLabel } from "./groupNames.js";

// Day picks. Before a stage with more than one group is drawn, its groups (one per
// match day on the schedule) are posted and every captain presses each group their
// team can play. The draw (draw.js + placement.js) then seats teams with the fewest
// days first, and on a tie whoever picked first.
//
//   First stage: staff send the picks once registration is closed. Accepted and
//   waitlisted teams pick; teams without picks, or whose days are all full, go on the
//   waitlist (check-in replacements prefer teams that can play that day).
//   Later stages: finishing a stage opens the next stage's picks for the teams that
//   played it (and VIP teams joining it). Qualifiers without picks can play any day;
//   a qualifier whose days are all full loses the place to the next best team that
//   can play a day with room.
//
// Rounds: open (captains can pick) -> closed (staff froze it) -> drawn. "cancelled"
// when the stage was reverted before its draw.

export const ROUND_LABELS = { open: "Open", closed: "Closed", drawn: "Drawn", cancelled: "Cancelled" };

export async function getRound(roundId, conn = null) {
    const [round] = await q(conn, "SELECT * FROM tournament_pick_rounds WHERE id = ?", [Number(roundId) || 0]);
    return round ?? null;
}

export async function roundForStage(tournamentId, stageOrder, conn = null) {
    const [round] = await q(conn, "SELECT * FROM tournament_pick_rounds WHERE tournament_id = ? AND stage_order = ?", [tournamentId, stageOrder]);
    return round ?? null;
}

export async function listRounds(tournamentId) {
    return q(null, "SELECT * FROM tournament_pick_rounds WHERE tournament_id = ? ORDER BY stage_order", [tournamentId]);
}

export async function requireRound(t, roundId) {
    const round = await getRound(roundId);
    if (!round || round.tournament_id !== t.id) throw new TournamentError("Those day picks don't exist.");
    return round;
}

// "Group Red" (the stage's group names), from the round alone.
export function roundGroupLabel(round, groupNumber) {
    return groupLabel({ group_count: round.group_count, name: round.stage_name }, { group_number: groupNumber });
}

// Teams that can pick in a round. First stage: accepted and waitlisted teams. Later:
// the teams that played the stage before (not disqualified or withdrawn) and VIP
// teams that bought a place in this one.
export async function eligibleTeams(round, conn = null) {
    if (round.stage_order === 1) {
        return q(conn, "SELECT * FROM tournament_teams WHERE tournament_id = ? AND status IN ('accepted', 'waitlisted') ORDER BY id", [round.tournament_id]);
    }
    return q(conn, `
        SELECT tt.* FROM tournament_teams tt
        WHERE tt.tournament_id = ? AND tt.status = 'accepted' AND (
            tt.vip_stage = ?
            OR EXISTS (
                SELECT 1 FROM tournament_group_teams gt
                JOIN tournament_groups g ON g.id = gt.group_id
                JOIN tournament_stages s ON s.id = g.stage_id
                WHERE gt.team_id = tt.id AND s.tournament_id = tt.tournament_id AND s.stage_order = ?
                  AND NOT EXISTS (SELECT 1 FROM tournament_penalties p WHERE p.team_id = tt.id AND p.group_id = g.id AND p.kind = 'dq')
            )
        )
        ORDER BY tt.id
    `, [round.tournament_id, round.stage_order, round.stage_order - 1]);
}

// Map teamId -> { picks: [groupNumber], firstAt, updatedAt } for a round.
export async function roundPicks(roundId, conn = null) {
    const teams = await q(conn, "SELECT * FROM tournament_pick_teams WHERE round_id = ?", [roundId]);
    const picks = await q(conn, "SELECT team_id, group_number FROM tournament_picks WHERE round_id = ? ORDER BY group_number", [roundId]);
    const out = new Map(teams.map(r => [r.team_id, { picks: [], firstAt: Number(r.first_picked_at), updatedAt: Number(r.updated_at) }]));
    for (const p of picks) out.get(p.team_id)?.picks.push(p.group_number);
    return out;
}

// The first stage's groups as planned from the accepted teams, or why picks can't be sent.
export async function firstStageOffer(t) {
    const [{ n }] = await q(null, "SELECT COUNT(*) AS n FROM tournament_teams WHERE tournament_id = ? AND status = 'accepted'", [t.id]);
    const plan = planStages(Number(n), Number(t.teams_per_group), Number(t.games_per_stage));
    const first = plan[0] ?? null;
    let blocker = null;
    if (t.status !== "closed") blocker = t.status === "in_progress" ? "The groups are already drawn." : "Close registration before sending day picks.";
    else if (!first) blocker = "Accept at least 2 teams first.";
    else if (first.groupCount < 2) blocker = `${first.name} is a single group, so there are no days to pick.`;
    return { accepted: Number(n), stageName: first?.name ?? null, groupCount: first?.groupCount ?? 0, blocker };
}

async function openRound(t, { stageOrder, stageName, groupCount }) {
    const roundId = await withTransaction(async conn => {
        const existing = await roundForStage(t.id, stageOrder, conn);
        if (existing) {
            await q(conn, "UPDATE tournament_pick_rounds SET stage_name = ?, group_count = ?, status = 'open', closed_at = NULL WHERE id = ?",
                [stageName, groupCount, existing.id]);
            // Picks for groups the stage no longer has go.
            await q(conn, "DELETE FROM tournament_picks WHERE round_id = ? AND group_number > ?", [existing.id, groupCount]);
            return existing.id;
        }
        const created = await q(conn, `INSERT INTO tournament_pick_rounds (tournament_id, stage_order, stage_name, group_count, status, opened_at)
            VALUES (?, ?, ?, ?, 'open', ?)`, [t.id, stageOrder, stageName, groupCount, Date.now()]);
        return created.insertId;
    });
    const round = await getRound(roundId);
    await botPicks(t, round);
    emit("picks", { tournament: t, roundId, kind: "opened" });
    return round;
}

// Staff send the first stage's day picks (again: the groups are re-planned from the
// accepted teams and picks for groups that no longer exist are dropped).
export async function openFirstStagePicks(t) {
    const offer = await firstStageOffer(t);
    if (offer.blocker) throw new TournamentError(offer.blocker);
    return openRound(t, { stageOrder: 1, stageName: offer.stageName, groupCount: offer.groupCount });
}

// After a stage finishes: the next one's picks open (draw.js).
export async function openStagePicks(t, stage) {
    return openRound(t, { stageOrder: stage.stage_order, stageName: stage.name, groupCount: stage.group_count });
}

export async function setRoundOpen(t, roundId, open) {
    const round = await requireRound(t, roundId);
    if (!["open", "closed"].includes(round.status)) throw new TournamentError("These picks are finished: the stage has been drawn.");
    await q(null, "UPDATE tournament_pick_rounds SET status = ?, closed_at = ? WHERE id = ?", [open ? "open" : "closed", open ? null : Date.now(), round.id]);
    emit("picks", { tournament: t, roundId: round.id, kind: "changed" });
}

// Inside a draw's transaction: the round is done.
export async function markRoundDrawn(conn, roundId) {
    await q(conn, "UPDATE tournament_pick_rounds SET status = 'drawn', closed_at = COALESCE(closed_at, ?) WHERE id = ?", [Date.now(), roundId]);
}

// A stage went back to waiting (revert): its picks stop; they're kept for next time.
export async function cancelRound(conn, tournamentId, stageOrder) {
    const round = await roundForStage(tournamentId, stageOrder, conn);
    if (!round) return null;
    await q(conn, "UPDATE tournament_pick_rounds SET status = 'cancelled', closed_at = ? WHERE id = ?", [Date.now(), round.id]);
    return round;
}

export async function setRoundMessage(roundId, channelId, messageId) {
    await q(null, "UPDATE tournament_pick_rounds SET channel_id = ?, message_id = ? WHERE id = ?", [channelId, messageId, roundId]);
}

export async function markReminded(roundId) {
    await q(null, "UPDATE tournament_pick_rounds SET reminded_at = ? WHERE id = ?", [Date.now(), roundId]);
}

// A captain presses a group's button: it's added to their team's days, or taken off
// again. Returns { round, team, picks, added }.
export async function togglePick(t, roundId, userId, groupNumber) {
    const number = Number(groupNumber);
    const result = await withTransaction(async conn => {
        const [round] = await q(conn, "SELECT * FROM tournament_pick_rounds WHERE id = ? AND tournament_id = ? FOR UPDATE", [Number(roundId) || 0, t.id]);
        if (!round || round.status === "cancelled") throw new TournamentError("These day picks no longer exist.");
        if (round.status !== "open") throw new TournamentError(`Picks for ${round.stage_name} are closed.`);
        if (!Number.isInteger(number) || number < 1 || number > round.group_count) throw new TournamentError("That group doesn't exist.");
        const team = (await eligibleTeams(round, conn)).find(tm => tm.captain_discord_id === userId);
        if (!team) {
            throw new TournamentError(round.stage_order === 1
                ? "Only the captain of an accepted or waitlisted team can pick days."
                : `Only the captain of a team that played the stage before ${round.stage_name} can pick days.`);
        }
        const now = Date.now();
        const removed = await q(conn, "DELETE FROM tournament_picks WHERE round_id = ? AND team_id = ? AND group_number = ?", [round.id, team.id, number]);
        if (!removed.affectedRows) await q(conn, "INSERT INTO tournament_picks (round_id, team_id, group_number) VALUES (?, ?, ?)", [round.id, team.id, number]);
        // First come, first served: the time of a team's first pick is kept.
        await q(conn, `INSERT INTO tournament_pick_teams (round_id, team_id, first_picked_at, updated_at) VALUES (?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE updated_at = VALUES(updated_at)`, [round.id, team.id, now, now]);
        const picks = (await q(conn, "SELECT group_number FROM tournament_picks WHERE round_id = ? AND team_id = ? ORDER BY group_number", [round.id, team.id]))
            .map(r => r.group_number);
        return { round, team, picks, added: !removed.affectedRows };
    });
    emit("picks", { tournament: t, roundId: result.round.id, kind: "changed" });
    return result;
}

// Test mode: bot teams pick some days by themselves (a few leave it, to test reminders).
async function botPicks(t, round) {
    const [fresh] = await q(null, "SELECT test_mode FROM tournaments WHERE id = ?", [t.id]);
    if (!fresh?.test_mode) return;
    const picked = await roundPicks(round.id);
    const bots = (await eligibleTeams(round)).filter(team => team.is_bot && !picked.get(team.id)?.picks.length);
    const now = Date.now();
    for (const [i, team] of bots.entries()) {
        if (Math.random() < 0.1) continue;
        const groups = Array.from({ length: round.group_count }, (_, g) => g + 1).filter(() => Math.random() < 0.5);
        if (!groups.length) groups.push(1 + Math.floor(Math.random() * round.group_count));
        await q(null, `INSERT INTO tournament_pick_teams (round_id, team_id, first_picked_at, updated_at) VALUES (?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE updated_at = VALUES(updated_at)`, [round.id, team.id, now + i, now + i]);
        for (const g of groups) await q(null, "INSERT IGNORE INTO tournament_picks (round_id, team_id, group_number) VALUES (?, ?, ?)", [round.id, team.id, g]);
    }
}

// The round's groups with their dates (from the schedule) and how many teams can play each.
export async function roundDays(t, round, picks) {
    const starts = await stageStartTimes(t, { name: round.stage_name, stage_order: round.stage_order });
    return Array.from({ length: round.group_count }, (_, i) => {
        const number = i + 1;
        const entries = [...picks.values()].filter(p => p.picks.includes(number));
        return {
            number,
            label: roundGroupLabel(round, number),
            startsAt: starts[i] ?? null,
            count: entries.length,
            only: entries.filter(p => p.picks.length === 1).length,
        };
    });
}

// Everything the panel and the Discord message show: days, and each eligible team
// with its picks (teams that haven't picked listed separately).
export async function getRoundView(t, round) {
    const [teams, picks] = await Promise.all([eligibleTeams(round), roundPicks(round.id)]);
    const ids = new Set(teams.map(team => team.id));
    // Only teams still able to pick count (a withdrawn team's old picks don't).
    const live = new Map([...picks].filter(([id, p]) => ids.has(id) && p.picks.length));
    const days = await roundDays(t, round, live);
    const picked = teams.filter(team => live.has(team.id))
        .map(team => ({ team, ...live.get(team.id) }))
        .sort((a, b) => a.firstAt - b.firstAt);
    const missing = teams.filter(team => !live.has(team.id));
    return { round, days, picked, missing, eligible: teams.length };
}
