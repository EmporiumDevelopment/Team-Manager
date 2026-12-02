import { q, placeholders, withTransaction, TournamentError } from "./db.js";
import { planStages, splitIntoGroups } from "./stages.js";
import { compareRows, computeStandings, scoringFor, selectQualifiers } from "./scoring.js";
import { emit } from "./events.js";
import { penaltiesFor } from "./penalties.js";
import { placeTeams } from "./placement.js";
import { cancelRound, markRoundDrawn, openStagePicks, roundForStage, roundPicks } from "./picks.js";

// Group draws and stage progression. Drawing plans every stage from the number of
// accepted teams (see stages.js), fills the first stage's groups and starts the
// tournament. Until a result is entered the draw can be redone. Finishing a stage takes
// the qualifiers from the standings into the next stage: straight away when it's a
// single group, else after its day picks (picks.js), when staff draw it.
//
// Groups are filled at random, or from the day picks when a stage has them: teams that
// can play the fewest days first, then whoever picked first (placement.js).

// The finals can be longer (e.g. 6 games instead of 4).
function withFinalsGames(t, plan) {
    return plan.map(s => (s.name === "Finals" && Number(t.finals_games) > 0 ? { ...s, games: Number(t.finals_games) } : s));
}

// First stage from day picks: teams with picks are placed, the rest wait.
// Returns { groups, placed, waitlist (no room on their days), noPick }.
async function firstStagePlacement(conn, t, round, ids) {
    const all = await roundPicks(round.id, conn);
    const teams = ids.length ? await q(conn, `SELECT id, vip FROM tournament_teams WHERE id IN (${placeholders(ids)})`, ids) : [];
    const entrants = teams.filter(team => all.get(team.id)?.picks.length)
        .map(team => ({ id: team.id, vip: Boolean(team.vip), picks: all.get(team.id).picks, pickedAt: all.get(team.id).firstAt }));
    const result = placeTeams(entrants, round.group_count, Number(t.teams_per_group));
    const entered = new Set(entrants.map(e => e.id));
    return { groups: result.groups, placed: result.placed.length, waitlist: result.unplaced, noPick: ids.filter(id => !entered.has(id)) };
}

// What a draw would produce right now, and why it can't happen (blocker) if it can't.
// With day picks the placement is worked out too (it's random among equals, so a
// preview's groups can differ from the draw; who gets a place doesn't).
export async function previewDraw(t, conn = null) {
    // Teams a day-picks draw put on the waitlist are back in the running for a redraw.
    const accepted = await q(conn, `SELECT id FROM tournament_teams WHERE tournament_id = ?
        AND (status = 'accepted' OR (status = 'waitlisted' AND draw_bumped = 1)) ORDER BY id`, [t.id]);
    const ids = accepted.map(r => r.id);
    const [{ n: results }] = await q(conn, `
        SELECT COUNT(*) AS n FROM tournament_results r JOIN tournament_groups g ON g.id = r.group_id WHERE g.tournament_id = ?
    `, [t.id]);
    const needed = Math.max(2, t.min_teams);
    const round = await roundForStage(t.id, 1, conn);
    const picks = round && round.status !== "cancelled" ? await firstStagePlacement(conn, t, round, ids) : null;

    let blocker = null;
    if (t.status === "in_progress" && Number(results)) blocker = "Results have been entered, so the draw is locked.";
    else if (!["closed", "in_progress"].includes(t.status)) blocker = "Close registration before drawing groups.";
    else if (ids.length < needed) blocker = `Need at least ${needed} accepted teams (have ${ids.length}).`;
    else if (picks && picks.placed < 2) blocker = `Only ${picks.placed} team${picks.placed === 1 ? "" : "s"} picked days so far.`;

    // With picks the first stage has exactly the round's groups (one per day offered).
    const tpg = Number(t.teams_per_group);
    const count = picks ? Math.max(picks.placed, (round.group_count - 1) * tpg + 1) : ids.length;
    const plan = withFinalsGames(t, planStages(count, tpg, t.games_per_stage));
    return { ids, teamCount: ids.length, plan, blocker, isRedraw: t.status === "in_progress", round: picks ? round : null, picks };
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
    await q(conn, "DELETE FROM tournament_penalties WHERE tournament_id = ?", [tournamentId]);
    await q(conn, "DELETE FROM tournament_result_submissions WHERE tournament_id = ?", [tournamentId]);
    await q(conn, "DELETE FROM tournament_groups WHERE tournament_id = ?", [tournamentId]);
    await q(conn, "DELETE FROM tournament_stages WHERE tournament_id = ?", [tournamentId]);
}

