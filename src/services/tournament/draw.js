import { q, placeholders, withTransaction, TournamentError } from "./db.js";
import { planStages, splitIntoGroups } from "./stages.js";
import { computeStandings, scoringFor, selectQualifiers } from "./scoring.js";
import { emit } from "./events.js";

// Group draws and stage progression. Drawing plans every stage from the number of
// accepted teams (see stages.js), fills the first stage's groups at random and starts
// the tournament. Until a result is entered the draw can be redone. Advancing a stage
// takes the qualifiers from the standings and draws them into the next stage's groups.

// What a draw would produce right now, and why it can't happen (blocker) if it can't.
export async function previewDraw(t, conn = null) {
    const accepted = await q(conn, "SELECT id FROM tournament_teams WHERE tournament_id = ? AND status = 'accepted'", [t.id]);
    const ids = accepted.map(r => r.id);
    const [{ n: results }] = await q(conn, `
        SELECT COUNT(*) AS n FROM tournament_results r JOIN tournament_groups g ON g.id = r.group_id WHERE g.tournament_id = ?
    `, [t.id]);
    const needed = Math.max(2, t.min_teams);

    let blocker = null;
    if (t.status === "in_progress" && Number(results)) blocker = "Results have been entered, so the draw is locked.";
    else if (!["closed", "in_progress"].includes(t.status)) blocker = "Close registration before drawing groups.";
    else if (ids.length < needed) blocker = `Need at least ${needed} accepted teams (have ${ids.length}).`;

    return { ids, teamCount: ids.length, plan: planStages(ids.length, t.teams_per_group, t.games_per_stage), blocker, isRedraw: t.status === "in_progress" };
}

async function insertGroups(conn, tournamentId, stageId, teamGroups) {
    for (const [i, teamIds] of teamGroups.entries()) {
        const group = await q(conn, `
            INSERT INTO tournament_groups (stage_id, tournament_id, group_number) VALUES (?, ?, ?)
        `, [stageId, tournamentId, i + 1]);
        for (const teamId of teamIds) {
            await q(conn, "INSERT INTO tournament_group_teams (group_id, team_id) VALUES (?, ?)", [group.insertId, teamId]);
        }
    }
}

async function clearStructure(conn, tournamentId) {
    const groups = await q(conn, "SELECT id FROM tournament_groups WHERE tournament_id = ?", [tournamentId]);
    if (groups.length) {
        const ids = groups.map(g => g.id);
        await q(conn, `DELETE FROM tournament_group_teams WHERE group_id IN (${placeholders(ids)})`, ids);
        await q(conn, `DELETE FROM tournament_results WHERE group_id IN (${placeholders(ids)})`, ids);
    }
    await q(conn, "DELETE FROM tournament_groups WHERE tournament_id = ?", [tournamentId]);
    await q(conn, "DELETE FROM tournament_stages WHERE tournament_id = ?", [tournamentId]);
}

// Draws (or redraws, while no results exist) every stage plan and the first stage's groups.
export async function drawGroups(tournament) {
    await withTransaction(async conn => {
        const [t] = await q(conn, "SELECT * FROM tournaments WHERE id = ? FOR UPDATE", [tournament.id]);
        const preview = await previewDraw(t, conn);
        if (preview.blocker) throw new TournamentError(preview.blocker);

        await clearStructure(conn, t.id);
        for (const [i, stage] of preview.plan.entries()) {
            const inserted = await q(conn, `
                INSERT INTO tournament_stages (tournament_id, stage_order, name, group_count, advance_per_group, wildcards, games, status)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            `, [t.id, i + 1, stage.name, stage.groupCount, stage.advancePerGroup, stage.wildcards, stage.games, i === 0 ? "active" : "pending"]);
            if (i === 0) await insertGroups(conn, t.id, inserted.insertId, splitIntoGroups(preview.ids, stage.groupCount));
        }
        await q(conn, "UPDATE tournaments SET status = 'in_progress' WHERE id = ?", [t.id]);
    });
    emit("changed", { tournament: { ...tournament, status: "in_progress" } });
}

