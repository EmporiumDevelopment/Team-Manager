import { EmbedBuilder } from "discord.js";
import { getTournamentLogChannel } from "../services/tournament/tournaments.js";
import { sendLogEmbed } from "../utils/logger.js";

// Tournament activity goes to the server's tournament logs channel (/tournament
// logchannel or the panel). Until one is set it falls back to the general bot logs.
export async function sendTournamentLog(client, guildId, message) {
    try {
        const channelId = await getTournamentLogChannel(guildId);
        const channel = channelId ? await client.channels.fetch(channelId).catch(() => null) : null;
        if (channel?.isTextBased?.() && channel.guildId === guildId) {
            const embed = new EmbedBuilder().setColor(0x9D00FF).setDescription(message.slice(0, 4000)).setTimestamp();
            await channel.send({ embeds: [embed], allowedMentions: { parse: [] } });
            return;
        }
        await sendLogEmbed(guildId, `🏆 ${message}`);
    } catch (error) {
        console.error(`[tournament] Couldn't write a tournament log for guild ${guildId}:`, error);
    }
}
