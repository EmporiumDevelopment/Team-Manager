import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, PermissionsBitField } from "discord.js";
import { tournamentEvents } from "../services/tournament/events.js";
import { getTournament, setChannels, teamCounts, STATUS_LABELS } from "../services/tournament/tournaments.js";
import { getStageStandings, setGroupMessage } from "../services/tournament/results.js";
import { getStructure } from "../services/tournament/draw.js";
import { syncAllCaptainRoles, syncTeamCaptainRole } from "./captainRoles.js";

// Discord side of the tournament system: the public sign-up message, captain DMs and
// published standings. Reacts to service events (services/tournament/events.js), so
// actions taken on the panel and by slash commands get the same follow-ups.

export const SIGNUP_PREFIX = "tsign";
const COLOUR = 0x9D00FF;

// A channel problem the admin can fix (wrong server, missing permissions).
export class PostError extends Error {}

export function signupMessage(t, counts) {
    const open = t.status === "registration";
    const lines = [
        `**Status:** ${STATUS_LABELS[t.status]}`,
        `**Slots:** ${counts.accepted}/${t.max_teams} accepted` + (counts.waitlisted ? ` · ${counts.waitlisted} on the waitlist` : ""),
        "",
        "**Requirements**",
        `> ${t.min_players}-${t.max_players} players (${t.min_players} + ${t.max_players - t.min_players} subs), each with in-game name and player ID`,
        `> At least ${t.min_tagged_players} players with the team tag in their in-game name`,
        "> Account level 30+, no emulator, not banned in game or by us",
        "> The captain must be in this server",
        "",
        open
            ? "Press **Register team** to sign up. An admin verifies every team before it gets a slot. Rosters can be edited until registration closes."
            : "Registration is closed. Captains can still check their team with **My team**.",
    ];
    const embed = new EmbedBuilder().setColor(COLOUR).setTitle(t.name).setDescription(lines.join("\n"));
    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`${SIGNUP_PREFIX}:register:${t.id}`).setLabel("Register team").setEmoji("📝")
            .setStyle(ButtonStyle.Success).setDisabled(!open),
        new ButtonBuilder().setCustomId(`${SIGNUP_PREFIX}:myteam:${t.id}`).setLabel("My team").setEmoji("👥").setStyle(ButtonStyle.Secondary),
    );
    return { embeds: [embed], components: [row] };
}

function canPost(channel) {
    const perms = channel?.permissionsFor?.(channel.guild.members.me);
    return Boolean(perms?.has([
        PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.SendMessages, PermissionsBitField.Flags.EmbedLinks,
    ]));
}

// Posts a fresh sign-up message (removing the previous one if it still exists).
export async function postSignupMessage(client, t, channelId) {
    const channel = await client.channels.fetch(channelId).catch(() => null);
    if (!channel?.isTextBased() || channel.guildId !== t.guild_id) throw new PostError("That channel isn't in this server.");
    if (!canPost(channel)) throw new PostError(`I can't post in #${channel.name} (need View Channel, Send Messages, Embed Links).`);

    await deleteMessage(client, t.signup_channel_id, t.signup_message_id);
    const message = await channel.send(signupMessage(t, await teamCounts(t.id)));
    await setChannels(t.id, { signup_channel_id: channel.id, signup_message_id: message.id });
    return message;
}

async function deleteMessage(client, channelId, messageId) {
    if (!channelId || !messageId) return;
    const channel = await client.channels.fetch(channelId).catch(() => null);
    await channel?.messages?.delete(messageId).catch(() => {});
}

export async function refreshSignupMessage(client, tournamentId, guildId) {
    const t = await getTournament(tournamentId, guildId);
    if (!t?.signup_channel_id || !t.signup_message_id) return;
    const channel = await client.channels.fetch(t.signup_channel_id).catch(() => null);
    const message = await channel?.messages?.fetch(t.signup_message_id).catch(() => null);
    if (!message) {
        await setChannels(t.id, { signup_message_id: null });
        return;
    }
    await message.edit(signupMessage(t, await teamCounts(t.id)));
}

// ---------- captain DMs ----------

const STATUS_DMS = {
    accepted: (team, t) => `✅ Your team **${team.name}** has been accepted into **${t.name}**.`,
    waitlisted: (team, t) => `⏳ Your team **${team.name}** passed verification for **${t.name}**, but all slots are taken, so it's on the waitlist. You'll get a message if a slot opens up.`,
    denied: (team, t) => `❌ Your team **${team.name}** was denied for **${t.name}**.`,
    withdrawn: (team, t) => `Your team **${team.name}** has been withdrawn from **${t.name}**.`,
};

export async function dmCaptain(client, team, text) {
    const user = await client.users.fetch(team.captain_discord_id).catch(() => null);
    await user?.send(text).catch(() => {}); // DMs closed: nothing we can do
}

// ---------- published standings ----------

