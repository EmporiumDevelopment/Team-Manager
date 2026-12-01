import { q, placeholders, withTransaction, TournamentError } from "./db.js";
import { emit } from "./events.js";
import { getStructure } from "./draw.js";
import { getTeam } from "./teams.js";

// Check-in after the draw. An admin sends the schedule with a deadline; every team in
// the stage's groups must check in (the captain presses a button in the group's
// announcements channel). When a team's deadline passes without a check-in it is
// removed, and in the first stage the next waitlisted team (VIP first) takes its spot
// in the same group with its own, shorter window, repeating until the group is full
// or the waitlist is empty. Admins can override every step.

export const MISSED_REASON = "Missed the check-in.";
const ACTIVE = ["pending", "accepted", "waitlisted"];

async function lockStage(conn, tournamentId, stageId) {
    const [stage] = await q(conn, "SELECT * FROM tournament_stages WHERE id = ? AND tournament_id = ? FOR UPDATE", [Number(stageId) || 0, tournamentId]);
    if (!stage) throw new TournamentError("Stage not found.");
    return stage;
}

// Sends check-in for a stage (again, if it already ran: everyone starts unchecked).
export async function openCheckIn(t, stageId, { text, deadline, replacementMinutes, auto }) {
    const message = String(text ?? "").replace(/\r\n/g, "\n").trim();
    if (!message) throw new TournamentError("Write the schedule / check-in message.");
    if (message.length > 3000) throw new TournamentError("The check-in message can be at most 3000 characters.");
    if (!deadline || deadline <= Date.now()) throw new TournamentError("Pick a check-in deadline in the future.");
    const minutes = Number(replacementMinutes);
    if (!Number.isInteger(minutes) || minutes < 5 || minutes > 1440) throw new TournamentError("The replacement window must be 5-1440 minutes.");

    await withTransaction(async conn => {
        const stage = await lockStage(conn, t.id, stageId);
        if (stage.status !== "active") throw new TournamentError("Check-in is only for the stage that's running.");
        await q(conn, `
            UPDATE tournament_stages SET checkin_status = 'open', checkin_text = ?, checkin_deadline = ?, checkin_replacement_minutes = ?, checkin_auto = ?
            WHERE id = ?
        `, [message, deadline, minutes, auto ? 1 : 0, stage.id]);
        await q(conn, "DELETE FROM tournament_checkins WHERE stage_id = ?", [stage.id]);
        const members = await q(conn, `
            SELECT gt.group_id, gt.team_id FROM tournament_group_teams gt
            JOIN tournament_groups g ON g.id = gt.group_id
            JOIN tournament_teams tt ON tt.id = gt.team_id
            WHERE g.stage_id = ? AND tt.status = 'accepted'
        `, [stage.id]);
        for (const m of members) {
            await q(conn, "INSERT INTO tournament_checkins (stage_id, team_id, group_id, deadline) VALUES (?, ?, ?, ?)", [stage.id, m.team_id, m.group_id, deadline]);
        }
    });
    await autoCheckInBots(t, Number(stageId));
    emit("checkin", { tournament: t, stageId: Number(stageId), kind: "opened" });
}

// Test mode: bot teams still waiting check in by themselves at the tournament's rate
// (the rest miss, so removals and replacements can be watched). Returns how many did.
export async function autoCheckInBots(t, stageId, teamIds = null) {
    const [fresh] = await q(null, "SELECT test_mode, bot_checkin_percent FROM tournaments WHERE id = ?", [t.id]);
    if (!fresh?.test_mode) return 0;
    const rows = await q(null, `
        SELECT c.team_id FROM tournament_checkins c JOIN tournament_teams tt ON tt.id = c.team_id
        WHERE c.stage_id = ? AND c.checked_in_at IS NULL AND tt.is_bot = 1
    `, [stageId]);
    const chosen = rows.filter(r => (!teamIds || teamIds.includes(r.team_id)) && Math.random() * 100 < Number(fresh.bot_checkin_percent));
    for (const r of chosen) {
        await q(null, "UPDATE tournament_checkins SET checked_in_at = ?, checked_in_by = 'test-mode' WHERE stage_id = ? AND team_id = ?", [Date.now(), stageId, r.team_id]);
    }
    return chosen.length;
}

