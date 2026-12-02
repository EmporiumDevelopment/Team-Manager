import { q, placeholders, withTransaction, TournamentError } from "./db.js";
import { emit } from "./events.js";
import { getStructure } from "./draw.js";
import { getTeam } from "./teams.js";
import { stageStartTimes } from "./schedule.js";

const HOUR = 60 * 60 * 1000;

// Check-in after the draw, per group. The first check-in is sent (or scheduled) by an
// admin with a message and a deadline; after that each group's check-in opens by
// itself a set time before its first game on the schedule (24 h by default) and lasts
// a set time (18 h). Every team in the group must check in (the captain presses a
// button in the group's announcements channel). When a team's deadline passes without a check-in it is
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

// Opens check-in for some of a stage's groups (all when groupIds is empty) inside a
// transaction: their teams start unchecked with the given deadline.
async function openGroups(conn, t, stage, groupIds, { deadline, text = null, gameAt = null, now = Date.now() }) {
    const groups = await q(conn, `SELECT id FROM tournament_groups WHERE stage_id = ?${groupIds?.length ? ` AND id IN (${placeholders(groupIds)})` : ""}`,
        [stage.id, ...(groupIds?.length ? groupIds : [])]);
    const ids = groups.map(g => g.id);
    if (!ids.length) throw new TournamentError("Pick at least one group.");
    await q(conn, `DELETE FROM tournament_checkins WHERE stage_id = ? AND group_id IN (${placeholders(ids)})`, [stage.id, ...ids]);
    const members = await q(conn, `
        SELECT gt.group_id, gt.team_id FROM tournament_group_teams gt JOIN tournament_teams tt ON tt.id = gt.team_id
        WHERE gt.group_id IN (${placeholders(ids)}) AND tt.status = 'accepted'
    `, ids);
    for (const m of members) {
        await q(conn, "INSERT INTO tournament_checkins (stage_id, team_id, group_id, deadline) VALUES (?, ?, ?, ?)", [stage.id, m.team_id, m.group_id, deadline]);
    }
    await q(conn, `UPDATE tournament_groups SET checkin_opened_at = ?, checkin_send_at = NULL, checkin_deadline = ?, checkin_text = ?, checkin_game_at = COALESCE(?, checkin_game_at)
        WHERE id IN (${placeholders(ids)})`, [now, deadline, text, gameAt, ...ids]);
    await q(conn, "UPDATE tournament_stages SET checkin_status = 'open', checkin_deadline = GREATEST(COALESCE(checkin_deadline, 0), ?) WHERE id = ?", [deadline, stage.id]);
    return { ids, teamIds: members.map(m => m.team_id) };
}

// Sends check-in for some or all of a stage's groups (again, if it already ran there:
// those teams start unchecked), now or at sendAt.
export async function openCheckIn(t, stageId, { text, deadline, replacementMinutes, auto, groupIds = null, sendAt = null }) {
    const message = String(text ?? "").replace(/\r\n/g, "\n").trim();
    if (!message) throw new TournamentError("Write the schedule / check-in message.");
    if (message.length > 3000) throw new TournamentError("The check-in message can be at most 3000 characters.");
    const now = Date.now();
    const later = sendAt && sendAt > now + 30 * 1000;
    if (!deadline || deadline <= (later ? sendAt : now)) throw new TournamentError(later ? "The deadline has to be after the send time." : "Pick a check-in deadline in the future.");
    const minutes = Number(replacementMinutes);
    if (!Number.isInteger(minutes) || minutes < 5 || minutes > 1440) throw new TournamentError("The replacement window must be 5-1440 minutes.");
    const ids = (groupIds ?? []).map(Number).filter(Boolean);

    const opened = await withTransaction(async conn => {
        const stage = await lockStage(conn, t.id, stageId);
        if (stage.status !== "active") throw new TournamentError("Check-in is only for the stage that's running.");
        await q(conn, "UPDATE tournament_stages SET checkin_text = ?, checkin_replacement_minutes = ?, checkin_auto = ? WHERE id = ?", [message, minutes, auto ? 1 : 0, stage.id]);
        if (later) {
            const result = await q(conn, `UPDATE tournament_groups SET checkin_send_at = ?, checkin_deadline = ?, checkin_text = ?, checkin_opened_at = NULL
                WHERE stage_id = ?${ids.length ? ` AND id IN (${placeholders(ids)})` : ""}`, [sendAt, deadline, message, stage.id, ...ids]);
            if (!result.affectedRows) throw new TournamentError("Pick at least one group.");
            return null;
        }
        return openGroups(conn, t, stage, ids, { deadline, text: message, now });
    });
    if (!opened) {
        emit("checkin", { tournament: t, stageId: Number(stageId), kind: "changed" });
        return { scheduled: true };
    }
    await autoCheckInBots(t, Number(stageId));
    emit("checkin", { tournament: t, stageId: Number(stageId), kind: "opened", groupIds: opened.ids });
    return { scheduled: false, groups: opened.ids.length };
}

