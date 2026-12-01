import { EmbedBuilder, PermissionFlagsBits } from "discord.js";
import { getTournamentLogChannel } from "../services/tournament/tournaments.js";
import { sendLogEmbed } from "../utils/logger.js";

// Tournament activity goes to the server's tournament logs channel (/tournament
// logchannel or the panel). Until one is set it falls back to the general bot logs.
// When the bot can't post in the logs channel (e.g. it's hidden from the bot), the
// entry goes to the general bot logs instead and the console gets one short warning
// per channel per hour, not a stack trace for every entry. The panel's server
// Settings shows the problem too.
const warned = new Map();
const WARN_EVERY_MS = 60 * 60 * 1000;

export async function sendTournamentLog(client, guildId, message) {
    try {
        const channelId = await getTournamentLogChannel(guildId);
        const channel = channelId ? await client.channels.fetch(channelId).catch(() => null) : null;
        if (channel?.isTextBased?.() && channel.guildId === guildId) {
            const embed = new EmbedBuilder().setColor(0x9D00FF).setDescription(message.slice(0, 4000)).setTimestamp();
            const sent = await channel.send({ embeds: [embed], allowedMentions: { parse: [] } }).then(() => true).catch(error => {
                if (![50001, 50013].includes(error?.code)) throw error;
                if (Date.now() - (warned.get(channel.id) ?? 0) > WARN_EVERY_MS) {
                    warned.set(channel.id, Date.now());
                    console.warn(`[tournament] Can't post in the tournament logs channel #${channel.name} (${channel.id}) in guild ${guildId}: ${error.message}. Give the bot View Channel, Send Messages and Embed Links there, or pick another channel on the panel.`);
                }
                return false;
            });
            if (sent) return;
        }
        await sendLogEmbed(guildId, `🏆 ${message}`);
    } catch (error) {
        console.error(`[tournament] Couldn't write a tournament log for guild ${guildId}:`, error.message);
    }
}

// Why the bot can't post in the logs channel, or null when it can (for the panel).
export function logChannelProblem(guild, channelId) {
    if (!channelId) return null;
    const channel = guild.channels.cache.get(channelId);
    if (!channel) return "The tournament logs channel no longer exists. Pick another one.";
    const perms = channel.permissionsFor?.(guild.members.me);
    if (perms && !perms.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks])) {
        return `The bot can't post in #${channel.name}: give it View Channel, Send Messages and Embed Links there, or pick another channel. Until then logs go to the general bot logs.`;
    }
    return null;
}