// Everything the panel and the Discord messages show.
export async function getCheckInState(t, stageId) {
    const stage = (await getStructure(t.id)).find(s => s.id === Number(stageId));
    if (!stage) throw new TournamentError("Stage not found.");
    const rows = await q(null, "SELECT * FROM tournament_checkins WHERE stage_id = ?", [stage.id]);
    const teamIds = [...new Set([...stage.groups.flatMap(g => g.teamIds), ...rows.map(r => r.team_id)])];
    const teams = teamIds.length
        ? await q(null, `SELECT id, name, tag, status, captain_discord_id, registered_by FROM tournament_teams WHERE id IN (${placeholders(teamIds)})`, teamIds)
        : [];
    const byId = new Map(teams.map(team => [team.id, team]));
    const now = Date.now();
    const groups = stage.groups.map(g => ({
        ...g,
        entries: g.teamIds.map(id => {
            const row = rows.find(r => r.team_id === id);
            const state = !row ? "none" : row.checked_in_at ? "in" : Number(row.deadline) <= now ? "late" : "waiting";
            return { team: byId.get(id), row, state };
        }),
    }));
    const all = groups.flatMap(g => g.entries);
    const waitlist = await q(null, "SELECT COUNT(*) AS n FROM tournament_teams WHERE tournament_id = ? AND status = 'waitlisted'", [t.id]);
    return {
        stage,
        groups,
        counts: { total: all.length, in: all.filter(e => e.state === "in").length, waiting: all.filter(e => e.state === "waiting").length, late: all.filter(e => e.state === "late").length },
        waitlisted: Number(waitlist[0].n),
    };
}

export async function setGroupCheckInMessage(groupId, messageId) {
    await q(null, "UPDATE tournament_groups SET checkin_message_id = ? WHERE id = ?", [messageId, groupId]);
}

// The captain (or whoever registered the team) presses Check in. Returns the team.
export async function checkInByCaptain(t, stageId, userId) {
    const rows = await q(null, `
        SELECT c.*, tt.name FROM tournament_checkins c JOIN tournament_teams tt ON tt.id = c.team_id
        WHERE c.stage_id = ? AND tt.status = 'accepted' AND (tt.captain_discord_id = ? OR tt.registered_by = ?)
    `, [Number(stageId) || 0, userId, userId]);
    const row = rows[0];
    if (!row) throw new TournamentError("Only the captain of a team in this group can check in.");
    const [stage] = await q(null, "SELECT checkin_status FROM tournament_stages WHERE id = ?", [row.stage_id]);
    if (stage?.checkin_status !== "open") throw new TournamentError("Check-in isn't open.");
    if (row.checked_in_at) throw new TournamentError(`**${row.name}** is already checked in.`);
    if (Number(row.deadline) <= Date.now()) throw new TournamentError("The check-in deadline for your team has passed. Contact an admin.");
    await q(null, "UPDATE tournament_checkins SET checked_in_at = ?, checked_in_by = ? WHERE stage_id = ? AND team_id = ?", [Date.now(), userId, row.stage_id, row.team_id]);
    emit("checkin", { tournament: t, stageId: row.stage_id, kind: "changed" });
    return { id: row.team_id, name: row.name };
}

// Admin override: check a team in or undo it.
export async function setCheckedIn(t, stageId, teamId, checked, byUserId) {
    const result = await q(null, `
        UPDATE tournament_checkins c JOIN tournament_stages s ON s.id = c.stage_id
        SET c.checked_in_at = ?, c.checked_in_by = ?
        WHERE c.stage_id = ? AND c.team_id = ? AND s.tournament_id = ?
    `, [checked ? Date.now() : null, checked ? byUserId : null, Number(stageId) || 0, Number(teamId) || 0, t.id]);
    if (!result.affectedRows) throw new TournamentError("That team isn't part of this check-in.");
    emit("checkin", { tournament: t, stageId: Number(stageId), kind: "changed" });
}

