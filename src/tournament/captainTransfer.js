import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, MessageFlags } from "discord.js";
import { getTransfer, respondToTransfer, TRANSFER_TTL_MS } from "../services/tournament/captainTransfer.js";
import { getTournament } from "../services/tournament/tournaments.js";
import { TournamentError } from "../services/tournament/db.js";
import { sendTournamentLog } from "./log.js";

// The Accept / Decline side of a captain transfer. The invited member gets the request
// by DM; if their DMs are closed they see it under "My team" on the sign-up message
// instead. Custom IDs: "tcap:<accept|decline>:<transferId>" (work in DMs and servers).

const PREFIX = "tcap";
const COLOUR = 0x9D00FF;

export function isCaptainTransferInteraction(customId) {
    return customId.startsWith(`${PREFIX}:`);
}

export function transferRequestPayload(t, transfer, teamName, serverName) {
    const expires = Math.floor((Number(transfer.created_at) + TRANSFER_TTL_MS) / 1000);
    const embed = new EmbedBuilder()
        .setColor(COLOUR)
        .setTitle("👑 Captain request")
        .setDescription([
            `<@${transfer.from_id}> wants to hand **${teamName}** over to you in **${t.name}**${serverName ? ` (${serverName})` : ""}.`,
            "",
            "As captain you manage the roster, check the team in and get the captain role and group channels.",
            `The request expires <t:${expires}:R>.`,
        ].join("\n"));
    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`${PREFIX}:accept:${transfer.id}`).setLabel("Accept").setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`${PREFIX}:decline:${transfer.id}`).setLabel("Decline").setStyle(ButtonStyle.Secondary),
    );
    return { embeds: [embed], components: [row] };
}

// DMs the request; false when the member's DMs are closed.
export async function sendTransferRequest(client, t, transfer, teamName) {
    const user = await client.users.fetch(transfer.to_id).catch(() => null);
    const serverName = client.guilds.cache.get(t.guild_id)?.name;
    const sent = await user?.send(transferRequestPayload(t, transfer, teamName, serverName)).catch(() => null);
    return Boolean(sent);
}

async function dm(client, userId, text) {
    const user = await client.users.fetch(userId).catch(() => null);
    await user?.send(text).catch(() => {});
}

export async function handleCaptainTransferInteraction(interaction) {
    const [, action, idText] = interaction.customId.split(":");
    const transfer = await getTransfer(idText);
    const t = transfer ? await getTournament(transfer.tournament_id, transfer.guild_id) : null;
    const reply = content => (interaction.message?.flags?.has(MessageFlags.Ephemeral) || !interaction.guildId
        ? interaction.update({ content, embeds: [], components: [] })
        : interaction.reply({ content, flags: MessageFlags.Ephemeral }));
    if (!t) return reply("This captain request no longer exists.");
    try {
        const accept = action === "accept";
        const { team } = await respondToTransfer(t, transfer.id, interaction.user.id, accept);
        const client = interaction.client;
        if (accept) {
            await dm(client, transfer.from_id, `👑 <@${interaction.user.id}> accepted: they're now captain of **${team.name}** in **${t.name}**.`);
            sendTournamentLog(client, t.guild_id, `👑 Captain of **${team.name}** (${t.name}) handed from <@${transfer.from_id}> to <@${interaction.user.id}>.`);
            return reply(`✅ You're now captain of **${team.name}** in **${t.name}**. Use **My team** on the sign-up message to manage it.`);
        }
        await dm(client, transfer.from_id, `<@${interaction.user.id}> declined to become captain of **${team.name}** in **${t.name}**. You're still the captain.`);
        return reply(`You declined. **${team.name}** keeps its current captain.`);
    } catch (error) {
        if (!(error instanceof TournamentError)) throw error;
        return reply(`⚠️ ${error.message}`);
    }
}
