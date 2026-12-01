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

// Based on the information embed used for the Zero Esport x 6PM Esports tour, adapted to
// how this bot runs registration, check-in and the waitlist. Bracketed bits are for staff to fill in.
export function presetInfo(t) {
    return [
        "__**REGISTRATION**__",
        "> • *Register your team with the **Register team** button on the sign-up message*",
        `> • *The first **${t.max_teams}** teams get a slot, everyone after that goes on the waitlist*`,
        `> • *Teams need ${t.min_players}-${t.max_players} players and at least ${t.min_tagged_players} wearing the team tag*`,
        "",
        "__**CHECK-IN AND WAITLIST**__",
        "> • *Check-in opens in your group's announcements channel before your games* - **your slot will be removed if you don't check in in time!**",
        "> • **Waitlisted** *teams move up into any free slots* **(VIP tickets go first)**",
        "",
        "__**QUALIFIED TO THE NEXT STAGE?**__",
        "> • *Qualified teams are moved into the next stage automatically*",
        "> • *Your new group, role and channels are given to your captain when the next stage is drawn*",
        "",
        "__**ROOM SETTINGS**__",
        "> • Server: Europe",
        "> • Mode: TPP Squad",
        "> • 1.1x Zone speed and damage",
        "> • 2x Loot",
        "> • No sound visualisation",
        "",
        "__**PRIZEPOOL [total]**__",
        "> 🥇 **[1st]**",
        "> 🥈 **[2nd]**",
        "> 🥉 **[3rd]**",
        "> *MVP of the Grand final - [prize]*",
        "> Prizepool will be paid out via PayPal to the winners within two weeks after the Grand final!",
        "",
        "__**VIP-SLOTS**__",
        "> `[price] for Group stage`",
        "> `[price] for Quarter finals`",
        "> `[price] for Semi finals`",
        "> `[price] for Finals`",
        "> *Press **Buy VIP slot** on the VIP message to open a ticket - first come, first served!*",
    ].join("\n");
}

export const MESSAGE_KINDS = {
    rules: { label: "Rules", emoji: "📜", preset: presetRules },
    info: { label: "Information", emoji: "ℹ️", preset: presetInfo },
};