// The automatic check-in settings (Settings page).
export async function setCheckInSettings(t, { enabled, openHours, windowHours, replaceMinutes }) {
    const open = Number(openHours), windowH = Number(windowHours), replace = Number(replaceMinutes);
    if (!Number.isInteger(open) || open < 1 || open > 168) throw new TournamentError("Check-in opens 1 to 168 hours before the games.");
    if (!Number.isInteger(windowH) || windowH < 1 || windowH > open) throw new TournamentError("Check-in has to last at least 1 hour and can't run past the first game.");
    if (!Number.isInteger(replace) || replace < 5 || replace > 1440) throw new TournamentError("Replacements get 5 to 1440 minutes.");
    await q(null, "UPDATE tournaments SET auto_checkin = ?, checkin_open_hours = ?, checkin_window_hours = ?, checkin_replace_minutes = ? WHERE id = ?",
        [enabled ? 1 : 0, open, windowH, replace, t.id]);
}

// When each group of a stage plays (from the schedule) and when its check-in opens.
export async function checkInPlan(t, stage) {
    const starts = await stageStartTimes(t, stage);
    return new Map(stage.groups.map(g => {
        const gameAt = starts[g.group_number - 1] ?? null;
        return [g.id, { gameAt, opensAt: gameAt ? gameAt - Number(t.checkin_open_hours ?? 24) * HOUR : null }];
    }));
}

// Scheduler: sends scheduled first check-ins when their time comes and, once a
// tournament's first check-in has gone out, opens every later group's check-in by
// itself from the schedule. Groups without a date on the schedule are left to admins.
export async function processAutoCheckIns(now = Date.now()) {
    const actions = [];
    const tournaments = await q(null, "SELECT * FROM tournaments WHERE status = 'in_progress'");
    for (const t of tournaments) {
        const [started] = await q(null, "SELECT COUNT(*) AS n FROM tournament_groups WHERE tournament_id = ? AND (checkin_opened_at IS NOT NULL OR checkin_send_at IS NOT NULL)", [t.id]);
        if (!Number(started.n)) continue; // the first check-in is sent by hand
        for (const stage of (await getStructure(t.id)).filter(s => s.status === "active")) {
            const plan = await checkInPlan(t, stage);
            for (const group of stage.groups.filter(g => !g.checkin_opened_at)) {
                const due = group.checkin_send_at && Number(group.checkin_send_at) <= now;
                const { gameAt, opensAt } = plan.get(group.id) ?? {};
                const auto = !group.checkin_send_at && Number(t.auto_checkin) && gameAt && now >= opensAt && now < gameAt;
                if (!due && !auto) continue;
                const replace = Number(t.checkin_replace_minutes ?? 60) * 60 * 1000;
                let deadline = due ? Number(group.checkin_deadline) : Math.min(now + Number(t.checkin_window_hours ?? 18) * HOUR, gameAt);
                if (!deadline || deadline < now + replace) deadline = now + replace;
                try {
                    const opened = await withTransaction(async conn => {
                        const locked = await lockStage(conn, t.id, stage.id);
                        const [fresh] = await q(conn, "SELECT checkin_opened_at FROM tournament_groups WHERE id = ? FOR UPDATE", [group.id]);
                        if (locked.status !== "active" || fresh?.checkin_opened_at) return null;
                        if (auto) {
                            await q(conn, "UPDATE tournament_stages SET checkin_auto = 1, checkin_replacement_minutes = ? WHERE id = ?", [Number(t.checkin_replace_minutes ?? 60), stage.id]);
                        }
                        return openGroups(conn, t, locked, [group.id], { deadline, text: due ? group.checkin_text : null, gameAt, now });
                    });
                    if (!opened) continue;
                    await autoCheckInBots(t, stage.id, opened.teamIds);
                    emit("checkin", { tournament: t, stageId: stage.id, kind: "opened", groupIds: opened.ids });
                    actions.push({ tournament: t, stage, group, deadline, scheduled: Boolean(due) });
                } catch (error) {
                    console.error(`[tournament] Automatic check-in for group ${group.id} failed:`, error.message);
                }
            }
        }
    }
    return actions;
}

