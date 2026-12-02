import { q, withTransaction, TournamentError } from "./db.js";
import { emit } from "./events.js";
import { imageType } from "./logos.js";
import { activeGroupForTeam } from "./draw.js";

// Captains send their team's result for a game (placement, kills and a screenshot) with
// the "Submit result" button in their group's results channel. Staff approve or deny it
// on the panel (the group's results page); approving writes it into the results.
// A newer submission for the same game replaces one still waiting.

export const MAX_SHOT_BYTES = 8 * 1024 * 1024;
const COLUMNS = "s.id, s.tournament_id, s.stage_id, s.group_id, s.team_id, s.game_number, s.placement, s.kills, s.submitted_by, s.status, s.reason, s.reviewed_by, s.created_at, s.reviewed_at";

// The captain's accepted team and its group in the running stage, or a TournamentError.
export async function captainGroup(t, userId) {
    const [team] = await q(null, "SELECT * FROM tournament_teams WHERE tournament_id = ? AND captain_discord_id = ? AND status = 'accepted'", [t.id, userId]);
    if (!team) throw new TournamentError("Only the captain of a team in this tournament can submit results.");
    const group = await activeGroupForTeam(t.id, team.id);
    if (!group) throw new TournamentError("Your team isn't playing in the current stage.");
    const [stage] = await q(null, "SELECT * FROM tournament_stages WHERE id = ?", [group.stage_id]);
    const [{ n }] = await q(null, "SELECT COUNT(*) AS n FROM tournament_group_teams WHERE group_id = ?", [group.id]);
    return { team, group, stage, teamCount: Number(n) };
}

// input: { userId, groupId (the channel's group), game, placement, kills, image: Buffer }
export async function createSubmission(t, input) {
    if (t.status !== "in_progress") throw new TournamentError("This tournament isn't running.");
    const { team, group, stage, teamCount } = await captainGroup(t, input.userId);
    if (input.groupId && Number(input.groupId) !== group.id) throw new TournamentError("Submit results from your own group's results channel.");
    const game = Number(String(input.game ?? "").trim());
    const placement = Number(String(input.placement ?? "").replace("#", "").trim());
    const kills = Number(String(input.kills ?? "").trim() || 0);
    if (!Number.isInteger(game) || game < 1 || game > stage.games) throw new TournamentError(`Game must be a number from 1 to ${stage.games}.`);
    if (!Number.isInteger(placement) || placement < 1 || placement > teamCount) throw new TournamentError(`Placement must be a number from 1 to ${teamCount}.`);
    if (!Number.isInteger(kills) || kills < 0 || kills > 99) throw new TournamentError("Kills must be a number from 0 to 99.");
    if (!input.image?.length) throw new TournamentError("Add a screenshot of the results screen.");
    if (input.image.length > MAX_SHOT_BYTES) throw new TournamentError("The screenshot must be 8 MB or smaller.");
    const mime = imageType(input.image);
    if (!mime) throw new TournamentError("The screenshot must be a PNG, JPG, WebP or GIF image.");
    const [existing] = await q(null, "SELECT placement FROM tournament_results WHERE group_id = ? AND team_id = ? AND game_number = ?", [group.id, team.id, game]);
    const id = await withTransaction(async conn => {
        await q(conn, "UPDATE tournament_result_submissions SET status = 'superseded' WHERE group_id = ? AND team_id = ? AND game_number = ? AND status = 'pending'", [group.id, team.id, game]);
        const result = await q(conn, `
            INSERT INTO tournament_result_submissions (tournament_id, stage_id, group_id, team_id, game_number, placement, kills, submitted_by, image, image_mime, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [t.id, stage.id, group.id, team.id, game, placement, kills, input.userId, input.image, mime, Date.now()]);
        return result.insertId;
    });
    const submission = { id, team, group, stage, game, placement, kills, alreadyEntered: Boolean(existing) };
    emit("submission", { tournament: t, submission });
    return submission;
}

// Submissions (without the image), newest first. filter: { status, groupId, stageId }
export async function listSubmissions(t, { status = "pending", groupId = null, stageId = null } = {}) {
    const where = ["s.tournament_id = ?"];
    const params = [t.id];
    if (status) { where.push("s.status = ?"); params.push(status); }
    if (groupId) { where.push("s.group_id = ?"); params.push(Number(groupId)); }
    if (stageId) { where.push("s.stage_id = ?"); params.push(Number(stageId)); }
    return q(null, `
        SELECT ${COLUMNS}, tm.name AS team_name, tm.tag AS team_tag FROM tournament_result_submissions s
        JOIN tournament_teams tm ON tm.id = s.team_id
        WHERE ${where.join(" AND ")} ORDER BY s.id DESC LIMIT 200
    `, params);
}

export async function pendingSubmissionCount(tournamentId) {
    const [{ n }] = await q(null, "SELECT COUNT(*) AS n FROM tournament_result_submissions WHERE tournament_id = ? AND status = 'pending'", [tournamentId]);
    return Number(n);
}

export async function getSubmissionImage(t, id) {
    const [row] = await q(null, "SELECT image, image_mime FROM tournament_result_submissions WHERE id = ? AND tournament_id = ?", [Number(id) || 0, t.id]);
    return row?.image ? row : null;
}

// Approve: the result goes into the group's results (replacing what was entered for that
// team and game). Fails when another team already has that placement in the game.
export async function reviewSubmission(t, id, approve, adminId, reason = "") {
    const result = await withTransaction(async conn => {
        const [s] = await q(conn, `SELECT ${COLUMNS} FROM tournament_result_submissions s WHERE s.id = ? AND s.tournament_id = ? FOR UPDATE`, [Number(id) || 0, t.id]);
        if (!s || s.status !== "pending") throw new TournamentError("That submission was already handled.");
        if (approve) {
            const [stage] = await q(conn, "SELECT status FROM tournament_stages WHERE id = ?", [s.stage_id]);
            if (stage?.status !== "active") throw new TournamentError("That stage has finished, so its results are locked.");
            const [clash] = await q(conn, `
                SELECT tm.name FROM tournament_results r JOIN tournament_teams tm ON tm.id = r.team_id
                WHERE r.group_id = ? AND r.game_number = ? AND r.placement = ? AND r.team_id <> ?
            `, [s.group_id, s.game_number, s.placement, s.team_id]);
            if (clash) throw new TournamentError(`Game ${s.game_number}: ${clash.name} is already placed #${s.placement}. Fix it on the results grid first, or deny this one.`);
            await q(conn, "DELETE FROM tournament_results WHERE group_id = ? AND team_id = ? AND game_number = ?", [s.group_id, s.team_id, s.game_number]);
            await q(conn, "INSERT INTO tournament_results (group_id, team_id, game_number, placement, kills) VALUES (?, ?, ?, ?, ?)",
                [s.group_id, s.team_id, s.game_number, s.placement, s.kills]);
        }
        const note = String(reason ?? "").trim().slice(0, 300) || null;
        await q(conn, "UPDATE tournament_result_submissions SET status = ?, reason = ?, reviewed_by = ?, reviewed_at = ? WHERE id = ?",
            [approve ? "approved" : "denied", note, adminId, Date.now(), s.id]);
        const [team] = await q(conn, "SELECT * FROM tournament_teams WHERE id = ?", [s.team_id]);
        return { ...s, reason: note, team };
    });
    if (approve) emit("results", { tournament: t, stageId: result.stage_id });
    emit("submissionReviewed", { tournament: t, submission: result, approved: approve });
    return result;
}
