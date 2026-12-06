import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, EmbedBuilder, MessageFlags, ModalBuilder, PermissionFlagsBits as P, TextInputBuilder, TextInputStyle } from "discord.js";
import { getTournament, setChannels } from "../services/tournament/tournaments.js";
import { q, TournamentError } from "../services/tournament/db.js";
import { closeTicket, getTicket, openSupportTicket, setTicketChannel, supportTicketsWithChannels, ticketsWithChannels } from "../services/tournament/vip.js";
import { getManagerRoleId, isBotManager } from "../services/botManager.js";
import { reportFailure, sendTournamentLog } from "./log.js";
import { findStaffRole } from "./staffRole.js";
import { ensureSupportCategory, staffMembers } from "./tournamentChannels.js";
import { finishTicket, removeTicketChannel } from "./vipTickets.js";

// Private conversations between a player (or captain) and the staff. "Contact staff" (in the
// support channel, and on the sign-up and check-in messages) asks what's wrong, then opens a channel in the tournament's
// support tickets category that only that person and the staff see. They stay open after the tournament
// ends (disputes, prizes) until someone closes them or the category is deleted; what was
// said is kept on the panel.
//
// Custom IDs: "tsupport:open:<tournamentId>", "tsupport:ask:<tournamentId>" (the form),
// "tsupport:close:<ticketId>".

const PREFIX = "tsupport";
const COLOUR = 0x9D00FF;

export function isSupportInteraction(customId) {
    return customId.startsWith(`${PREFIX}:`);
}

export function supportButton(t) {
    return new ButtonBuilder().setCustomId(`${PREFIX}:open:${t.id}`).setLabel("Contact staff").setEmoji("💬").setStyle(ButtonStyle.Secondary);
}

const supportMessage = t => ({
    embeds: [new EmbedBuilder().setColor(COLOUR).setTitle("💬 Need help?")
        .setDescription("Press **Contact staff** and tell us what's wrong. You'll get a private channel with the staff.")],
    components: [new ActionRowBuilder().addComponents(supportButton(t))],
});

let refreshed = false;

// Support channels without their message (new, or reinstated) get it. The ones already
// posted are updated once at start-up, so a changed text reaches them.
export async function postSupportMessages(client) {
    if (!refreshed) {
        refreshed = true;
        for (const t of await q(null, "SELECT * FROM tournaments WHERE support_message_id IS NOT NULL AND status NOT IN ('completed', 'cancelled')")) {
            const channel = client.guilds.cache.get(t.guild_id)?.channels.cache.get(t.support_channel_id);
            await channel?.messages.edit(t.support_message_id, supportMessage(t))
                .catch(error => console.warn(`[support] Couldn't update the message of tournament ${t.id}:`, error.message)); // e.g. staff deleted it
        }
    }
    for (const t of await q(null, "SELECT * FROM tournaments WHERE support_channel_id IS NOT NULL AND support_message_id IS NULL")) {
        const channel = client.guilds.cache.get(t.guild_id)?.channels.cache.get(t.support_channel_id);
        if (!channel) continue;
        try {
            const message = await channel.send(supportMessage(t));
            await setChannels(t.id, { support_message_id: message.id });
        } catch (error) {
            await reportFailure(client, t, "post the support message", error);
        }
    }
}

function questionForm(t) {
    const input = new TextInputBuilder().setCustomId("problem").setLabel("What do you need help with?")
        .setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(1500);
    return new ModalBuilder().setCustomId(`${PREFIX}:ask:${t.id}`).setTitle("Contact staff").addComponents(new ActionRowBuilder().addComponents(input));
}

function access(guild, userId, staff, managerRoleId) {
    const talk = [P.ViewChannel, P.SendMessages, P.AttachFiles, P.EmbedLinks, P.ReadMessageHistory];
    const list = [
        { id: guild.id, deny: [P.ViewChannel] },
        { id: guild.members.me.id, type: 1, allow: [...talk, P.ManageChannels, P.MentionEveryone] },
        ...[...new Set([userId, ...staff])].map(id => ({ id, type: 1, allow: talk })),
    ];
    if (managerRoleId && guild.roles.cache.has(managerRoleId)) list.push({ id: managerRoleId, type: 0, allow: talk });
    return list;
}

