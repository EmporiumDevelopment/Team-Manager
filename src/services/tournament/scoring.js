// Pure scoring for battle-royale groups. Default is the standard PUBG Mobile esports
// table; later this can become a per-tournament setting.

export const PLACEMENT_POINTS = { 1: 10, 2: 6, 3: 5, 4: 4, 5: 3, 6: 2, 7: 1, 8: 1 };
export const KILL_POINTS = 1;

export function placementPoints(placement) {
    return PLACEMENT_POINTS[placement] ?? 0;
}

// teamIds: teams in the group. results: [{ team_id, game_number, placement, kills }].
// Ranking: total points, then chicken dinners, placement points, kills, and finally
// the placement in the most recent game played.
export function computeStandings(teamIds, results) {
    const rows = new Map(teamIds.map(id => [id, {
        teamId: id, games: 0, wins: 0, placementPoints: 0, kills: 0, total: 0, lastPlacement: null, lastGame: 0, byGame: {},
    }]));

    for (const r of results) {
        const row = rows.get(r.team_id);
        if (!row) continue;
        const pts = placementPoints(r.placement);
        row.games++;
        row.wins += r.placement === 1 ? 1 : 0;
        row.placementPoints += pts;
        row.kills += r.kills;
        row.total += pts + r.kills * KILL_POINTS;
        row.byGame[r.game_number] = { placement: r.placement, kills: r.kills, points: pts + r.kills * KILL_POINTS };
        if (r.game_number > row.lastGame) {
            row.lastGame = r.game_number;
            row.lastPlacement = r.placement;
        }
    }

    return [...rows.values()].sort(compareRows).map((row, i) => ({ ...row, rank: i + 1 }));
}

export function compareRows(a, b) {
    return b.total - a.total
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
        standings.forEach((row, i) => (i < advancePerGroup ? qualified : rest).push(row));
    }
    rest.sort(compareRows);
    return [...qualified, ...rest.slice(0, wildcards)].map(row => row.teamId);
}
