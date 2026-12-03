import { ensureVipCategory } from "./tournamentChannels.js";
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, EmbedBuilder, MessageFlags, PermissionFlagsBits } from "discord.js";
import { getTournament, setChannels } from "../services/tournament/tournaments.js";
import { findTeamForUser, getTeam, TEAM_STATUS_LABELS } from "../services/tournament/teams.js";
import { q } from "../services/tournament/db.js";
import { TournamentError } from "../services/tournament/db.js";
import {
    closeTicket, forgetTicketChannel, getTicket, getVipStages, markPaid, openTicket, openTicketFor, saveTicketTranscript,
    setTicketChannel, setVipMessage, ticketsWithChannels,
} from "../services/tournament/vip.js";
import { getManagerRoleId } from "../services/botManager.js";
import { memberCan } from "../services/panelAccess.js";
import { sendTournamentLog } from "./log.js";

// VIP slot sales in Discord. A panel-posted embed lists each stage's price and shows
// which stage is on sale and how many places are left; "Buy VIP slot" opens a private
// ticket channel for the buyer and the staff, where staff press "Mark paid" (the team
// gets its place) or "Close". The embed updates as places go.
//
// Custom IDs: "tvip:buy:<tournamentId>", "tvip:paid:<ticketId>", "tvip:close:<ticketId>".

const PREFIX = "tvip";
const COLOUR = 0xF5B700;

export function isVipInteraction(customId) {
    return customId.startsWith(`${PREFIX}:`);
}

// Why nothing is on sale: before registration opens there are no teams to buy for;
// between stages the next stage is on sale once the current one is drawn.
export function notOnSaleText(t) {
    if (t.status === "draft") return "VIP slots go on sale when registration opens.";
    if (["completed", "cancelled"].includes(t.status)) return "VIP sales are over.";
    return "No VIP slots are on sale right now.";
}

export async function vipMessage(t) {
    const stages = await getVipStages(t);
    const sale = stages.find(s => s.onSale && s.places > 0);
    const priced = stages.filter(s => s.price);
    const lines = priced.length ? priced.map(s => `\`${s.price} for ${s.name}\``) : ["*Prices haven't been set yet.*"];
    lines.push("");
    if (sale) {
        lines.push(sale.left > 0
            ? `⭐ **Now selling: ${sale.name}** · ${sale.left} of ${sale.places} place${sale.places === 1 ? "" : "s"} left`
            : `⭐ **${sale.name}: sold out.**`);
        lines.push(sale.order === 1
            ? "A VIP team skips the waitlist and is sure of a place."
            : `A VIP team goes straight into ${sale.name}, without qualifying.`);
    } else {
        lines.push(notOnSaleText(t));
    }
    lines.push("", "Press **Buy VIP slot** to open a ticket with the staff. You need a registered team; payment details are in your ticket. First come, first served.");
    const embed = new EmbedBuilder().setColor(COLOUR).setTitle(`⭐ VIP slots · ${t.name}`.slice(0, 256)).setDescription(lines.join("\n"));
    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`${PREFIX}:buy:${t.id}`).setLabel(!sale ? "Not on sale" : sale.left > 0 ? "Buy VIP slot" : "Sold out").setEmoji("⭐")
            .setStyle(ButtonStyle.Success).setDisabled(!sale || sale.left <= 0),
    );
    return { embeds: [embed], components: [row] };
}

export async function postVipMessage(client, t, channelId) {
    const channel = await client.channels.fetch(channelId).catch(() => null);
    if (!channel?.isTextBased?.() || channel.guildId !== t.guild_id) throw new TournamentError("That channel isn't in this server.");
    if (t.vip_channel_id && t.vip_message_id) {
        const old = await client.channels.fetch(t.vip_channel_id).catch(() => null);
        await old?.messages?.delete(t.vip_message_id).catch(() => {});
    }
    const message = await channel.send(await vipMessage(t));
    await setVipMessage(t, channel.id, message.id);
    return message;
}

export async function refreshVipMessage(client, t) {
    if (!t.vip_channel_id || !t.vip_message_id) return;
    const channel = await client.channels.fetch(t.vip_channel_id).catch(() => null);
    const message = await channel?.messages?.fetch(t.vip_message_id).catch(() => null);
    if (!message) return setVipMessage(t, null, null);
    await message.edit(await vipMessage(t));
}

