import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, PermissionsBitField } from "discord.js";
import { tournamentEvents } from "../services/tournament/events.js";
import { getTournament, messageText, setChannels, teamCounts, STATUS_LABELS } from "../services/tournament/tournaments.js";
import { MESSAGE_KINDS } from "../services/tournament/presets.js";
import { getStageStandings, setGroupMessage } from "../services/tournament/results.js";
import { getStructure } from "../services/tournament/draw.js";
import { syncAllCaptainRoles, syncTeamCaptainRole } from "./captainRoles.js";
import { announceGroups, buildStageSpaces, deleteAllSpaces, deleteSpaces, deleteStageSpaces, syncActiveStageRoles, syncSpaceViewers } from "./groupSpaces.js";
import { groupLabel } from "../services/tournament/groupNames.js";
import { isBotCaptain } from "../services/tournament/testMode.js";
import { getSchedule, scheduleText } from "../services/tournament/schedule.js";
import { cleanupVipTickets, refreshVipMessage } from "./vipTickets.js";
import { applyTournamentVisibility, messageCaptain, syncCaptainChat } from "./tournamentChannels.js";
import { supportButton } from "./supportTickets.js";
import { prizeText } from "../services/tournament/prizes.js";
import { getVipStages } from "../services/tournament/vip.js";
import { penaltyLabel } from "../services/tournament/penalties.js";
import { attachReminders } from "./reminders.js";
import { attachStaffReminders } from "./staffReminders.js";
import { reportFailure, requireChannel } from "./log.js";

// Discord side of the tournament system: the public sign-up message, captain DMs and
// published standings. Reacts to service events (services/tournament/events.js), so
// actions taken on the panel and by slash commands get the same follow-ups.

export const SIGNUP_PREFIX = "tsign";
const COLOUR = 0x9D00FF;

// A channel problem the admin can fix (wrong server, missing permissions).
export class PostError extends Error {}

export function signupMessage(t, counts) {
    const open = t.status === "registration";
    const stats = [
        `${open ? "🟢" : "🔴"} **${STATUS_LABELS[t.status]}**`,
        `👥 **${counts.accepted}/${t.max_teams}** teams`,
        counts.waitlisted ? `⏳ **${counts.waitlisted}** waitlisted` : null,
    ].filter(Boolean).join("  ·  ");
    const help = open
        ? "Press **Register team** to register a team.\nPress **My team** to manage a team you've already registered."
        : "Registration is closed.\nPress **My team** to view your team.";
    const contact = "Press **Contact staff** to talk to the staff privately about your team.";
    const embed = new EmbedBuilder().setColor(COLOUR).setTitle(t.test_mode ? `🧪 TEST · ${t.name}` : t.name).setDescription(`${stats}\n\n${help}\n${contact}`);
    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`${SIGNUP_PREFIX}:register:${t.id}`).setLabel("Register team").setEmoji("📝")
            .setStyle(ButtonStyle.Success).setDisabled(!open),
        new ButtonBuilder().setCustomId(`${SIGNUP_PREFIX}:myteam:${t.id}`).setLabel("My team").setEmoji("👥").setStyle(ButtonStyle.Secondary),
        supportButton(t),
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

// ---------- rules / information embeds ----------

// The rules / information / schedule message. Until the schedule has its own message
// in a schedule channel, the information message carries it.
async function tournamentMessagePayload(t, kind) {
    if (kind === "schedule") {
        const text = scheduleText(t, await getSchedule(t));
        if (!text) throw new PostError("The schedule is empty: add a stage first.");
        const embed = new EmbedBuilder().setColor(COLOUR).setTitle(`📅 Schedule · ${t.name}`.slice(0, 256)).setDescription(text);
        if (t.schedule_image_url) embed.setImage(t.schedule_image_url);
        if (t.schedule_footer) embed.setFooter({ text: t.schedule_footer });
        return { embeds: [embed] };
    }
    const { label, emoji } = MESSAGE_KINDS[kind];
    const embeds = [new EmbedBuilder()
        .setColor(COLOUR)
        .setTitle(`${emoji} ${label} · ${t.name}`.slice(0, 256))
        .setDescription(messageText(t, kind))];
    if (kind === "info") {
        // From Settings → Prize pool and the VIP slots page, so these never go stale.
        const prizes = prizeText(t);
        if (prizes) embeds.push(new EmbedBuilder().setColor(COLOUR).setTitle(`💰 Prize pool · ${t.name}`.slice(0, 256)).setDescription(prizes));
        const vip = await vipPricesText(t);
        if (vip) embeds.push(new EmbedBuilder().setColor(COLOUR).setTitle(`⭐ VIP slots · ${t.name}`.slice(0, 256)).setDescription(vip));
    }
    if (kind === "info" && !t.schedule_message_id) {
        const text = scheduleText(t, await getSchedule(t));
        if (text) embeds.push(new EmbedBuilder().setColor(COLOUR).setTitle(`📅 Schedule · ${t.name}`.slice(0, 256)).setDescription(text));
    }
    return { embeds: withinMessageLimit(embeds) };
}