export async function startSupportTicket(client, t, member, problem) {
    const { ticket, team } = await openSupportTicket(t, member.id);
    const { guild } = member;
    const name = team?.name ?? member.displayName ?? member.user?.username ?? "player";
    let channel;
    try {
        const [staff, managerRoleId] = await Promise.all([staffMembers(guild, t), getManagerRoleId(guild.id)]);
        const categoryId = await ensureSupportCategory(client, t);
        // Discord allows 50 channels in a category; past that, tickets open outside it.
        const full = [...guild.channels.cache.values()].filter(c => c.parentId === categoryId).length >= 50;
        channel = await guild.channels.create({
            name: `help-${name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "") || ticket.id}`.slice(0, 90),
            type: ChannelType.GuildText,
            parent: full ? undefined : categoryId,
            topic: `${name} and the staff of ${t.name}.`,
            permissionOverwrites: access(guild, member.id, staff, managerRoleId),
            reason: `Support ticket for ${name}`,
        });
        await setTicketChannel(ticket.id, channel.id);
        const roleId = (staff.length ? (await findStaffRole(guild))?.id : null) ?? managerRoleId; // no staff list: the bot managers run it
        await channel.send({
            content: `<@${member.id}>${roleId ? ` <@&${roleId}>` : ""}`,
            allowedMentions: { users: [member.id], roles: roleId ? [roleId] : [] },
            embeds: [new EmbedBuilder().setColor(COLOUR).setTitle(`💬 ${name}${team ? ` [${team.tag}]` : ""}`.slice(0, 256))
                .setDescription(`${problem}\n\n*Only you and the staff can see this channel.*`)],
            components: [new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId(`${PREFIX}:close:${ticket.id}`).setLabel("Close ticket").setStyle(ButtonStyle.Secondary),
            )],
        });
    } catch (error) {
        // Nothing half-made stays behind, so they can try again.
        await closeTicket(t, ticket.id);
        await removeTicketChannel(client, { ...ticket, channel_id: channel?.id ?? null }, "Support ticket failed", { save: false }).catch(() => {});
        await reportFailure(client, t, "open a support ticket", error);
        throw new TournamentError("I couldn't open your ticket. Please message a staff member.");
    }
    sendTournamentLog(client, t.guild_id, `💬 **${name}** (${t.name}) opened a support ticket: <#${channel.id}>`);
    return channel;
}

// The staff list changed: open tickets are for the current staff only.
export async function syncSupportAccess(client) {
    for (const ticket of await supportTicketsWithChannels()) {
        const guild = client.guilds.cache.get(ticket.guild_id);
        const channel = guild?.channels.cache.get(ticket.channel_id);
        if (!channel) continue;
        const t = { id: ticket.tournament_id, guild_id: ticket.guild_id };
        try {
            await channel.permissionOverwrites.set(access(guild, ticket.user_id, await staffMembers(guild, t), await getManagerRoleId(guild.id)), "Staff list changed");
        } catch (error) {
            await reportFailure(client, t, "update who can see a support ticket", error);
        }
    }
}

// The tournament or its category is being deleted: conversations are saved to the panel
// first (save: false when the tournament itself goes). A channel that can't be saved is kept.
export async function cleanupSupportTickets(client, t, { save = true } = {}) {
    for (const ticket of await ticketsWithChannels(t, { support: true })) {
        await closeTicket(t, ticket.id);
        await removeTicketChannel(client, ticket, `Tournament "${t.name}" channels removed`, { save })
            .catch(error => reportFailure(client, t, "save a support ticket, so its channel was kept", error));
    }
    const guild = client.guilds.cache.get(t.guild_id);
    const category = guild?.channels.cache.get(t.support_category_id);
    if (category && ![...guild.channels.cache.values()].some(c => c.parentId === category.id)) {
        await category.delete(`Tournament "${t.name}" channels removed`).catch(error => reportFailure(client, t, "delete the support tickets category", error));
    }
}

export async function handleSupportInteraction(interaction) {
    const [, action, id] = interaction.customId.split(":");
    const reply = content => (interaction.deferred ? interaction.editReply(content) : interaction.reply({ content, flags: MessageFlags.Ephemeral }));
    try {
        if (action === "close") {
            const ticket = await getTicket(id);
            const t = ticket ? await getTournament(ticket.tournament_id, interaction.guildId) : null;
            if (!t) return reply("This ticket no longer exists.");
            if (ticket.status !== "open") return reply("This ticket is already closing.");
            if (interaction.user.id !== ticket.user_id && !(await isBotManager(interaction.member))) return reply("Only the person who opened it or the staff can close this ticket.");
            await finishTicket(interaction.client, t, ticket.id);
            sendTournamentLog(interaction.client, t.guild_id, `💬 Support ticket of <@${ticket.user_id}> (${t.name}) closed by <@${interaction.user.id}>.`);
            return interaction.reply("🔒 Closing this ticket in a few seconds…");
        }
        const t = await getTournament(id, interaction.guildId);
        if (!t) return reply("This tournament no longer exists.");
        if (action === "open") return interaction.showModal(questionForm(t));
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const channel = await startSupportTicket(interaction.client, t, interaction.member, interaction.fields.getTextInputValue("problem"));
        return reply(`✅ The staff have your message. Talk to them here: <#${channel.id}>`);
    } catch (error) {
        if (!(error instanceof TournamentError)) throw error;
        return reply(`⚠️ ${error.message}`);
    }
}
