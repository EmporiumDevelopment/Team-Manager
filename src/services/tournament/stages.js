// Pure stage planning and group splitting for battle-royale tournaments.
//
// Stages are worked out backwards from a single-lobby final, doubling the number of
// lobbies each step (Finals 1, Semi-finals 2, Quarter-finals 4, ...). Whatever is
// needed to fit every team at the start becomes the group stage:
//
//   ≤16 teams   Finals
//   17-32       Group stage (2) -> Finals
//   33-64       Group stage (3-4) -> Semi-finals (2) -> Finals
//   65-128      Group stage (5-8) -> Quarter-finals (4) -> Semi-finals -> Finals
//
// From each stage the top `advancePerGroup` of every group go through, and any slots
// left over when that doesn't divide evenly go to the best non-qualifiers (wildcards).

const KNOCKOUT_NAMES = { 1: "Finals", 2: "Semi-finals", 4: "Quarter-finals" };

function knockoutName(lobbies) {
    return KNOCKOUT_NAMES[lobbies] ?? `Round of ${lobbies} lobbies`;
}

export function planStages(teamCount, teamsPerGroup, gamesPerStage) {
    if (teamCount < 2) return [];
    const firstLobbies = Math.ceil(teamCount / teamsPerGroup);

    // Knockout lobby counts after the first stage: 1, 2, 4, ... each smaller than the first stage.
    const knockout = [];
    if (firstLobbies > 1) {
        knockout.push(1);
        while (knockout[knockout.length - 1] * 2 < firstLobbies) knockout.push(knockout[knockout.length - 1] * 2);
        knockout.reverse(); // largest first
    }

    const lobbyCounts = [firstLobbies, ...knockout];
    return lobbyCounts.map((groupCount, i) => {
        const next = lobbyCounts[i + 1];
        const nextSlots = next ? next * teamsPerGroup : 0;
        const advancePerGroup = next ? Math.floor(nextSlots / groupCount) : 0;
        return {
            name: i === 0 && firstLobbies > 1 ? "Group stage" : knockoutName(groupCount),
            groupCount,
            advancePerGroup,
            wildcards: next ? nextSlots - advancePerGroup * groupCount : 0,
            games: gamesPerStage,
        };
    });
}

export function shuffle(items, random = Math.random) {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
}

// Randomly deals teams into `groupCount` groups whose sizes differ by at most one.
export function splitIntoGroups(teamIds, groupCount, random = Math.random) {
    const groups = Array.from({ length: groupCount }, () => []);
    shuffle(teamIds, random).forEach((id, i) => groups[i % groupCount].push(id));
    return groups;
}