// VIP slot prices for the information message, or null when none are for sale.
async function vipPricesText(t) {
    const stages = (await getVipStages(t)).filter(s => s.places > 0 && s.price);
    if (!stages.length) return null;
    const link = t.vip_channel_id && t.vip_message_id ? `https://discord.com/channels/${t.guild_id}/${t.vip_channel_id}/${t.vip_message_id}` : null;
    return [
        ...stages.map(s => `> \`${s.price}\` for ${s.name}`),
        "",
        `*Press **Buy VIP slot** on the ${link ? `[VIP message](${link})` : "VIP message"} to open a ticket. First come, first served!*`,
    ].join("\n");
}

// Discord allows 6000 characters over all of a message's embeds: keep the first ones that fit.
function withinMessageLimit(embeds) {
    let total = 0;
    return embeds.filter(embed => {
        const size = (embed.data.title?.length ?? 0) + (embed.data.description?.length ?? 0) + (embed.data.footer?.text?.length ?? 0);
        if (total + size > 5900) return false;
        total += size;
        return true;
    });
}

// Posts the rules or information embed to channelId, editing the existing message
// when it's already in that channel and moving it when the channel changed.
export async function postTournamentMessage(client, t, kind, channelId) {
    const channel = await client.channels.fetch(channelId).catch(() => null);
    if (!channel?.isTextBased() || channel.guildId !== t.guild_id) throw new PostError("That channel isn't in this server.");
    if (!canPost(channel)) throw new PostError(`I can't post in #${channel.name} (need View Channel, Send Messages, Embed Links).`);

    const payload = await tournamentMessagePayload(t, kind);
    const oldChannelId = t[`${kind}_channel_id`];
    const oldMessageId = t[`${kind}_message_id`];
    if (oldChannelId === channel.id && oldMessageId) {
        const existing = await channel.messages.fetch(oldMessageId).catch(() => null);
        if (existing) {
            await existing.edit(payload);
            return existing;
        }
    } else {
        await deleteMessage(client, oldChannelId, oldMessageId);
    }
    const message = await channel.send(payload);
    await setChannels(t.id, { [`${kind}_channel_id`]: channel.id, [`${kind}_message_id`]: message.id });
    return message;
}

// Takes the schedule message down; the information message carries the schedule again.
export async function removeScheduleMessage(client, t) {
    await deleteMessage(client, t.schedule_channel_id, t.schedule_message_id);
    await setChannels(t.id, { schedule_message_id: null });
    await refreshTournamentMessage(client, { ...t, schedule_message_id: null }, "info");
}