// Discord roles / channels recorded for a tournament's stages, so they can be removed
// after the rows that point at them are gone (a redraw deletes the rows).
async function recordedSpaces(conn, tournamentId) {
    const groups = await q(conn, "SELECT * FROM tournament_groups WHERE tournament_id = ?", [tournamentId]);
    const stages = await q(conn, "SELECT category_id, end_divider_id FROM tournament_stages WHERE tournament_id = ?", [tournamentId]);
    return {
        roleIds: groups.map(g => g.role_id).filter(Boolean),
        channelIds: [...groups.flatMap(groupChannelIds), ...stages.map(s => s.end_divider_id)].filter(Boolean),
        categoryIds: stages.map(s => s.category_id).filter(Boolean),
    };
}

// Draws (or redraws, while no results exist) every stage plan and the first stage's groups.
export const NO_ROOM_REASON = stageName => `Every day your team picked for ${stageName} is full, so it's on the waitlist. If a spot opens on a day you picked, your team is first in line for it.`;
export const NO_PICK_REASON = stageName => `Your team didn't pick any days for ${stageName}, so it wasn't drawn into a group and is on the waitlist.`;

export async function drawGroups(tournament) {
    const { firstStageId, oldSpaces, bumped, roundId, stageName } = await withTransaction(async conn => {
        const [t] = await q(conn, "SELECT * FROM tournaments WHERE id = ? FOR UPDATE", [tournament.id]);
        const preview = await previewDraw(t, conn);
        if (preview.blocker) throw new TournamentError(preview.blocker);

        const spaces = await recordedSpaces(conn, t.id);
        await clearStructure(conn, t.id);
        let first = null;
        for (const [i, stage] of preview.plan.entries()) {
            const inserted = await q(conn, `
                INSERT INTO tournament_stages (tournament_id, stage_order, name, group_count, advance_per_group, wildcards, games, status)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            `, [t.id, i + 1, stage.name, stage.groupCount, stage.advancePerGroup, stage.wildcards, stage.games, i === 0 ? "active" : "pending"]);
            if (i === 0) {
                first = inserted.insertId;
                await insertGroups(conn, t.id, first, preview.picks ? preview.picks.groups : splitIntoGroups(preview.ids, stage.groupCount));
            }
        }

        // Day picks: teams that are placed are in (again, after a redraw); the rest wait.
        // No room on their days: ahead of the existing waitlist, in sign-up order. No picks: at the back.
        const out = [];
        if (preview.picks) {
            const name = preview.plan[0].name;
            await q(conn, `UPDATE tournament_teams SET status = 'accepted', status_reason = NULL, draw_bumped = 0
                WHERE tournament_id = ? AND status = 'waitlisted' AND draw_bumped = 1`, [t.id]);
            for (const id of preview.picks.waitlist) {
                await q(conn, "UPDATE tournament_teams SET status = 'waitlisted', draw_bumped = 1, status_reason = ?, queued_at = registered_at WHERE id = ?",
                    [NO_ROOM_REASON(name), id]);
                out.push({ id, reason: NO_ROOM_REASON(name) });
            }
            for (const id of preview.picks.noPick) {
                await q(conn, "UPDATE tournament_teams SET status = 'waitlisted', draw_bumped = 1, status_reason = ?, queued_at = NOW() WHERE id = ?",
                    [NO_PICK_REASON(name), id]);
                out.push({ id, reason: NO_PICK_REASON(name) });
            }
            await markRoundDrawn(conn, preview.round.id);
        }
        await q(conn, "UPDATE tournaments SET status = 'in_progress' WHERE id = ?", [t.id]);
        return { firstStageId: first, oldSpaces: spaces, bumped: out, roundId: preview.round?.id ?? null, stageName: preview.plan[0].name };
    });
    const updated = { ...tournament, status: "in_progress" };
    emit("spacesObsolete", { tournament: updated, spaces: oldSpaces });
    emit("changed", { tournament: updated });
    emit("stageReady", { tournament: updated, stageId: firstStageId });
    if (roundId) {
        emit("picks", { tournament: updated, roundId, kind: "drawn" });
        emit("picksOutcome", { tournament: updated, stageName, waitlisted: bumped, lost: [], movedIn: [] });
    }
    return { waitlisted: bumped.length };
}

