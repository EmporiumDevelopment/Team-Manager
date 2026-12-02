// Pure placement of teams into groups from the days (groups) each one can play.
//
// Teams are seated one at a time in priority order. A team goes into whichever of its
// groups has the fewest teams; when all of them are full, teams already seated are
// shuffled along to another of their own groups if that frees a seat (so a team with
// one possible day is never blocked by a flexible team that could have gone elsewhere).
// A team that still doesn't fit is left out. At the end, flexible teams are moved from
// the fullest groups to emptier ones so group sizes come out as even as the picks allow.

// Priority: VIP (paid places) first, then the fewest days, then whoever picked first.
export function byPriority(a, b) {
    return (Number(Boolean(b.vip)) - Number(Boolean(a.vip)))
        || (a.picks.length - b.picks.length)
        || ((a.pickedAt ?? Infinity) - (b.pickedAt ?? Infinity));
}

function shuffled(items, random) {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
}

function makeState(groupCount, capacity, random) {
    const members = Array.from({ length: groupCount + 1 }, () => []); // 1-based group numbers
    const where = new Map();
    const picksOf = new Map();
    const size = g => members[g].length;
    const move = (id, to) => {
        const from = where.get(id);
        if (from) members[from].splice(members[from].indexOf(id), 1);
        members[to].push(id);
        where.set(id, to);
    };
    // Follows the chain back from `target`: each team on it moves into the group after it.
    const shift = (parent, target) => {
        let step = parent.get(target);
        while (step) {
            move(step.team, target);
            target = step.group;
            step = parent.get(target);
        }
        return target;
    };

    // Shortest chain of moves that frees a seat in one of `starts` for team `id`.
    const augment = (id, starts) => {
        const parent = new Map();
        const queue = [];
        for (const g of starts) {
            if (!parent.has(g)) { parent.set(g, null); queue.push(g); }
        }
        while (queue.length) {
            const g = queue.shift();
            if (size(g) < capacity) {
                move(id, shift(parent, g));
                return true;
            }
            for (const other of members[g]) {
                for (const next of picksOf.get(other)) {
                    if (parent.has(next)) continue;
                    parent.set(next, { group: g, team: other });
                    queue.push(next);
                }
            }
        }
        return false;
    };

    const place = team => {
        const picks = [...new Set(team.picks)].filter(g => g >= 1 && g <= groupCount);
        if (!picks.length) return false;
        picksOf.set(team.id, picks);
        const open = picks.filter(g => size(g) < capacity);
        if (open.length) {
            const least = Math.min(...open.map(size));
            const choices = open.filter(g => size(g) === least);
            move(team.id, choices[Math.floor(random() * choices.length)]);
            return true;
        }
        if (augment(team.id, picks)) return true;
        picksOf.delete(team.id);
        return false;
    };

    // Moves teams along a chain from group `from` to a group at least two smaller.
    const evenOut = from => {
        const parent = new Map([[from, null]]);
        const queue = [from];
        while (queue.length) {
            const g = queue.shift();
            if (g !== from && size(g) <= size(from) - 2) {
                shift(parent, g);
                return true;
            }
            for (const team of members[g]) {
                for (const next of picksOf.get(team) ?? []) {
                    if (parent.has(next)) continue;
                    parent.set(next, { group: g, team });
                    queue.push(next);
                }
            }
        }
        return false;
    };

    const balance = () => {
        for (let guard = 0; guard < 10000; guard++) {
            const order = Array.from({ length: groupCount }, (_, i) => i + 1).sort((a, b) => size(b) - size(a));
            if (!order.some(g => evenOut(g))) return;
        }
    };

    return { members, place, balance };
}

// teams: [{ id, picks: [groupNumber], pickedAt, vip }]. Later stages also pass
// `reserves` (the next best teams, best first) and `reserveSeats` (how many of them
// may come in; by default as many as teams that didn't fit).
// Returns { groups: [[teamId]] (index 0 is group 1), placed, unplaced (priority order), reservesIn }.
export function placeTeams(teams, groupCount, capacity, { random = Math.random, reserves = [], reserveSeats = null } = {}) {
    const state = makeState(groupCount, capacity, random);
    const placed = [];
    const unplaced = [];
    // Shuffled first, so teams the priority can't tell apart (no picks) come in at random.
    for (const team of shuffled(teams, random).sort(byPriority)) (state.place(team) ? placed : unplaced).push(team.id);

    const reservesIn = [];
    let seats = reserveSeats ?? unplaced.length;
    for (const team of reserves) {
        if (seats <= 0) break;
        if (state.place(team)) { reservesIn.push(team.id); seats--; }
    }

    state.balance();
    return { groups: state.members.slice(1).map(m => [...m]), placed, unplaced, reservesIn };
}
