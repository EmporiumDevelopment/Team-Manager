import { EmbedBuilder, PermissionFlagsBits } from "discord.js";
import { getTournament, getTournamentLogChannel } from "../services/tournament/tournaments.js";
import { TournamentError } from "../services/tournament/db.js";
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

// Discord updates run after the panel (or a captain) was already told it worked. When one
// fails, staff hear about it in the logs channel: "Couldn't <what>". The same problem is
// posted at most once an hour. console.error also alerts the developer (errorAlerts.js).
const reported = new Map();

export async function reportFailure(client, tournament, what, error) {
    console.error(`[tournament] Couldn't ${what} (tournament ${tournament.id}):`, error);
    try {
        const key = `${tournament.id}:${what}`;
        if (Date.now() - (reported.get(key) ?? 0) < WARN_EVERY_MS) return;
        const t = await getTournament(tournament.id, tournament.guild_id);
        if (!t) return; // deleted in the meantime: nothing left to update
        reported.set(key, Date.now());
        const why = error instanceof TournamentError ? error.message
            : [50001, 50013].includes(error?.code) ? "The bot is missing a permission for it."
            : "Something went wrong and the error has been logged.";
        await sendTournamentLog(client, t.guild_id, `⚠️ **${t.name}**: couldn't ${what}. ${why}`);
    } catch (failure) {
        console.error("[tournament] Couldn't report a failure:", failure.message);
    }
}

// The channel a message has to go to, or an error staff can act on.
export async function requireChannel(client, channelId, name) {
    const channel = await client.channels.fetch(channelId).catch(() => null);
    if (!channel?.send) throw new TournamentError(`The ${name} channel was deleted, or the bot can't see it.`);
    return channel;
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