// Stages with their groups and team IDs, in order.
export async function getStructure(tournamentId) {
    const stages = await q(null, "SELECT * FROM tournament_stages WHERE tournament_id = ? ORDER BY stage_order", [tournamentId]);
    const groups = await q(null, "SELECT * FROM tournament_groups WHERE tournament_id = ? ORDER BY group_number", [tournamentId]);
    const groupIds = groups.map(g => g.id);
    const members = groupIds.length
        ? await q(null, `SELECT * FROM tournament_group_teams WHERE group_id IN (${placeholders(groupIds)})`, groupIds)
        : [];
    for (const g of groups) g.teamIds = members.filter(m => m.group_id === g.id).map(m => m.team_id);
    for (const s of stages) s.groups = groups.filter(g => g.stage_id === s.id);
    return stages;
}

// Changes how many games a stage plays. Can't drop below a game that already has results.
export async function setStageGames(tournament, stageId, games) {
    const n = Number(games);
    if (!Number.isInteger(n) || n < 1 || n > 20) throw new TournamentError("Games must be a whole number from 1 to 20.");
    const [stage] = await q(null, "SELECT * FROM tournament_stages WHERE id = ? AND tournament_id = ?", [Number(stageId) || 0, tournament.id]);
    if (!stage) throw new TournamentError("Stage not found.");
    if (stage.status === "completed") throw new TournamentError("This stage is finished.");
    const [{ played }] = await q(null, `
        SELECT COALESCE(MAX(r.game_number), 0) AS played FROM tournament_results r
        JOIN tournament_groups g ON g.id = r.group_id WHERE g.stage_id = ?
    `, [stage.id]);
    if (n < Number(played)) throw new TournamentError(`Game ${played} already has results, so this stage needs at least ${played} games.`);
    await q(null, "UPDATE tournament_stages SET games = ? WHERE id = ?", [n, stage.id]);
    emit("results", { tournament, stageId: stage.id });
}

// Groups that still have empty team/game cells.
export function missingResults(stage, results) {
    return stage.groups.map(g => {
        const filled = results.filter(r => r.group_id === g.id).length;
        return { groupNumber: g.group_number, missing: g.teamIds.length * stage.games - filled };
    }).filter(m => m.missing > 0);
}

// Finishes the active stage: its qualifiers are drawn into the next stage, or the
// tournament completes after the last one. Returns the next stage (or null).
export async function advanceStage(tournament, stageId) {
    const stages = await getStructure(tournament.id);
    const index = stages.findIndex(s => s.id === Number(stageId));
    const stage = stages[index];
    if (!stage) throw new TournamentError("Stage not found.");
    if (stage.status !== "active") throw new TournamentError("Only the active stage can be finished.");

    const groupIds = stage.groups.map(g => g.id);
    const results = groupIds.length
        ? await q(null, `SELECT * FROM tournament_results WHERE group_id IN (${placeholders(groupIds)})`, groupIds)
        : [];
    const missing = missingResults(stage, results);
    if (missing.length) {
        throw new TournamentError(`Enter every result first: ${missing.map(m => `group ${m.groupNumber} is missing ${m.missing}`).join(", ")}.`);
    }

    const next = stages[index + 1];
    await withTransaction(async conn => {
        await q(conn, "UPDATE tournament_stages SET status = 'completed' WHERE id = ?", [stage.id]);
        if (!next) {
            await q(conn, "UPDATE tournaments SET status = 'completed' WHERE id = ?", [tournament.id]);
            return;
        }
        const standings = stage.groups.map(g => computeStandings(g.teamIds, results.filter(r => r.group_id === g.id), scoringFor(tournament)));
        const qualifiers = selectQualifiers(standings, stage.advance_per_group, stage.wildcards);
        await insertGroups(conn, tournament.id, next.id, splitIntoGroups(qualifiers, next.group_count));
        await q(conn, "UPDATE tournament_stages SET status = 'active' WHERE id = ?", [next.id]);
    });
    emit("changed", { tournament: { ...tournament, status: next ? tournament.status : "completed" } });
    return next ?? null;
}