function standingsEmbed(t, stage, group) {
    const header = "#   Team                  WWCD  Pl.  Kills  Total";
    const rows = group.standings.map(row => {
        const name = (row.team?.name ?? "?").slice(0, 20).padEnd(20);
        return `${String(row.rank).padStart(2)}  ${name}  ${String(row.wins).padStart(4)}  ${String(row.placementPoints).padStart(3)}  ${String(row.kills).padStart(5)}  ${String(row.total).padStart(5)}`;
    });
    const title = stage.group_count > 1 ? `${t.name} · ${stage.name} · Group ${group.group_number}` : `${t.name} · ${stage.name}`;
    return new EmbedBuilder()
        .setColor(COLOUR)
        .setTitle(title.slice(0, 256))
        .setDescription(`\`\`\`\n${[header, ...rows].join("\n")}\n\`\`\``)
        .setFooter({ text: `${group.resultCount ? "Results after the games played so far" : "No results yet"} · Pl. = placement points` })
        .setTimestamp();
}

// Public: post or update one message per group. Otherwise: remove anything posted.
export async function syncStandings(client, t, stageId) {
    const stage = await getStageStandings(t, stageId);
    const channel = t.results_channel_id ? await client.channels.fetch(t.results_channel_id).catch(() => null) : null;

    for (const group of stage.groups) {
        if (stage.results_visibility !== "public" || !channel) {
            if (group.results_message_id) {
                await deleteMessage(client, t.results_channel_id, group.results_message_id);
                await setGroupMessage(group.id, null);
            }
            continue;
        }
        const payload = { embeds: [standingsEmbed(t, stage, group)] };
        const existing = group.results_message_id ? await channel.messages.fetch(group.results_message_id).catch(() => null) : null;
        if (existing) {
            await existing.edit(payload);
        } else {
            const sent = await channel.send(payload);
            await setGroupMessage(group.id, sent.id);
        }
    }
}

// Results channel changed: drop messages from the old channel and republish public stages.
export async function republishAll(client, t, oldChannelId) {
    const stages = await getStructure(t.id);
    for (const stage of stages) {
        for (const group of stage.groups) {
            if (group.results_message_id) {
                await deleteMessage(client, oldChannelId, group.results_message_id);
                await setGroupMessage(group.id, null);
            }
        }
        if (stage.results_visibility === "public") await syncStandings(client, t, stage.id);
    }
}

// ---------- wiring ----------

export function attachTournamentDiscord(client) {
    const pending = new Map();
    const debounce = (key, fn) => {
        clearTimeout(pending.get(key));
        pending.set(key, setTimeout(() => {
            pending.delete(key);
            fn().catch(error => console.error(`[tournament] ${key} failed:`, error));
        }, 1500));
    };

    // Captain role changes run one at a time per tournament so quick accepts can't race.
    const roleQueues = new Map();
    const queueRoles = (tournamentId, fn) => {
        const next = (roleQueues.get(tournamentId) ?? Promise.resolve())
            .then(fn)
            .catch(error => console.error(`[tournament] Captain role sync failed for tournament ${tournamentId}:`, error));
        roleQueues.set(tournamentId, next);
    };

    tournamentEvents.on("changed", ({ tournament }) => {
        debounce(`signup:${tournament.id}`, () => refreshSignupMessage(client, tournament.id, tournament.guild_id));
        if (["completed", "cancelled"].includes(tournament.status)) {
            queueRoles(tournament.id, () => syncAllCaptainRoles(client, tournament.id, tournament.guild_id));
        }
    });

    tournamentEvents.on("captainRole", ({ tournament }) => {
        queueRoles(tournament.id, () => syncAllCaptainRoles(client, tournament.id, tournament.guild_id));
    });

    tournamentEvents.on("results", ({ tournament, stageId }) => {
        debounce(`results:${stageId}`, async () => {
            const t = await getTournament(tournament.id, tournament.guild_id);
            if (t) await syncStandings(client, t, stageId);
        });
    });

    tournamentEvents.on("team", ({ tournament, team, status, reason }) => {
        queueRoles(tournament.id, () => syncTeamCaptainRole(client, tournament.id, tournament.guild_id, team.id));
        const text = STATUS_DMS[status]?.(team, tournament);
        if (!text) return;
        dmCaptain(client, team, reason ? `${text}\n> ${reason}` : text).catch(() => {});
    });

    tournamentEvents.on("request", ({ tournament, team, approved }) => {
        // An approved edit can change the captain: move the role with it.
        if (approved) queueRoles(tournament.id, () => syncTeamCaptainRole(client, tournament.id, tournament.guild_id, team.id));
        dmCaptain(client, team, approved
            ? `✅ Your roster change for **${team.name}** in **${tournament.name}** was approved.`
            : `❌ Your roster change for **${team.name}** in **${tournament.name}** was denied. Your previous roster still stands.`,
        ).catch(() => {});
    });
}