// Admin override: move the deadline (teams still waiting get the new one, never earlier
// than a replacement's own window).
export async function extendCheckIn(t, stageId, deadline) {
    if (!deadline || deadline <= Date.now()) throw new TournamentError("Pick a new deadline in the future.");
    await withTransaction(async conn => {
        const stage = await lockStage(conn, t.id, stageId);
        if (stage.checkin_status === "none") throw new TournamentError("Check-in hasn't been sent for this stage.");
        await q(conn, "UPDATE tournament_stages SET checkin_deadline = ?, checkin_status = 'open' WHERE id = ?", [deadline, stage.id]);
        await q(conn, "UPDATE tournament_checkins SET deadline = GREATEST(deadline, ?) WHERE stage_id = ? AND checked_in_at IS NULL", [deadline, stage.id]);
        await q(conn, "UPDATE tournament_checkins SET deadline = ? WHERE stage_id = ? AND checked_in_at IS NULL AND is_replacement = 0", [deadline, stage.id]);
    });
    emit("checkin", { tournament: t, stageId: Number(stageId), kind: "changed" });
}

export async function setCheckInAuto(t, stageId, auto) {
    await q(null, "UPDATE tournament_stages SET checkin_auto = ? WHERE id = ? AND tournament_id = ?", [auto ? 1 : 0, Number(stageId) || 0, t.id]);
}

export async function closeCheckIn(t, stageId) {
    await q(null, "UPDATE tournament_stages SET checkin_status = 'closed' WHERE id = ? AND tournament_id = ? AND checkin_status = 'open'", [Number(stageId) || 0, t.id]);
    emit("checkin", { tournament: t, stageId: Number(stageId), kind: "changed" });
}

// Removes a team from the stage (missed check-in or admin decision) and, in the first
// stage, moves the next waitlisted team into its spot. Returns { removed, replacement }.
export async function replaceTeam(t, stageId, teamId, { reason = MISSED_REASON, actorId = null } = {}) {
    const outcome = await withTransaction(async conn => {
        const stage = await lockStage(conn, t.id, stageId);
        if (stage.status !== "active") throw new TournamentError("Teams can only be replaced in the stage that's running.");
        const [membership] = await q(conn, `
            SELECT gt.group_id FROM tournament_group_teams gt JOIN tournament_groups g ON g.id = gt.group_id
            WHERE g.stage_id = ? AND gt.team_id = ?
        `, [stage.id, Number(teamId) || 0]);
        if (!membership) throw new TournamentError("That team isn't in this stage.");
        const [team] = await q(conn, "SELECT * FROM tournament_teams WHERE id = ? AND tournament_id = ? FOR UPDATE", [teamId, t.id]);
        if (!team || !ACTIVE.includes(team.status)) throw new TournamentError("That team is no longer in the tournament.");

        await q(conn, "UPDATE tournament_teams SET status = 'withdrawn', status_reason = ?, reviewed_by = ?, reviewed_at = NOW() WHERE id = ?", [reason, actorId, team.id]);
        await q(conn, "DELETE FROM tournament_group_teams WHERE group_id = ? AND team_id = ?", [membership.group_id, team.id]);
        await q(conn, "DELETE FROM tournament_results WHERE group_id = ? AND team_id = ?", [membership.group_id, team.id]);
        await q(conn, "DELETE FROM tournament_checkins WHERE stage_id = ? AND team_id = ?", [stage.id, team.id]);
        await q(conn, "UPDATE tournament_roster_requests SET status = 'superseded' WHERE team_id = ? AND status = 'pending'", [team.id]);

        let replacementId = null;
        let deadline = null;
        if (stage.stage_order === 1) {
            const [next] = await q(conn, `
                SELECT id FROM tournament_teams WHERE tournament_id = ? AND status = 'waitlisted'
                ORDER BY vip DESC, queued_at, id LIMIT 1 FOR UPDATE
            `, [t.id]);
            if (next) {
                replacementId = next.id;
                deadline = Date.now() + stage.checkin_replacement_minutes * 60000;
                await q(conn, "UPDATE tournament_teams SET status = 'accepted', status_reason = NULL WHERE id = ?", [next.id]);
                await q(conn, "INSERT INTO tournament_group_teams (group_id, team_id) VALUES (?, ?)", [membership.group_id, next.id]);
                if (stage.checkin_status !== "none") {
                    await q(conn, "INSERT INTO tournament_checkins (stage_id, team_id, group_id, deadline, is_replacement) VALUES (?, ?, ?, ?, 1)",
                        [stage.id, next.id, membership.group_id, deadline]);
                    if (stage.checkin_status === "closed") await q(conn, "UPDATE tournament_stages SET checkin_status = 'open' WHERE id = ?", [stage.id]);
                }
            }
        }
        return { team, replacementId, deadline, groupId: membership.group_id, checkinRunning: stage.checkin_status !== "none" };
    });

    if (outcome.replacementId && outcome.checkinRunning) await autoCheckInBots(t, Number(stageId), [outcome.replacementId]);
    const removed = { ...outcome.team, status: "withdrawn" };
    emit("team", { tournament: t, team: removed, status: "withdrawn", reason });
    let replacement = null;
    if (outcome.replacementId) {
        replacement = await getTeam(t.id, outcome.replacementId);
        const by = outcome.checkinRunning ? ` Check in by <t:${Math.floor(outcome.deadline / 1000)}:t> (<t:${Math.floor(outcome.deadline / 1000)}:R>) in your group's announcements channel, or you'll lose the spot.` : "";
        emit("team", { tournament: t, team: replacement, status: "accepted", reason: `A spot opened up and your team moved up from the waitlist.${by}` });
    }
    emit("checkin", { tournament: t, stageId: Number(stageId), kind: "changed" });
    emit("changed", { tournament: t });
    return { removed, replacement, groupId: outcome.groupId };
}