// Opens a ticket and its private channel for `member`. Returns the channel.
export async function startVipTicket(client, t, member) {
    const existing = await openTicketFor(t, member.id);
    if (existing) throw new TournamentError(`You already have an open VIP ticket${existing.channel_id ? `: <#${existing.channel_id}>` : "."}`);
    const team = await findTeamForUser(t.id, member.id);
    const { ticket, stage } = await openTicket(t, member.id, team);
    const guild = member.guild;
    const staffRole = t.vip_role_id || await getManagerRoleId(guild.id);
    await ensureVipCategory(client, t).catch(error => console.error("[vip] Couldn't create the tickets category:", error.message));
    const view = PermissionFlagsBits.ViewChannel, send = PermissionFlagsBits.SendMessages;
    const overwrites = [
        { id: guild.id, deny: [view] },
        { id: member.id, allow: [view, send, PermissionFlagsBits.AttachFiles, PermissionFlagsBits.ReadMessageHistory] },
    ];
    const botId = client.user?.id ?? guild.members.me?.id;
    if (botId) overwrites.push({ id: botId, allow: [view, send, PermissionFlagsBits.ManageChannels, PermissionFlagsBits.ReadMessageHistory] });
    if (staffRole) overwrites.push({ id: staffRole, allow: [view, send, PermissionFlagsBits.ReadMessageHistory] });
    let channel;
    try {
        channel = await guild.channels.create({
            name: `vip-${member.user?.username ?? member.id}`.toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 90) || `vip-${ticket.id}`,
            type: ChannelType.GuildText,
            parent: t.vip_category_id || undefined,
            topic: `VIP slot for ${team.name} in ${t.name} (${stage.name}).`,
            permissionOverwrites: overwrites,
            reason: `VIP ticket for ${team.name}`,
        });
    } catch (error) {
        await closeTicket(t, ticket.id);
        console.error("[vip] Couldn't create a ticket channel:", error.message);
        throw new TournamentError("I couldn't create your ticket channel. Please tell the staff.");
    }
    await setTicketChannel(ticket.id, channel.id);
    const embed = new EmbedBuilder().setColor(COLOUR).setTitle(`⭐ VIP slot · ${stage.name}`).setDescription([
        `**Team:** ${team.name} [${team.tag}]`,
        `**Stage:** ${stage.name}${stage.price ? ` · **${stage.price}**` : ""}`,
        "",
        t.vip_note || "A staff member will tell you how to pay.",
        "",
        "Your place is held while this ticket is open. Staff press **Mark paid** once the payment arrives.",
    ].join("\n"));
    await channel.send({
        content: `<@${member.id}>${staffRole ? ` <@&${staffRole}>` : ""}`,
        allowedMentions: { users: [member.id], roles: staffRole ? [staffRole] : [] },
        embeds: [embed],
        components: [new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`${PREFIX}:paid:${ticket.id}`).setLabel("Mark paid").setStyle(ButtonStyle.Success),
            new ButtonBuilder().setCustomId(`${PREFIX}:team:${ticket.id}`).setLabel("View team").setStyle(ButtonStyle.Primary),
            new ButtonBuilder().setCustomId(`${PREFIX}:close:${ticket.id}`).setLabel("Close ticket").setStyle(ButtonStyle.Secondary),
        )],
    });
    sendTournamentLog(client, t.guild_id, `⭐ <@${member.id}> opened a VIP ticket for **${team.name}** (${stage.name}, ${t.name}): <#${channel.id}>`);
    return channel;
}

// Closes a ticket and deletes its channel (after a short pause so the message is seen).
// The channel's messages and files are saved to the panel first.
export async function finishTicket(client, t, ticketId, { delayMs = 5000 } = {}) {
    const ticket = await closeTicket(t, ticketId);
    if (ticket.channel_id) {
        setTimeout(() => {
            removeTicketChannel(client, ticket, "Ticket closed")
                .catch(error => console.error(`[vip] Couldn't remove ticket ${ticket.id}'s channel:`, error.message));
        }, delayMs).unref?.();
    }
    return ticket;
}

// ---------- transcripts: kept on the panel when a ticket channel goes ----------

const FILE_LIMIT = 8 * 1024 * 1024;    // bigger files are listed without their contents
const TICKET_FILES_LIMIT = 40 * 1024 * 1024;
const MESSAGE_LIMIT = 1000;