// Saves the Discord role / channels the bot created for a group (null clears).
export async function setGroupSpace(groupId, { roleId, announceChannelId, resultsChannelId, roomChannelId, chatChannelId, dividerChannelId }) {
    await q(null, `
        UPDATE tournament_groups SET role_id = ?, announce_channel_id = ?, results_channel_id = ?, room_channel_id = ?, chat_channel_id = ?, divider_channel_id = ?
        WHERE id = ?
    `, [roleId ?? null, announceChannelId ?? null, resultsChannelId ?? null, roomChannelId ?? null, chatChannelId ?? null, dividerChannelId ?? null, groupId]);
}

// Every channel the bot made for a group (its divider first).
export function groupChannelIds(g) {
    return [g.divider_channel_id, g.announce_channel_id, g.results_channel_id, g.room_channel_id, g.chat_channel_id].filter(Boolean);
}

export async function setStageCategory(stageId, categoryId, endDividerId = null) {
    await q(null, "UPDATE tournament_stages SET category_id = ?, end_divider_id = ? WHERE id = ?", [categoryId ?? null, endDividerId ?? null, stageId]);
}

// The group a team is in for the tournament's active stage (with the stage), or null.
export async function activeGroupForTeam(tournamentId, teamId) {
    const rows = await q(null, `
        SELECT g.*, s.name AS stage_name, s.group_count, s.id AS stage_id FROM tournament_group_teams gt
        JOIN tournament_groups g ON g.id = gt.group_id
        JOIN tournament_stages s ON s.id = g.stage_id
        WHERE g.tournament_id = ? AND gt.team_id = ? AND s.status = 'active'
    `, [tournamentId, teamId]);
    return rows[0] ?? null;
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
    // A next stage over several days waits for its day picks; staff draw it (drawStage).
    const awaitingPicks = Boolean(next) && Number(next.group_count) > 1;
    await withTransaction(async conn => {
        await q(conn, "UPDATE tournament_stages SET status = 'completed' WHERE id = ?", [stage.id]);
        if (!next) {
            await q(conn, "UPDATE tournaments SET status = 'completed' WHERE id = ?", [tournament.id]);
            return;
        }
        if (awaitingPicks) return;
        const { qualifiers, vips } = await stageEntrants(conn, tournament, stage, next, results);
        // Teams that bought a VIP place in the next stage join the qualifiers, spread evenly over its lobbies.
        const groups = splitIntoGroups(qualifiers, next.group_count);
        splitIntoGroups(vips, next.group_count).forEach((extra, i) => groups[i].push(...extra));
        await insertGroups(conn, tournament.id, next.id, groups);
        await q(conn, "UPDATE tournament_stages SET status = 'active' WHERE id = ?", [next.id]);
    });
    const updated = { ...tournament, status: next ? tournament.status : "completed" };
    // The finished stage's group roles and channels go; the next stage gets its own.
    emit("stageFinished", { tournament: updated, stageId: stage.id });
    emit("changed", { tournament: updated });
    if (awaitingPicks) {
        await openStagePicks(updated, next);
        return { ...next, awaitingPicks: true };
    }
    if (next) emit("stageReady", { tournament: updated, stageId: next.id });
    return next ?? null;
}

