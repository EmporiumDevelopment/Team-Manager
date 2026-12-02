import { q, placeholders, TournamentError } from "./db.js";
import { emit } from "./events.js";

// Penalties staff give a team in a group (from the group's results page):
//   points  take points off the team's total
//   game    no points for one game (e.g. using self revive)
//   dq      disqualified: always last in the group and never qualifies (kick / ban for
//           the rest of the tournament / no recordings)
// Standings recalculate straight away (see scoring.js computeStandings).

export const PENALTY_KINDS = {
    points: "Point deduction",
    game: "No points for a game",
    dq: "Disqualified",
};

// From the penalties in the club's tournament rules (presets.js).
export const PENALTY_PRESETS = [
    { reason: "Less than the required tagged players", kind: "dq" },
    { reason: "Less than 3 players", kind: "dq" },
    { reason: "Used self revive", kind: "game" },
    { reason: "Late unconfirmation", kind: "dq" },
    { reason: "Missed a game", kind: "dq" },
    { reason: "No recordings", kind: "dq" },
];

// Penalties for these groups.
export async function penaltiesFor(groupIds) {
    if (!groupIds.length) return [];
    return q(null, `SELECT * FROM tournament_penalties WHERE group_id IN (${placeholders(groupIds)}) ORDER BY id`, groupIds);
}

async function groupInfo(t, groupId) {
    const [group] = await q(null, `
        SELECT g.id, g.stage_id, s.status AS stage_status, s.games FROM tournament_groups g
        JOIN tournament_stages s ON s.id = g.stage_id
        WHERE g.id = ? AND g.tournament_id = ?
    `, [Number(groupId) || 0, t.id]);
    if (!group) throw new TournamentError("Group not found.");
    if (group.stage_status !== "active") throw new TournamentError("Penalties can only be changed while the stage is running.");
    return group;
}

// input: { teamId, kind, points, game, reason }
export async function addPenalty(t, groupId, input, actorId) {
    const group = await groupInfo(t, groupId);
    const teamId = Number(input.teamId) || 0;
    const [member] = await q(null, "SELECT team_id FROM tournament_group_teams WHERE group_id = ? AND team_id = ?", [group.id, teamId]);
    if (!member) throw new TournamentError("Pick a team in this group.");
    const kind = String(input.kind ?? "");
    if (!PENALTY_KINDS[kind]) throw new TournamentError("Pick what the penalty does.");
    const reason = String(input.reason ?? "").trim();
    if (!reason || reason.length > 200) throw new TournamentError("Give a reason (up to 200 characters).");
    let points = 0, game = null;
    if (kind === "points") {
        points = Number(input.points);
        if (!Number.isInteger(points) || points < 1 || points > 500) throw new TournamentError("Points to take off must be a whole number from 1 to 500.");
    }
    if (kind === "game") {
        game = Number(input.game);
        if (!Number.isInteger(game) || game < 1 || game > group.games) throw new TournamentError(`Game must be 1-${group.games}.`);
    }
    if (kind === "dq") {
        const [already] = await q(null, "SELECT id FROM tournament_penalties WHERE group_id = ? AND team_id = ? AND kind = 'dq'", [group.id, teamId]);
        if (already) throw new TournamentError("That team is already disqualified.");
    }
    await q(null, `
        INSERT INTO tournament_penalties (tournament_id, stage_id, group_id, team_id, kind, points, game_number, reason, created_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [t.id, group.stage_id, group.id, teamId, kind, points, game, reason, actorId ?? null, Date.now()]);
    emit("results", { tournament: t, stageId: group.stage_id });
    return { kind, points, game_number: game, reason, teamId };
}

export async function removePenalty(t, penaltyId) {
    const [penalty] = await q(null, "SELECT * FROM tournament_penalties WHERE id = ? AND tournament_id = ?", [Number(penaltyId) || 0, t.id]);
    if (!penalty) throw new TournamentError("That penalty was already removed.");
    await groupInfo(t, penalty.group_id);
    await q(null, "DELETE FROM tournament_penalties WHERE id = ?", [penalty.id]);
    emit("results", { tournament: t, stageId: penalty.stage_id });
    return penalty;
}

// "-5 pts", "no points for game 2", "disqualified"
export function penaltyLabel(p) {
    if (p.kind === "points") return `-${p.points} pts`;
    if (p.kind === "game") return `no points for game ${p.game_number}`;
    return "disqualified";
}
