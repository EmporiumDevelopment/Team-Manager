// Starting text for a new tournament's rules and information embeds. Admins edit
// both on the panel; these only fill them in when the tournament is created (or
// for tournaments made before the texts existed).

export const MESSAGE_LIMIT = 4000; // Discord allows 4096 in an embed description

// Based on the rules used for earlier 6pm Esports tournaments.
export function presetRules(t) {
    const tags = t.min_tagged_players;
    return [
        "> ✅ Min 3 players",
        `> ✅ Min ${tags} tags`,
        "> ✅ Min level 30 account",
        "> ✅ Fist",
        "> ❌ Emergency pickup",
        "> ❌ Emulators",
        "> ❌ Bugs / Cheat / Teaming",
        "> ❌ Flare gun",
        "> ❌ Self revive",
        "> 🎥 *At least 2 players in the team have to record games!*",
        "",
        "__**PENALTIES**__",
        `> 🔴 Less than ${tags} tags: \`Kick\``,
        "> 🔴 Less than 3 players: `Kick`",
        "> 🔴 Using self revive: `No points for that game`",
        "> 🔴 Late unconfirmation: `Ban for the rest of the tournament`",
        "> 🔴 Missing __any__ games: `Ban for the rest of the tournament`",
        "> 🔴 No recordings: `Disqualification from the tournament`",
    ].join("\n");
}

export function presetInfo(t) {
    return [
        "**Format**",
        `• Battle royale, up to ${t.teams_per_group} teams per group`,
        `• ${t.games_per_stage} games per stage`,
        "• The best teams of each group go through to the next stage",
        "",
        "**Schedule**",
        "• Registration: *add dates*",
        "• Games: *add dates and times*",
        "",
        "**Prizes**",
        "• *add the prize pool*",
    ].join("\n");
}

export const MESSAGE_KINDS = {
    rules: { label: "Rules", emoji: "📜", preset: presetRules },
    info: { label: "Information", emoji: "ℹ️", preset: presetInfo },
};