// Who goes from a finished stage into the next: the qualifiers (standings order per
// group, then wildcards), the next best teams after them (best first), and VIP teams
// that bought a place in the next stage.
async function stageEntrants(conn, tournament, stage, next, results = null) {
    const groupIds = stage.groups.map(g => g.id);
    const rows = results ?? (groupIds.length ? await q(conn, `SELECT * FROM tournament_results WHERE group_id IN (${placeholders(groupIds)})`, groupIds) : []);
    const penalties = await penaltiesFor(groupIds);
    const standings = stage.groups.map(g => computeStandings(g.teamIds, rows.filter(r => r.group_id === g.id), scoringFor(tournament), penalties.filter(p => p.group_id === g.id)));
    const qualifiers = selectQualifiers(standings, stage.advance_per_group, stage.wildcards);
    const active = new Set((await q(conn, "SELECT id FROM tournament_teams WHERE tournament_id = ? AND status = 'accepted'", [tournament.id])).map(r => r.id));
    const reserves = standings.flat().filter(row => !row.dq && !qualifiers.includes(row.teamId) && active.has(row.teamId))
        .sort(compareRows).map(row => row.teamId);
    const vips = (await q(conn, "SELECT id FROM tournament_teams WHERE tournament_id = ? AND vip_stage = ? AND status = 'accepted'",
        [tournament.id, next.stage_order])).map(r => r.id).filter(id => !qualifiers.includes(id));
    return { qualifiers, reserves, vips };
}

async function stagePlacement(conn, tournament, previous, stage) {
    const { qualifiers, reserves, vips } = await stageEntrants(conn, tournament, previous, stage);
    const round = await roundForStage(tournament.id, stage.stage_order, conn);
    const picks = round && round.status !== "cancelled" ? await roundPicks(round.id, conn) : new Map();
    const groupCount = Number(stage.group_count);
    const everyDay = Array.from({ length: groupCount }, (_, i) => i + 1);
    const entry = (id, vip = false) => {
        const p = picks.get(id)?.picks.filter(g => g <= groupCount);
        return p?.length ? { id, vip, picks: p, pickedAt: picks.get(id).firstAt } : { id, vip, picks: everyDay, pickedAt: null };
    };
    const entrants = [...vips.map(id => entry(id, true)), ...qualifiers.map(id => entry(id))];
    const capacity = Math.max(Number(tournament.teams_per_group), Math.ceil(entrants.length / groupCount));
    const result = placeTeams(entrants, groupCount, capacity, { reserves: reserves.map(id => entry(id)) });
    return { round, result, qualifiers, vips };
}

// What drawing a stage waiting for its picks would do: { groups, lost, movedIn }, or
// null when the stage isn't waiting.
export async function previewStageDraw(tournament, stageId) {
    const stages = await getStructure(tournament.id);
    const index = stages.findIndex(s => s.id === Number(stageId));
    const stage = stages[index];
    if (!stage || index === 0 || stage.status !== "pending" || stage.groups.length || stages[index - 1].status !== "completed") return null;
    const { result } = await stagePlacement(null, tournament, stages[index - 1], stage);
    return { groups: result.groups, lost: result.unplaced, movedIn: result.reservesIn };
}

// Draws a later stage that was waiting for its day picks. Qualifiers (and VIP teams)
// are placed by their picks (no picks: any day). A qualifier that can't be placed loses
// the place to the next best team of the stage before that can play a day with room.
export async function drawStage(tournament, stageId) {
    const stages = await getStructure(tournament.id);
    const index = stages.findIndex(s => s.id === Number(stageId));
    const stage = stages[index];
    if (!stage) throw new TournamentError("Stage not found.");
    if (index === 0) throw new TournamentError("The first stage is drawn with Draw groups.");
    if (stage.status !== "pending" || stage.groups.length) throw new TournamentError(`${stage.name} has already been drawn.`);
    const previous = stages[index - 1];
    if (previous.status !== "completed") throw new TournamentError(`Finish ${previous.name} first.`);

    const outcome = await withTransaction(async conn => {
        const [locked] = await q(conn, "SELECT status FROM tournament_stages WHERE id = ? FOR UPDATE", [stage.id]);
        const [{ n }] = await q(conn, "SELECT COUNT(*) AS n FROM tournament_groups WHERE stage_id = ?", [stage.id]);
        if (locked?.status !== "pending" || Number(n)) throw new TournamentError(`${stage.name} has already been drawn.`);
        const { round, result } = await stagePlacement(conn, tournament, previous, stage);
        await insertGroups(conn, tournament.id, stage.id, result.groups);
        await q(conn, "UPDATE tournament_stages SET status = 'active' WHERE id = ?", [stage.id]);
        if (round && round.status !== "cancelled") await markRoundDrawn(conn, round.id);
        return { lost: result.unplaced, movedIn: result.reservesIn, roundId: round?.id ?? null };
    });
    emit("changed", { tournament });
    emit("stageReady", { tournament, stageId: stage.id });
    if (outcome.roundId) emit("picks", { tournament, roundId: outcome.roundId, kind: "drawn" });
    emit("picksOutcome", { tournament, stageName: stage.name, waitlisted: [], lost: outcome.lost, movedIn: outcome.movedIn });
    return { ...stage, status: "active", ...outcome };
}