// Puts a waitlisted team at the front of the replacement queue (or takes it off).
export async function setQueuePriority(t, teamId, first) {
    const result = await q(null, "UPDATE tournament_teams SET queue_priority_at = ? WHERE id = ? AND tournament_id = ? AND status = 'waitlisted'",
        [first ? Date.now() : null, Number(teamId) || 0, t.id]);
    if (!result.affectedRows) throw new TournamentError("Only a waitlisted team can be put in the replacement queue.");
    emit("changed", { tournament: t });
}

// The waitlist in the order replacements are taken: teams staff put first, then VIP,
// then the rest in the order they were verified.
export const QUEUE_ORDER = "ORDER BY (queue_priority_at IS NULL), queue_priority_at, vip DESC, queued_at, id";

export async function replacementQueue(t, limit = 5) {
    return q(null, `SELECT id, name, tag, vip, queue_priority_at FROM tournament_teams WHERE tournament_id = ? AND status = 'waitlisted' ${QUEUE_ORDER} LIMIT ${Number(limit) || 5}`, [t.id]);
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
            SELECT gt.group_id, g.group_number FROM tournament_group_teams gt JOIN tournament_groups g ON g.id = gt.group_id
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
            // After teams staff put first: teams that picked this group's day, then teams
            // that didn't pick days at all, then teams that said they can't play it.
            const [next] = await q(conn, `
                SELECT tt.id FROM tournament_teams tt
                LEFT JOIN tournament_pick_rounds r ON r.tournament_id = tt.tournament_id AND r.stage_order = 1 AND r.status <> 'cancelled'
                WHERE tt.tournament_id = ? AND tt.status = 'waitlisted'
                ORDER BY (tt.queue_priority_at IS NULL), tt.queue_priority_at,
                    CASE
                        WHEN r.id IS NULL THEN 1
                        WHEN EXISTS (SELECT 1 FROM tournament_picks p WHERE p.round_id = r.id AND p.team_id = tt.id AND p.group_number = ?) THEN 0
                        WHEN EXISTS (SELECT 1 FROM tournament_picks p WHERE p.round_id = r.id AND p.team_id = tt.id) THEN 2
                        ELSE 1
                    END,
                    tt.vip DESC, tt.queued_at, tt.id
                LIMIT 1 FOR UPDATE
            `, [t.id, membership.group_number]);
            if (next) {
                replacementId = next.id;
                deadline = Date.now() + stage.checkin_replacement_minutes * 60000;
                await q(conn, "UPDATE tournament_teams SET status = 'accepted', status_reason = NULL, queue_priority_at = NULL WHERE id = ?", [next.id]);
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
        const reason = outcome.checkinRunning
            ? `A team didn't check in, so your team has been selected to take its place. **Check in ASAP** in your group's announcements channel: you have until <t:${Math.floor(outcome.deadline / 1000)}:t> (<t:${Math.floor(outcome.deadline / 1000)}:R>), or the spot goes to the next team.`
            : "A spot opened up and your team moved up from the waitlist.";
        emit("team", { tournament: t, team: replacement, status: "accepted", reason });
    }
    emit("checkin", { tournament: t, stageId: Number(stageId), kind: "changed" });
    emit("changed", { tournament: t });
    return { removed, replacement, groupId: outcome.groupId, deadline: outcome.deadline };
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
