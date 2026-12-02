import { q } from "./db.js";
import { MISSED_REASON } from "./checkin.js";

// Statistics: how a tournament went (sign-ups through to the last stage) and how the
// server's tournaments compare, so staff can see whether interest is growing or fading.
// Bot teams (test mode) only count inside a test tournament, and test tournaments are
// left out of the server comparison.

const REMOVED_REASON = "Removed by an admin.";
const DAY = 24 * 60 * 60 * 1000;

const ms = value => (value == null ? null : value instanceof Date ? value.getTime() : new Date(value).getTime());
const dayKey = time => new Date(time).toISOString().slice(0, 10);
export const rate = (part, whole) => (whole ? part / whole : null);

export async function tournamentStats(t) {
    const withBots = Boolean(t.test_mode);
    const botFilter = withBots ? "" : " AND tt.is_bot = 0";
    const [teams, stages, members, played, checkins, games, players, returning, requests] = await Promise.all([
        q(null, `SELECT tt.id, tt.status, tt.status_reason, tt.vip, tt.draw_bumped, tt.registered_at
                 FROM tournament_teams tt WHERE tt.tournament_id = ?${botFilter}`, [t.id]),
        q(null, "SELECT id, stage_order, name, status FROM tournament_stages WHERE tournament_id = ? ORDER BY stage_order", [t.id]),
        q(null, `SELECT g.stage_id, gt.team_id FROM tournament_group_teams gt JOIN tournament_groups g ON g.id = gt.group_id
                 JOIN tournament_teams tt ON tt.id = gt.team_id WHERE g.tournament_id = ?${botFilter}`, [t.id]),
        q(null, `SELECT DISTINCT g.stage_id, r.team_id FROM tournament_results r JOIN tournament_groups g ON g.id = r.group_id
                 JOIN tournament_teams tt ON tt.id = r.team_id WHERE g.tournament_id = ?${botFilter}`, [t.id]),
        q(null, `SELECT c.stage_id, c.team_id, c.checked_in_at, c.is_replacement FROM tournament_checkins c
                 JOIN tournament_stages s ON s.id = c.stage_id JOIN tournament_teams tt ON tt.id = c.team_id WHERE s.tournament_id = ?${botFilter}`, [t.id]),
        q(null, `SELECT COUNT(DISTINCT r.group_id, r.game_number) AS games, COALESCE(SUM(r.kills), 0) AS kills
                 FROM tournament_results r JOIN tournament_groups g ON g.id = r.group_id WHERE g.tournament_id = ?`, [t.id]),
        q(null, `SELECT p.team_id, p.game_id, p.discord_id FROM tournament_players p JOIN tournament_teams tt ON tt.id = p.team_id
                 WHERE p.tournament_id = ?${botFilter}`, [t.id]),
        // Players (by game ID) who were on a team in one of the server's earlier tournaments.
        q(null, `SELECT COUNT(DISTINCT p.game_id) AS n FROM tournament_players p JOIN tournament_teams tt ON tt.id = p.team_id
                 WHERE p.tournament_id = ?${botFilter} AND EXISTS (
                   SELECT 1 FROM tournament_players p2 JOIN tournaments t2 ON t2.id = p2.tournament_id
                   JOIN tournament_teams tt2 ON tt2.id = p2.team_id
                   WHERE p2.game_id = p.game_id AND t2.guild_id = ? AND t2.id <> ? AND t2.created_at < ? AND t2.test_mode = 0 AND tt2.is_bot = 0)`,
        [t.id, t.guild_id, t.id, t.created_at]),
        q(null, "SELECT status, COUNT(*) AS n FROM tournament_roster_requests WHERE tournament_id = ? GROUP BY status", [t.id]),
    ]);

    const first = stages[0] ?? null;
    const setOf = (rows, stageId) => new Set(rows.filter(r => r.stage_id === stageId).map(r => r.team_id));
    const missed = teams.filter(x => x.status === "withdrawn" && x.status_reason === MISSED_REASON);
    const removed = teams.filter(x => x.status === "withdrawn" && x.status_reason === REMOVED_REASON);

    // A place: accepted now, in a first-stage group, or dropped from one (missed check-in, removed).
    const placed = new Set([
        ...teams.filter(x => x.status === "accepted").map(x => x.id),
        ...(first ? setOf(members, first.id) : []),
        ...missed.map(x => x.id), ...removed.map(x => x.id),
    ]);
    const firstCheckins = first ? checkins.filter(c => c.stage_id === first.id) : [];
    const usedCheckin = firstCheckins.length > 0 || missed.length > 0;
    const checkedIn = firstCheckins.filter(c => c.checked_in_at).length;

    const funnel = [
        { key: "signed", label: "Signed up", value: teams.length },
        { key: "placed", label: "Got a place", value: placed.size },
        ...(usedCheckin ? [{ key: "checkin", label: "Checked in", value: checkedIn }] : []),
        ...stages.map((s, i) => {
            const drawn = setOf(members, s.id);
            const done = s.status === "pending" ? drawn : setOf(played, s.id);
            return {
                key: `stage${s.stage_order}`, label: i === 0 ? `Played the ${s.name.toLowerCase()}` : `Reached the ${s.name.toLowerCase()}`,
                value: done.size, pending: s.status === "pending" && !drawn.size,
            };
        }),
    ];

    const count = status => teams.filter(x => x.status === status).length;
    const outcomes = [
        { label: "Denied", value: count("denied"), hint: "didn't pass verification" },
        { label: "Withdrew", value: count("withdrawn") - missed.length - removed.length, hint: "left before playing" },
        { label: "Missed check-in", value: missed.length, hint: "replaced from the waitlist" },
        { label: "Removed by staff", value: removed.length, hint: "after the draw" },
        { label: "Still on the waitlist", value: count("waitlisted"), hint: "never got a place" },
        { label: "Awaiting verification", value: count("pending"), hint: "not reviewed yet" },
    ].filter(x => x.value > 0);

    // Sign-ups per day, from the first to the last, with empty days kept.
    const times = teams.map(x => ms(x.registered_at)).filter(Boolean).sort((a, b) => a - b);
    const perDay = [];
    if (times.length) {
        const counts = new Map();
        for (const time of times) counts.set(dayKey(time), (counts.get(dayKey(time)) ?? 0) + 1);
        for (let d = Date.parse(dayKey(times[0])); d <= Date.parse(dayKey(times.at(-1))) && perDay.length < 120; d += DAY) {
            perDay.push({ day: dayKey(d), value: counts.get(dayKey(d)) ?? 0 });
        }
    }
    const fullAt = times.length >= t.max_teams ? times[t.max_teams - 1] : null;

    const approved = requests.find(r => r.status === "approved")?.n ?? 0;
    const unique = new Set(players.map(p => p.game_id)).size;
    return {
        teams: teams.length,
        funnel,
        outcomes,
        perDay,
        firstSignup: times[0] ?? null,
        fillTime: fullAt ? fullAt - times[0] : null,
        checkin: usedCheckin ? { expected: firstCheckins.length + missed.length, checkedIn, missed: missed.length } : null,
        waitlist: { movedUp: checkins.filter(c => c.is_replacement).length, bumped: teams.filter(x => x.draw_bumped).length },
        vip: teams.filter(x => x.vip).length,
        rosterChanges: Number(approved),
        players: {
            unique,
            discord: new Set(players.map(p => p.discord_id).filter(Boolean)).size,
            returning: Number(returning[0]?.n ?? 0),
            perTeam: teams.length ? players.length / teams.length : 0,
        },
        games: { played: Number(games[0]?.games ?? 0), kills: Number(games[0]?.kills ?? 0) },
    };
}

