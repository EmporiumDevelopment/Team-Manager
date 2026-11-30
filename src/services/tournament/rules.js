// Pure roster rules for tournament sign-ups and roster edits: no Discord, no database.
// The checks that need the database (ban list, players already on another team, team
// name taken) live in teams.js and reuse these helpers.

export const LIMITS = { teamName: 50, tag: 12, ign: 50, logoUrl: 500 };

// PUBG Mobile character IDs are numeric (usually 10-11 digits).
export const GAME_ID_PATTERN = /^\d{5,15}$/;

// Small-capital letters (ᴀʙᴄ…) aren't folded by NFKC, so map them by hand.
const SMALL_CAPS = {
    "ᴀ": "a", "ʙ": "b", "ᴄ": "c", "ᴅ": "d", "ᴇ": "e", "ꜰ": "f", "ɢ": "g", "ʜ": "h", "ɪ": "i",
    "ᴊ": "j", "ᴋ": "k", "ʟ": "l", "ᴍ": "m", "ɴ": "n", "ᴏ": "o", "ᴘ": "p", "ǫ": "q", "ʀ": "r",
    "ꜱ": "s", "ᴛ": "t", "ᴜ": "u", "ᴠ": "v", "ᴡ": "w", "ʏ": "y", "ᴢ": "z",
};
const SMALL_CAPS_PATTERN = new RegExp(`[${Object.keys(SMALL_CAPS).join("")}]`, "gu");

// Folds the decorative letters common in PUBG names (𝐁𝐨𝐥𝐝, 𝓈𝒸𝓇𝒾𝓅𝓉, Ⓒⓘⓡⓒⓛⓔⓓ, ｆｕｌｌｗｉｄｔｈ,
// ꜱᴍᴀʟʟ ᴄᴀᴘꜱ) to plain lowercase and drops spaces / zero-width characters, so
// "6PM" matches "𝟔𝐏𝐌ツJohn" and "6ᴘᴍ john".
export function normalizeName(text) {
    return String(text ?? "")
        .normalize("NFKC")
        .replace(SMALL_CAPS_PATTERN, ch => SMALL_CAPS[ch])
        .toLowerCase()
        .replace(/[\s\u200B-\u200D\u2060\uFEFF]/g, "");
}

export function ignHasTag(ign, tag) {
    const cleanTag = normalizeName(tag);
    return cleanTag.length > 0 && normalizeName(ign).includes(cleanTag);
}

export function isValidLogoUrl(url) {
    if (!url) return true;
    try {
        const parsed = new URL(url);
        return (parsed.protocol === "https:" || parsed.protocol === "http:") && url.length <= LIMITS.logoUrl;
    } catch {
        return false;
    }
}

// Shape checks every roster must pass. `settings` is the tournament row (min_players,
// max_players, min_tagged_players). Returns a list of human-readable problems.
export function checkRoster(roster, settings) {
    const problems = [];
    const name = roster.name?.trim() ?? "";
    const tag = roster.tag?.trim() ?? "";
    const players = roster.players ?? [];

    if (name.length < 2 || name.length > LIMITS.teamName) problems.push(`Team name must be 2-${LIMITS.teamName} characters.`);
    if (!tag || tag.length > LIMITS.tag) problems.push(`Team tag must be 1-${LIMITS.tag} characters.`);
    if (!isValidLogoUrl(roster.logoUrl)) problems.push("Logo must be a valid http(s) link.");
    if (!roster.captainId) problems.push("Pick a captain.");

    if (players.length < settings.min_players || players.length > settings.max_players) {
        problems.push(`A team needs ${settings.min_players}-${settings.max_players} players (you have ${players.length}).`);
    }

    const seenIds = new Set();
    const seenIgns = new Set();
    for (const [i, player] of players.entries()) {
        const label = `Player ${i + 1}`;
        if (!player.ign?.trim() || player.ign.length > LIMITS.ign) problems.push(`${label}: in-game name must be 1-${LIMITS.ign} characters.`);
        if (!GAME_ID_PATTERN.test(player.gameId ?? "")) problems.push(`${label}: player ID must be 5-15 digits.`);
        if (seenIds.has(player.gameId)) problems.push(`${label}: player ID ${player.gameId} is listed twice.`);
        const ignKey = normalizeName(player.ign);
        if (ignKey && seenIgns.has(ignKey)) problems.push(`${label}: in-game name "${player.ign}" is listed twice.`);
        seenIds.add(player.gameId);
        seenIgns.add(ignKey);
    }

    const tagged = players.filter(p => ignHasTag(p.ign, tag)).length;
    if (tag && tagged < settings.min_tagged_players) {
        problems.push(`At least ${settings.min_tagged_players} players need the team tag "${tag}" in their in-game name (${tagged} do).`);
    }

    return problems;
}