async function download(url) {
    const response = await fetch(url, { signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
}

// Every message in the channel, oldest first, with its attachments downloaded.
async function readTranscript(channel) {
    const all = [];
    let before;
    while (all.length < MESSAGE_LIMIT) {
        const batch = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
        if (!batch.size) break;
        all.push(...batch.values());
        before = batch.last().id;
        if (batch.size < 100) break;
    }
    all.reverse();
    let stored = 0;
    const messages = [];
    for (const message of all) {
        const embeds = message.embeds.map(e => [e.title, e.description].filter(Boolean).join("\n")).filter(Boolean);
        const files = [];
        for (const attachment of message.attachments.values()) {
            const fits = attachment.size <= FILE_LIMIT && stored + attachment.size <= TICKET_FILES_LIMIT;
            const data = fits ? await download(attachment.url).catch(() => null) : null;
            if (data) stored += data.length;
            files.push({ name: attachment.name ?? "file", mime: attachment.contentType ?? "application/octet-stream", size: attachment.size, data });
        }
        messages.push({
            authorId: message.author.id,
            authorName: message.member?.displayName ?? message.author.globalName ?? message.author.username,
            isBot: message.author.bot,
            content: [message.content, ...embeds].filter(Boolean).join("\n\n"),
            sentAt: message.createdTimestamp,
            files,
        });
    }
    return messages;
}

// Saves the ticket's channel to the panel, then deletes it. If saving fails the channel
// is kept (receipts are never lost) and the error is thrown.
export async function removeTicketChannel(client, ticket, reason, { save = true } = {}) {
    const channel = ticket.channel_id ? await client.channels.fetch(ticket.channel_id).catch(() => null) : null;
    if (channel && save && !ticket.archived_at) await saveTicketTranscript(ticket, await readTranscript(channel));
    if (channel) await channel.delete(reason);
    await forgetTicketChannel(ticket.id);
}

// A finished, cancelled or deleted tournament: every ticket channel is saved and removed,
// open tickets are closed, and the tickets category goes once it's empty (it may be a
// category of the server's own, picked in Settings, with other channels in it).
// save: false when the tournament itself is being deleted. Returns channels removed.
export async function cleanupVipTickets(client, t, { save = true } = {}) {
    let removed = 0;
    for (const ticket of await ticketsWithChannels(t)) {
        await removeTicketChannel(client, ticket, `Tournament "${t.name}" finished`, { save })
            .then(() => removed++)
            .catch(error => console.error(`[vip] Kept ticket ${ticket.id}'s channel, saving it failed:`, error.message));
    }
    await q(null, "UPDATE tournament_vip_tickets SET status = 'closed', closed_at = ? WHERE tournament_id = ? AND status = 'open' AND stage_order > 0", [Date.now(), t.id]);
    const guild = client.guilds.cache.get(t.guild_id);
    const category = guild && t.vip_category_id ? await guild.channels.fetch(t.vip_category_id).catch(() => null) : null;
    if (category && ![...guild.channels.cache.values()].some(c => c.parentId === category.id)) {
        await category.delete(`Tournament "${t.name}" finished`).then(() => removed++).catch(() => {});
    }
    if (t.vip_category_id && (!category || !guild.channels.cache.has(category.id))) await setChannels(t.id, { vip_category_id: null });
    return removed;
}

// Staff-only summary of the buyer's team (any status, e.g. denied since the ticket
// opened) and the buyer's other teams in this tournament, with a panel link.
export async function ticketTeamEmbed(t, ticket) {
    const team = await getTeam(t.id, ticket.team_id);
    const others = await q(null, `
        SELECT id, name, tag, status, status_reason FROM tournament_teams
        WHERE tournament_id = ? AND id <> ? AND (captain_discord_id = ? OR registered_by = ?) ORDER BY id DESC LIMIT 10
    `, [t.id, ticket.team_id ?? 0, ticket.user_id, ticket.user_id]);
    const panel = process.env.PANEL_URL;
    const link = id => (panel ? ` · [open in panel](${panel}/g/${t.guild_id}/t/${t.id}/teams?tab=${encodeURIComponent(team?.id === id ? team.status : others.find(o => o.id === id)?.status)}&team=${id}#team-${id})` : "");
    const embed = new EmbedBuilder().setColor(COLOUR).setTitle(team ? `${team.name} [${team.tag}]`.slice(0, 256) : "Team not found");
    if (!team) return embed.setDescription(`The team on this ticket no longer exists. Buyer: <@${ticket.user_id}>`);
    const yes = v => (v ? "✅" : "❌");
    const lines = [
        `**Status:** ${TEAM_STATUS_LABELS[team.status] ?? team.status}${team.vip ? " · ⭐ VIP" : ""}${link(team.id)}`,
        ...(team.status_reason ? [`**Reason:** ${team.status_reason}`] : []),
        `**Captain:** <@${team.captain_discord_id}>${team.registered_by !== team.captain_discord_id ? ` · registered by <@${team.registered_by}>` : ""}`,
        `**Checks:** level ${yes(team.check_level)} · emulator ${yes(team.check_emulator)} · in-game ban ${yes(team.check_ingame_ban)}`,
        `**Registered:** <t:${Math.floor(new Date(team.registered_at).getTime() / 1000)}:f>`,
        "",
        ...team.players.map((p, i) => `\`${i + 1}.\` **${p.ign}** · ID ${p.game_id}${p.discord_id ? ` · <@${p.discord_id}>` : ""}`),
    ];
    if (others.length) {
        lines.push("", "**The buyer's other teams here:**",
            ...others.map(o => `• ${o.name} [${o.tag}] · ${TEAM_STATUS_LABELS[o.status] ?? o.status}${o.status_reason ? ` (${o.status_reason})` : ""}${link(o.id)}`));
    }
    return embed.setDescription(lines.join("\n").slice(0, 4096));
}

export async function handleVipInteraction(interaction) {
    const [, action, idText] = interaction.customId.split(":");
    const reply = content => interaction.reply({ content, flags: MessageFlags.Ephemeral });
    try {
        if (action === "buy") {
            const t = await getTournament(idText, interaction.guildId);
            if (!t) return reply("This tournament no longer exists.");
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            try {
                const channel = await startVipTicket(interaction.client, t, interaction.member);
                return interaction.editReply(`✅ Your VIP ticket is open: <#${channel.id}>`);
            } catch (error) {
                if (!(error instanceof TournamentError)) throw error;
                return interaction.editReply(`⚠️ ${error.message}`);
            }
        }
        const ticket = await getTicket(idText);
        const t = ticket ? await getTournament(ticket.tournament_id, ticket.guild_id) : null;
        if (!t) return reply("This ticket no longer exists.");
        const staff = await memberCan(interaction.member, "registrations");
        if (action === "paid") {
            if (!staff) return reply("Only staff who verify registrations can confirm a payment.");
            const { team, stageName } = await markPaid(t, ticket.id);
            await interaction.update({ components: [new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId(`${PREFIX}:team:${ticket.id}`).setLabel("View team").setStyle(ButtonStyle.Primary),
                new ButtonBuilder().setCustomId(`${PREFIX}:close:${ticket.id}`).setLabel("Close ticket").setStyle(ButtonStyle.Secondary),
            )] });
            await interaction.followUp(`✅ Payment confirmed by <@${interaction.user.id}>. **${team.name}** has a VIP place in **${stageName}**. You can close this ticket.`);
            sendTournamentLog(interaction.client, t.guild_id, `⭐ VIP place in **${stageName}** for **${team.name}** (${t.name}) confirmed by <@${interaction.user.id}>.`);
            return;
        }
        if (action === "team") {
            if (!staff) return reply("Only staff who verify registrations can look up the team.");
            return interaction.reply({ embeds: [await ticketTeamEmbed(t, ticket)], flags: MessageFlags.Ephemeral });
        }
        if (action === "close") {
            if (!staff && interaction.user.id !== ticket.user_id) return reply("Only the buyer or the staff can close this ticket.");
            await finishTicket(interaction.client, t, ticket.id);
            sendTournamentLog(interaction.client, t.guild_id, `⭐ VIP ticket for <@${ticket.user_id}> (${t.name}) closed by <@${interaction.user.id}>${ticket.status === "open" ? " without payment" : ""}.`);
            return interaction.reply("🔒 Closing this ticket in a few seconds…");
        }
        return reply("Unknown action.");
    } catch (error) {
        if (!(error instanceof TournamentError)) throw error;
        return interaction.replied || interaction.deferred ? interaction.followUp({ content: `⚠️ ${error.message}`, flags: MessageFlags.Ephemeral }) : reply(`⚠️ ${error.message}`);
    }
}