// One row per real tournament in the server, oldest first, with the numbers that show
// interest: sign-ups, how many got to play, and new against returning players.
export async function guildStats(guildId) {
    const tournaments = await q(null, "SELECT * FROM tournaments WHERE guild_id = ? AND test_mode = 0 ORDER BY created_at, id", [guildId]);
    const rows = [];
    for (const t of tournaments) {
        const s = await tournamentStats(t);
        const firstStage = s.funnel.find(f => f.key.startsWith("stage"));
        rows.push({
            t,
            signups: s.teams,
            placed: s.funnel.find(f => f.key === "placed").value,
            played: firstStage && !firstStage.pending ? firstStage.value : null,
            players: s.players.unique,
            returning: s.players.returning,
            newPlayers: s.players.unique - s.players.returning,
            fill: rate(s.teams, t.max_teams),
            showRate: s.checkin ? rate(s.checkin.checkedIn, s.checkin.expected) : null,
        });
    }
    return { rows, trend: interestTrend(rows) };
}

// The latest tournament with sign-ups against the average of up to three before it.
export function interestTrend(rows) {
    const withSignups = rows.filter(r => r.signups > 0 && r.t.status !== "draft");
    if (withSignups.length < 2) return null;
    const latest = withSignups.at(-1);
    const before = withSignups.slice(-4, -1);
    const avg = key => before.reduce((n, r) => n + r[key], 0) / before.length;
    const change = (now, then) => (then ? (now - then) / then : null);
    const signups = change(latest.signups, avg("signups"));
    return {
        latest,
        compared: before.length,
        signups,
        players: change(latest.players, avg("players")),
        returningRate: rate(latest.returning, latest.players),
        direction: signups == null ? "steady" : signups <= -0.15 ? "down" : signups >= 0.15 ? "up" : "steady",
    };
}
