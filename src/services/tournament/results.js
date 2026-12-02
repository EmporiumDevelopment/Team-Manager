import { q, placeholders, withTransaction, TournamentError } from "./db.js";
import { computeStandings, scoringFor } from "./scoring.js";
import { getStructure } from "./draw.js";
import { emit } from "./events.js";
import { penaltiesFor } from "./penalties.js";

// Results entry and standings. Each stage has a visibility: private (admins only),
// pending (ready, waiting to be published) or public (posted to Discord).

export const VISIBILITY_LABELS = { private: "Private", pending: "Waiting for publish", public: "Public" };

async function teamsById(tournamentId) {
    const rows = await q(null, "SELECT id, name, tag, logo_url FROM tournament_teams WHERE tournament_id = ?", [tournamentId]);
    return new Map(rows.map(r => [r.id, r]));
}

// One group with its stage, teams, raw results and standings.
export async function getGroupDetail(tournament, groupId) {
    const stages = await getStructure(tournament.id);
    for (const stage of stages) {
        const group = stage.groups.find(g => g.id === Number(groupId));
        if (!group) continue;
        const results = await q(null, "SELECT * FROM tournament_results WHERE group_id = ?", [group.id]);
        const teams = await teamsById(tournament.id);
        const penalties = await penaltiesFor([group.id]);
        const standings = computeStandings(group.teamIds, results, scoringFor(tournament), penalties).map(row => ({ ...row, team: teams.get(row.teamId) }));
        return { stage, group, results, standings, penalties, teams: group.teamIds.map(id => teams.get(id)) };
    }
    throw new TournamentError("Group not found.");
}

// cells: [{ teamId, game, placement, kills }]; a blank placement clears that cell.
// Replaces the whole group's results in one go.
export async function saveGroupResults(tournament, groupId, cells) {
    const { stage, group } = await getGroupDetail(tournament, groupId);
    if (stage.status !== "active") throw new TournamentError("Results can only be entered for the active stage.");

    const teamIds = new Set(group.teamIds);
    const rows = [];
    const usedPlacements = new Set();
    for (const cell of cells) {
        if (cell.placement === null || cell.placement === undefined || cell.placement === "") continue;
        const teamId = Number(cell.teamId), game = Number(cell.game);
        const placement = Number(cell.placement), kills = Number(cell.kills || 0);
        if (!teamIds.has(teamId)) throw new TournamentError("A result was entered for a team that isn't in this group.");
        if (!Number.isInteger(game) || game < 1 || game > stage.games) throw new TournamentError(`Game must be 1-${stage.games}.`);
        if (!Number.isInteger(placement) || placement < 1 || placement > group.teamIds.length) {
            throw new TournamentError(`Game ${game}: placement must be 1-${group.teamIds.length}.`);
        }
        if (!Number.isInteger(kills) || kills < 0 || kills > 99) throw new TournamentError(`Game ${game}: kills must be 0-99.`);
        const key = `${game}:${placement}`;
        if (usedPlacements.has(key)) throw new TournamentError(`Game ${game}: two teams are placed #${placement}.`);
        usedPlacements.add(key);
        rows.push([group.id, teamId, game, placement, kills]);
    }

    await withTransaction(async conn => {
        await q(conn, "DELETE FROM tournament_results WHERE group_id = ?", [group.id]);
        for (const row of rows) {
            await q(conn, "INSERT INTO tournament_results (group_id, team_id, game_number, placement, kills) VALUES (?, ?, ?, ?, ?)", row);
        }
    });
    emit("results", { tournament, stageId: stage.id });
}

export async function setVisibility(tournament, stageId, visibility) {
    if (!VISIBILITY_LABELS[visibility]) throw new TournamentError("Unknown visibility.");
    const result = await q(null, "UPDATE tournament_stages SET results_visibility = ? WHERE id = ? AND tournament_id = ?", [visibility, Number(stageId) || 0, tournament.id]);
    if (!result.affectedRows) throw new TournamentError("Stage not found.");
    emit("results", { tournament, stageId: Number(stageId) });
}

// Every group of a stage with standings and team names (for the panel and Discord).
export async function getStageStandings(tournament, stageId) {
    const stages = await getStructure(tournament.id);
    const stage = stages.find(s => s.id === Number(stageId));
    if (!stage) throw new TournamentError("Stage not found.");
    const groupIds = stage.groups.map(g => g.id);
    const results = groupIds.length ? await q(null, `SELECT * FROM tournament_results WHERE group_id IN (${placeholders(groupIds)})`, groupIds) : [];
    const teams = await teamsById(tournament.id);
    const penalties = await penaltiesFor(groupIds);
    stage.groups = stage.groups.map(g => ({
        ...g,
        resultCount: results.filter(r => r.group_id === g.id).length,
        standings: computeStandings(g.teamIds, results.filter(r => r.group_id === g.id), scoringFor(tournament), penalties.filter(p => p.group_id === g.id))
            .map(row => ({ ...row, team: teams.get(row.teamId) })),
    }));
    return stage;
}

export async function setGroupMessage(groupId, messageId) {
    await q(null, "UPDATE tournament_groups SET results_message_id = ? WHERE id = ?", [messageId, groupId]);
}