// Scheduler: removes teams past their deadline (when auto-removal is on) and closes
// check-ins whose deadline has passed with nobody left waiting. Returns what happened.
export async function processCheckIns(now = Date.now()) {
    const actions = [];
    const due = await q(null, `
        SELECT c.stage_id, c.team_id, s.tournament_id, t.guild_id FROM tournament_checkins c
        JOIN tournament_stages s ON s.id = c.stage_id
        JOIN tournaments t ON t.id = s.tournament_id
        WHERE s.checkin_status = 'open' AND s.checkin_auto = 1 AND s.status = 'active'
          AND c.checked_in_at IS NULL AND c.deadline <= ?
        ORDER BY c.deadline
    `, [now]);
    for (const row of due) {
        const [t] = await q(null, "SELECT * FROM tournaments WHERE id = ?", [row.tournament_id]);
        try {
            actions.push({ tournament: t, stageId: row.stage_id, ...await replaceTeam(t, row.stage_id, row.team_id, { reason: MISSED_REASON }) });
        } catch (error) {
            console.error(`[tournament] Check-in removal failed for team ${row.team_id}:`, error.message);
        }
    }
    const finished = await q(null, `
        SELECT s.id, s.tournament_id FROM tournament_stages s
        WHERE s.checkin_status = 'open' AND s.checkin_deadline <= ?
          AND NOT EXISTS (SELECT 1 FROM tournament_checkins c WHERE c.stage_id = s.id AND c.checked_in_at IS NULL AND c.deadline > ?)
          AND (s.checkin_auto = 1 OR NOT EXISTS (SELECT 1 FROM tournament_checkins c WHERE c.stage_id = s.id AND c.checked_in_at IS NULL))
    `, [now, now]);
    for (const s of finished) {
        const [t] = await q(null, "SELECT * FROM tournaments WHERE id = ?", [s.tournament_id]);
        await closeCheckIn(t, s.id);
        actions.push({ tournament: t, stageId: s.id, closed: true });
    }
    return actions;
}