// What reverting this stage would do, or null when it can't be reverted:
//   - the running stage (not the first): undo "Finish stage & advance" on the stage
//     before it. This stage's groups, results, penalties, check-in and submissions go,
//     and the earlier stage runs again with its results as they were.
//   - the finals of a finished tournament: reopen them (the tournament runs again).
export function revertPlan(tournament, stages, stageId) {
    const index = stages.findIndex(s => s.id === Number(stageId));
    const stage = stages[index];
    if (!stage) return null;
    if (stage.status === "active" && index > 0) return { kind: "back", stage, previous: stages[index - 1] };
    // A stage still waiting for its day picks (the one before has finished, nothing runs).
    if (stage.status === "pending" && !stage.groups.length && index > 0 && stages[index - 1].status === "completed"
        && tournament.status === "in_progress" && !stages.some(s => s.status === "active")) {
        return { kind: "back", stage, previous: stages[index - 1] };
    }
    if (stage.status === "completed" && index === stages.length - 1 && tournament.status === "completed") return { kind: "reopen", stage, previous: stage };
    return null;
}

// Reverts a stage (see revertPlan). Returns the stage that's running afterwards.
export async function revertStage(tournament, stageId) {
    const stages = await getStructure(tournament.id);
    const plan = revertPlan(tournament, stages, stageId);
    if (!plan) {
        throw new TournamentError("Only the running stage can be reverted (going back to the stage before it), or the finals of a finished tournament.");
    }
    const { stage, previous } = plan;
    let spaces = null;
    let resultMessageIds = [];
    let cancelledRound = null;
    await withTransaction(async conn => {
        // The stage's day picks stop (kept, in case it's finished again).
        if (plan.kind === "back") cancelledRound = await cancelRound(conn, tournament.id, stage.stage_order);
        if (plan.kind === "reopen") {
            await q(conn, "UPDATE tournament_stages SET status = 'active' WHERE id = ?", [stage.id]);
            await q(conn, "UPDATE tournaments SET status = 'in_progress', winners_announced_at = NULL, winners_message_id = NULL WHERE id = ?", [tournament.id]);
            return;
        }
        const ids = stage.groups.map(g => g.id);
        spaces = {
            roleIds: stage.groups.map(g => g.role_id).filter(Boolean),
            channelIds: [...stage.groups.flatMap(groupChannelIds), stage.end_divider_id].filter(Boolean),
            categoryIds: [stage.category_id].filter(Boolean),
        };
        resultMessageIds = stage.groups.map(g => g.results_message_id).filter(Boolean);
        if (ids.length) {
            for (const table of ["tournament_results", "tournament_group_teams", "tournament_checkins", "tournament_penalties", "tournament_result_submissions"]) {
                await q(conn, `DELETE FROM ${table} WHERE group_id IN (${placeholders(ids)})`, ids);
            }
        }
        await q(conn, "DELETE FROM tournament_groups WHERE stage_id = ?", [stage.id]);
        await q(conn, `
            UPDATE tournament_stages SET status = 'pending', category_id = NULL, end_divider_id = NULL,
                checkin_status = 'none', checkin_text = NULL, checkin_deadline = NULL
            WHERE id = ?
        `, [stage.id]);
        await q(conn, "UPDATE tournament_stages SET status = 'active' WHERE id = ?", [previous.id]);
    });
    const updated = { ...tournament, status: "in_progress", ...(plan.kind === "reopen" ? { winners_announced_at: null, winners_message_id: null } : {}) };
    if (spaces) emit("spacesObsolete", { tournament: updated, spaces, resultMessageIds });
    if (cancelledRound) emit("picks", { tournament: updated, roundId: cancelledRound.id, kind: "cancelled" });
    emit("changed", { tournament: updated });
    // The stage that runs again gets its group roles and channels back.
    emit("stageRestored", { tournament: updated, stageId: previous.id });
    return { ...previous, status: "active", kind: plan.kind, removed: plan.kind === "back" ? stage : null };
}