// After the text changes: update the posted message, if there is one.
export async function refreshTournamentMessage(client, t, kind) {
    const channelId = t[`${kind}_channel_id`];
    const messageId = t[`${kind}_message_id`];
    if (!channelId || !messageId) return false;
    const channel = await client.channels.fetch(channelId).catch(() => null);
    const message = await channel?.messages?.fetch(messageId).catch(() => null);
    if (!message) {
        await setChannels(t.id, { [`${kind}_message_id`]: null });
        return false;
    }
    await message.edit(await tournamentMessagePayload(t, kind));
    return true;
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

// Deletes the sign-up message and posted standings (used when a tournament is deleted).
export async function deleteTournamentMessages(client, t) {
    await deleteMessage(client, t.signup_channel_id, t.signup_message_id);
    await deleteMessage(client, t.vip_channel_id, t.vip_message_id);
    await deleteMessage(client, t.schedule_channel_id, t.schedule_message_id);
    for (const stage of await getStructure(t.id)) {
        for (const group of stage.groups) await deleteMessage(client, t.results_channel_id, group.results_message_id);
    }
}

// Announces that registration opened or closed on its schedule, in the tournament's
// announcements channel (if one is set), pinging its announcement role (if set).
export async function announceRegistration(client, t, action) {
    if (!t.announce_channel_id) return false;
    const channel = await requireChannel(client, t.announce_channel_id, "announcements");
    const counts = await teamCounts(t.id);
    const signup = t.signup_channel_id && t.signup_message_id
        ? `https://discord.com/channels/${t.guild_id}/${t.signup_channel_id}/${t.signup_message_id}` : null;
    const closes = t.registration_closes_at ? `<t:${Math.floor(Number(t.registration_closes_at) / 1000)}:F>` : null;
    const lines = action === "open"
        ? [
            `Registration for **${t.name}** is now **open**!`,
            "",
            `👥 **${t.max_teams}** slots${closes ? ` · closes ${closes}` : ""}`,
            signup ? `📝 Register your team here: ${signup}` : "📝 Use the Register team button on the sign-up message.",
        ]
        : [
            `Registration for **${t.name}** is now **closed**.`,
            "",
            `✅ **${counts.accepted}** teams accepted${counts.waitlisted ? ` · ⏳ ${counts.waitlisted} on the waitlist` : ""}${counts.pending ? ` · ${counts.pending} still being verified` : ""}`,
            "Thanks to everyone who signed up. Groups and game times follow soon.",
        ];
    const embed = new EmbedBuilder()
        .setColor(action === "open" ? 0x22C55E : COLOUR)
        .setTitle(`${action === "open" ? "📢 Registration open" : "🔒 Registration closed"} · ${t.name}`.slice(0, 256))
        .setDescription(lines.join("\n"))
        .setTimestamp();
    const role = t.announce_role_id;
    await channel.send({
        content: role ? (role === t.guild_id ? "@everyone" : `<@&${role}>`) : undefined,
        allowedMentions: role ? (role === t.guild_id ? { parse: ["everyone"] } : { roles: [role] }) : { parse: [] },
        embeds: [embed],
    });
    return true;
}

// ---------- captain DMs ----------

const STATUS_DMS = {
    accepted: (team, t) => `✅ Your team **${team.name}** has been accepted into **${t.name}**.`,
    waitlisted: (team, t) => `⏳ Your team **${team.name}** passed verification for **${t.name}**, but all slots are taken, so it's on the waitlist. You'll get a message if a slot opens up.`,
    denied: (team, t) => `❌ Your team **${team.name}** was denied for **${t.name}**.`,
    withdrawn: (team, t) => `Your team **${team.name}** has been withdrawn from **${t.name}**.`,
    captain: (team, t) => `👑 An organiser made you the captain of **${team.name}** in **${t.name}**. Use **My team** in the registration channel to manage it.`,
};

// DMs the captain, or pings them in captain-chat when their DMs are closed.
export async function dmCaptain(client, t, team, text) {
    if (team.is_bot || isBotCaptain(team.captain_discord_id)) return null; // test-mode bot team
    return messageCaptain(client, t, team.captain_discord_id, text);
}

// ---------- published standings ----------

function standingsEmbed(t, stage, group) {
    const header = "#   Team                  WWCD  Pl.  Kills  Total";
    const rows = group.standings.map(row => {
        const name = (row.dq ? `${(row.team?.name ?? "?").slice(0, 16)} DQ` : (row.team?.name ?? "?").slice(0, 20)).padEnd(20);
        const marker = row.penalty && !row.dq ? "*" : " ";
        return `${String(row.rank).padStart(2)}  ${name}  ${String(row.wins).padStart(4)}  ${String(row.placementPoints).padStart(3)}  ${String(row.kills).padStart(5)}  ${String(row.total).padStart(5)}${marker}`;
    });
    // Penalties under the table: "Team: -5 pts (reason)".
    const penalties = group.standings.flatMap(row => row.penalties.map(p => `• **${row.team?.name ?? "?"}**: ${penaltyLabel(p)} (${p.reason})`));
    const title = stage.group_count > 1 ? `${t.name} · ${stage.name} · ${groupLabel(stage, group)}` : `${t.name} · ${stage.name}`;
    return new EmbedBuilder()
        .setColor(COLOUR)
        .setTitle(title.slice(0, 256))
        .setDescription(`\`\`\`\n${[header, ...rows].join("\n")}\n\`\`\`${penalties.length ? `\n**Penalties**\n${penalties.join("\n")}` : ""}`.slice(0, 4096))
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
    const debounce = (key, tournament, what, fn) => {
        clearTimeout(pending.get(key));
        pending.set(key, setTimeout(() => {
            pending.delete(key);
            fn().catch(error => reportFailure(client, tournament, what, error));
        }, 1500));
    };

    // Captain role changes run one at a time per tournament so quick accepts can't race.
    const roleQueues = new Map();
    const queueRoles = (tournament, what, fn) => {
        const next = (roleQueues.get(tournament.id) ?? Promise.resolve())
            .then(fn)
            .catch(error => reportFailure(client, tournament, what, error));
        roleQueues.set(tournament.id, next);
    };

    tournamentEvents.on("changed", ({ tournament }) => {
        debounce(`signup:${tournament.id}`, tournament, "update the sign-up message", () => refreshSignupMessage(client, tournament.id, tournament.guild_id));
        if (["completed", "cancelled"].includes(tournament.status)) {
            queueRoles(tournament, "update the captain roles", () => syncAllCaptainRoles(client, tournament.id, tournament.guild_id));
            queueRoles(tournament, "remove the group channels", () => deleteAllSpaces(client, tournament.id, tournament.guild_id));
            // VIP tickets: saved to the panel, then the channels and the tickets category go.
            queueRoles(tournament, "close the VIP tickets", async () => {
                const fresh = await getTournament(tournament.id, tournament.guild_id);
                if (fresh) await cleanupVipTickets(client, fresh);
            });
        }
    });

    tournamentEvents.on("registration", ({ tournament, action }) => {
        // Opening makes the draft's staff-only channels public first, so the announcement is seen.
        (async () => {
            if (action === "open") await applyTournamentVisibility(client, tournament).catch(error => reportFailure(client, tournament, "make the channels public", error));
            await announceRegistration(client, tournament, action);
        })().catch(error => reportFailure(client, tournament, "announce the registration change", error));
    });

    // The VIP embed shows places left and the stage on sale: keep it current.
    const refreshVip = ({ tournament }) => debounce(`vip:${tournament.id}`, tournament, "update the VIP message", async () => {
        const fresh = await getTournament(tournament.id, tournament.guild_id);
        if (fresh) await refreshVipMessage(client, fresh);
    });
    for (const event of ["vip", "changed", "stageReady"]) tournamentEvents.on(event, refreshVip);

    // The information message shows the prize pool and VIP prices.
    const refreshInfo = ({ tournament }) => debounce(`info:${tournament.id}`, tournament, "update the information message", async () => {
        const fresh = await getTournament(tournament.id, tournament.guild_id);
        if (fresh) await refreshTournamentMessage(client, fresh, "info");
    });
    for (const event of ["prizes", "vip"]) tournamentEvents.on(event, refreshInfo);

    attachReminders();
    attachStaffReminders();

    tournamentEvents.on("schedule", ({ tournament }) => {
        debounce(`schedule:${tournament.id}`, tournament, "update the schedule message", async () => {
            const fresh = await getTournament(tournament.id, tournament.guild_id);
            if (!fresh) return;
            await refreshTournamentMessage(client, fresh, "schedule");
            await refreshTournamentMessage(client, fresh, "info");
        });
    });

    tournamentEvents.on("visibility", ({ tournament }) => {
        applyTournamentVisibility(client, tournament).catch(error => reportFailure(client, tournament, "change who can see the channels", error));
        queueRoles(tournament, "update who can see the group channels", () => syncSpaceViewers(client, tournament.id, tournament.guild_id));
    });

    tournamentEvents.on("captainRole", ({ tournament }) => {
        queueRoles(tournament, "update the captain roles", () => syncAllCaptainRoles(client, tournament.id, tournament.guild_id));
        syncCaptainChat(client, tournament).catch(error => reportFailure(client, tournament, "update who can see captain-chat", error));
    });

    tournamentEvents.on("results", ({ tournament, stageId }) => {
        debounce(`results:${stageId}`, tournament, "update the posted standings", async () => {
            const t = await getTournament(tournament.id, tournament.guild_id);
            if (t) await syncStandings(client, t, stageId);
        });
    });

    tournamentEvents.on("team", ({ tournament, team, status, reason }) => {
        queueRoles(tournament, "update a captain's role", () => syncTeamCaptainRole(client, tournament.id, tournament.guild_id, team.id));
        const text = STATUS_DMS[status]?.(team, tournament);
        if (!text) return;
        dmCaptain(client, tournament, team, reason ? `${text}\n> ${reason}` : text).catch(error => reportFailure(client, tournament, "message a captain", error));
    });

    // Group spaces: built when a stage's groups are drawn, removed when it ends.
    tournamentEvents.on("spacesObsolete", ({ tournament, spaces, resultMessageIds = [] }) => {
        queueRoles(tournament, "remove the old group channels", () => deleteSpaces(client, tournament.guild_id, spaces));
        // A reverted stage's published standings go too.
        if (resultMessageIds.length) {
            (async () => {
                const t = await getTournament(tournament.id, tournament.guild_id);
                for (const id of resultMessageIds) await deleteMessage(client, t?.results_channel_id, id);
            })().catch(error => reportFailure(client, tournament, "remove the old standings", error));
        }
    });
    // A stage runs again after a revert: its group roles and channels come back (no new
    // "groups are out" announcement), and captain roles return if the tournament had ended.
    tournamentEvents.on("stageRestored", ({ tournament, stageId }) => {
        queueRoles(tournament, "update the captain roles", () => syncAllCaptainRoles(client, tournament.id, tournament.guild_id));
        queueRoles(tournament, "create the group channels", () => buildStageSpaces(client, tournament.id, tournament.guild_id, stageId));
        debounce(`results:${stageId}`, tournament, "update the posted standings", async () => {
            const t = await getTournament(tournament.id, tournament.guild_id);
            if (t) await syncStandings(client, t, stageId);
        });
    });
    tournamentEvents.on("stageFinished", ({ tournament, stageId }) => {
        queueRoles(tournament, "remove the stage's group channels", () => deleteStageSpaces(client, tournament.id, tournament.guild_id, stageId));
    });
    tournamentEvents.on("stageReady", ({ tournament, stageId }) => {
        queueRoles(tournament, "create the group channels", async () => {
            await buildStageSpaces(client, tournament.id, tournament.guild_id, stageId);
            // Captains hear where their group is once its channels exist.
            await announceGroups(client, tournament.id, tournament.guild_id, stageId).catch(error => reportFailure(client, tournament, "announce the groups", error));
        });
    });

    tournamentEvents.on("roster", ({ tournament, team }) => {
        queueRoles(tournament, "update a captain's role", () => syncTeamCaptainRole(client, tournament.id, tournament.guild_id, team.id));
        queueRoles(tournament, "update the group roles", () => syncActiveStageRoles(client, tournament.id, tournament.guild_id));
    });

    tournamentEvents.on("request", ({ tournament, team, approved }) => {
        // An approved edit can change the captain: move the role with it.
        if (approved) {
            queueRoles(tournament, "update a captain's role", () => syncTeamCaptainRole(client, tournament.id, tournament.guild_id, team.id));
            queueRoles(tournament, "update the group roles", () => syncActiveStageRoles(client, tournament.id, tournament.guild_id));
        }
        dmCaptain(client, tournament, team, approved
            ? `✅ Your roster change for **${team.name}** in **${tournament.name}** was approved.`
            : `❌ Your roster change for **${team.name}** in **${tournament.name}** was denied. Your previous roster still stands.`,
        ).catch(error => reportFailure(client, tournament, "message a captain", error));
    });
}
