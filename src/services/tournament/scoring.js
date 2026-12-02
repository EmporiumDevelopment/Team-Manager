// Pure scoring for battle-royale groups. Each tournament has its own placement points
// (for 1st, 2nd, 3rd, ...) and points per kill; the default is the standard PUBG
// Mobile esports table.

export const DEFAULT_PLACEMENT_POINTS = "10,6,5,4,3,2,1,1";
export const PLACEMENT_POINTS = { 1: 10, 2: 6, 3: 5, 4: 4, 5: 3, 6: 2, 7: 1, 8: 1 };
export const KILL_POINTS = 1;
export const DEFAULT_SCORING = { placement: PLACEMENT_POINTS, kill: KILL_POINTS };

// "10,6,5,4,3,2,1,1" -> { 1: 10, 2: 6, ... }. Throws on anything malformed.
export function parsePlacementPoints(text) {
    const parts = String(text ?? "").split(/[\s,]+/).filter(Boolean);
    if (!parts.length || parts.length > 25) throw new Error("Placement points need 1-25 numbers, e.g. 10,6,5,4,3,2,1,1.");
    const table = {};
    parts.forEach((part, i) => {
        const n = Number(part);
        if (!Number.isInteger(n) || n < 0 || n > 100) throw new Error(`Placement points: "${part}" isn't a whole number from 0 to 100.`);
        table[i + 1] = n;
    });
    return table;
}

// The scoring a tournament uses (falls back to the default if the stored value is bad).
export function scoringFor(t) {
    try {
        return { placement: parsePlacementPoints(t?.placement_points ?? DEFAULT_PLACEMENT_POINTS), kill: Number(t?.kill_points ?? KILL_POINTS) };
    } catch {
        return DEFAULT_SCORING;
    }
}

export function placementPoints(placement, scoring = DEFAULT_SCORING) {
    return scoring.placement[placement] ?? 0;
}

// teamIds: teams in the group. results: [{ team_id, game_number, placement, kills }].
// penalties: [{ team_id, kind, points, game_number }] (see penalties.js): "points" takes
// points off, "game" scores nothing for that game, "dq" puts the team last for good.
// Ranking: total points, then chicken dinners, placement points, kills, and finally
// the placement in the most recent game played. Disqualified teams always come last.
export function computeStandings(teamIds, results, scoring = DEFAULT_SCORING, penalties = []) {
    const rows = new Map(teamIds.map(id => [id, {
        teamId: id, games: 0, wins: 0, placementPoints: 0, kills: 0, total: 0, lastPlacement: null, lastGame: 0, byGame: {},
        penalty: 0, dq: false, penalties: [],
    }]));

    for (const r of results) {
        const row = rows.get(r.team_id);
        if (!row) continue;
        const pts = placementPoints(r.placement, scoring);
        const killPts = r.kills * scoring.kill;
        row.games++;
        row.wins += r.placement === 1 ? 1 : 0;
        row.placementPoints += pts;
        row.kills += r.kills;
        row.total += pts + killPts;
        row.byGame[r.game_number] = { placement: r.placement, kills: r.kills, points: pts + killPts };
        if (r.game_number > row.lastGame) {
            row.lastGame = r.game_number;
            row.lastPlacement = r.placement;
        }
    }

    for (const p of penalties) {
        const row = rows.get(p.team_id);
        if (!row) continue;
        row.penalties.push(p);
        if (p.kind === "dq") {
            row.dq = true;
        } else if (p.kind === "points") {
            row.penalty += Math.max(0, Number(p.points) || 0);
        } else if (p.kind === "game") {
            const game = row.byGame[p.game_number];
            if (game && !game.voided) {
                game.voided = true;
                row.penalty += game.points;
            }
        }
    }
    for (const row of rows.values()) row.total -= row.penalty;

    return [...rows.values()].sort(compareRows).map((row, i) => ({ ...row, rank: i + 1 }));
}

export function compareRows(a, b) {
    return Number(Boolean(a.dq)) - Number(Boolean(b.dq))
        || b.total - a.total
        || b.wins - a.wins
        || b.placementPoints - a.placementPoints
        || b.kills - a.kills
        || (a.lastPlacement ?? 99) - (b.lastPlacement ?? 99);
}

// standingsByGroup: array of computeStandings() results. Returns qualifying team IDs:
// the top `advancePerGroup` of each group, then `wildcards` best of everyone else.
export function selectQualifiers(standingsByGroup, advancePerGroup, wildcards) {
    const qualified = [];
    const rest = [];
    for (const standings of standingsByGroup) {
        standings.filter(row => !row.dq).forEach((row, i) => (i < advancePerGroup ? qualified : rest).push(row));
    }
    rest.sort(compareRows);
    return [...qualified, ...rest.slice(0, wildcards)].map(row => row.teamId);
}
