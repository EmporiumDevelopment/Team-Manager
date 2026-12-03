import { EmbedBuilder } from "discord.js";
import { cleanupVipTickets } from "./vipTickets.js";
import { q, TournamentError } from "../services/tournament/db.js";
import { getTournament, getTournamentLogChannel, setChannels } from "../services/tournament/tournaments.js";
import { getStructure } from "../services/tournament/draw.js";
import { getStageStandings } from "../services/tournament/results.js";
import { compareRows } from "../services/tournament/scoring.js";
import { medal, ordinal, prizeExtras, prizePlaces } from "../services/tournament/prizes.js";
import { getSchedule } from "../services/tournament/schedule.js";
import { ticketsWithChannels } from "../services/tournament/vip.js";
import { cleanupSupportTickets } from "./supportTickets.js";
import { deleteAllSpaces } from "./groupSpaces.js";
import { LAYOUT, applyTournamentVisibility, createTournamentChannels } from "./tournamentChannels.js";
import { dmCaptain, postTournamentMessage, republishAll } from "./discord.js";
import { reportFailure, sendTournamentLog } from "./log.js";

// Wrapping a tournament up once its last stage is finished:
//   1. Announce winners: the podium and prizes in the tournament's announcements channel
//      (pinging its announcement role), a message to each winning captain, and every
//      category but the tournament's main one is removed (group channels, VIP tickets).
//   2. Archive channels: the main category stays as a record, read-only for everyone.
//   3. Delete channels (optional): the category goes; everything stays on the panel.
// A finished tournament can be reinstated on Discord from the panel at any time: the
// category comes back with its rules, information, schedule, standings and winners.

const COLOUR = 0xF5B700;

// The last stage's standings (every group merged), or null before it finished.
export async function finalStandings(t) {
    const stages = await getStructure(t.id);
    const last = stages.at(-1);
    if (!last || last.status !== "completed") return null;
    const stage = await getStageStandings(t, last.id);
    const rows = stage.groups.flatMap(g => g.standings).sort(compareRows).map((row, i) => ({ ...row, rank: i + 1 }));
    return { stage, rows };
}

// How many places the announcement lists: every place with a prize, at least 3, at most 10.
const shownPlaces = (t, rows) => Math.min(rows.length, 10, Math.max(3, prizePlaces(t).filter(Boolean).length));

export function winnersEmbed(t, final) {
    const prizes = prizePlaces(t);
    const lines = final.rows.slice(0, shownPlaces(t, final.rows)).map((row, i) => {
        const prize = prizes[i] ? ` · **${prizes[i]}**` : "";
        return `${medal(i + 1)} **${row.team?.name ?? "?"}** [${row.team?.tag ?? ""}] · ${row.total} pts${prize}`;
    });
    const extras = prizeExtras(t);
    return new EmbedBuilder()
        .setColor(COLOUR)
        .setTitle(`🏆 ${t.name} · Winners`.slice(0, 256))
        .setDescription([
            `Congratulations to the champions of **${t.name}**, **${final.rows[0]?.team?.name ?? "?"}**!`,
            "",
            ...lines,
            ...(extras.length ? ["", ...extras.map(e => `*${e}*`)] : []),
            ...(t.prize_note ? ["", `-# ${t.prize_note.split("\n").join("\n-# ")}`] : []),
            "",
            "Thanks to every team that played. See you next time!",
        ].join("\n").slice(0, 4096))
        .setFooter({ text: `${final.stage.name} · ${final.stage.games} games` })
        .setTimestamp();
}

async function announceChannel(client, t) {
    if (!t.announce_channel_id) throw new TournamentError("Set the tournament's announcements channel first (Settings → Announcements, or Create channels).");
    const channel = await client.channels.fetch(t.announce_channel_id).catch(() => null);
    if (!channel?.send) throw new TournamentError("The announcements channel is gone or the bot can't post there. Pick another one in Settings.");
    return channel;
}

// Removes the tournament's other categories: group channels and the VIP tickets
// (each ticket channel is saved to the panel first; open tickets are closed).
export async function removeExtraCategories(client, t, { save = true } = {}) {
    await deleteAllSpaces(client, t.id, t.guild_id);
    return cleanupVipTickets(client, t, { save });
}

// Posts the winners, tells the winning captains, and removes the other categories.
export async function announceWinners(client, t, actorId) {
    if (t.status !== "completed") throw new TournamentError("Finish the last stage first (Groups & results).");
    const final = await finalStandings(t);
    if (!final?.rows.length) throw new TournamentError("There are no final standings to announce.");
    const channel = await announceChannel(client, t);
    const role = t.announce_role_id;
    const message = await channel.send({
        content: role ? (role === t.guild_id ? "@everyone" : `<@&${role}>`) : undefined,
        allowedMentions: role ? (role === t.guild_id ? { parse: ["everyone"] } : { roles: [role] }) : { parse: [] },
        embeds: [winnersEmbed(t, final)],
    });
    await setChannels(t.id, { winners_announced_at: Date.now(), winners_message_id: message.id });

    // Every place with a prize hears about it (just the winner when no prizes are set).
    const prizes = prizePlaces(t);
    const told = prizes.some(Boolean) ? final.rows.filter((row, i) => prizes[i]) : final.rows.slice(0, 1);
    let messaged = 0;
    for (const row of told) {
        if (!row.team) continue;
        const prize = prizes[row.rank - 1];
        const text = `🏆 Congratulations! **${row.team.name}** finished **${ordinal(row.rank)}** in **${t.name}**${prize ? ` and won **${prize}**` : ""}.${t.prize_note ? `\n\n${t.prize_note}` : ""}`;
        if (await dmCaptain(client, t, row.team, text).catch(() => null)) messaged++;
    }
    const removed = await removeExtraCategories(client, t);
    await sendTournamentLog(client, t.guild_id, `🏆 Winners of **${t.name}** announced in <#${channel.id}> by <@${actorId}>. ${messaged} winning captain${messaged === 1 ? "" : "s"} messaged; the group and VIP ticket channels were removed.`);
    return { messaged, removed, channelId: channel.id };
}

// The main category and its channels become read-only (staff can still post); captains'
// private message threads are locked. The panel keeps everything.
export async function archiveChannels(client, t, { log = true } = {}) {
    const guild = client.guilds.cache.get(t.guild_id);
    if (!guild || !t.discord_category_id || !guild.channels.cache.has(t.discord_category_id)) {
        throw new TournamentError("The tournament has no category on Discord (reinstate it first).");
    }
    const reason = `Tournament "${t.name}" archived`;
    const locked = { SendMessages: false, SendMessagesInThreads: false, CreatePublicThreads: false, CreatePrivateThreads: false, AddReactions: false };
    const logChannelId = await getTournamentLogChannel(t.guild_id);
    const channels = [guild.channels.cache.get(t.discord_category_id),
        ...[...guild.channels.cache.values()].filter(c => c.parentId === t.discord_category_id && c.id !== logChannelId)];
    for (const channel of channels) {
        await channel.permissionOverwrites.edit(guild.id, locked, { reason }).catch(() => {});
        if (t.captain_role_id && channel.permissionOverwrites.cache?.has(t.captain_role_id)) {
            await channel.permissionOverwrites.edit(t.captain_role_id, locked, { reason }).catch(() => {});
        }
    }
    const threads = await q(null, "SELECT thread_id FROM tournament_dm_threads WHERE tournament_id = ?", [t.id]);
    for (const { thread_id: id } of threads) {
        const thread = await client.channels.fetch(id).catch(() => null);
        await thread?.setLocked?.(true).catch(() => {});
        await thread?.setArchived?.(true).catch(() => {});
    }
    await setChannels(t.id, { archived_at: Date.now() });
    if (log) await sendTournamentLog(client, t.guild_id, `🗄️ **${t.name}**'s channels were archived (read-only).`);
    return channels.length;
}

// Deletes the main category and its channels (not the server's tournament-logs channel).
// The tournament itself stays on the panel and can be reinstated.
// note: false when the tournament itself is being deleted (no "can be reinstated" log).
export async function deleteTournamentChannels(client, t, { note = true } = {}) {
    const guild = client.guilds.cache.get(t.guild_id);
    if (!guild) throw new TournamentError("The bot isn't in this server.");
    const logChannelId = await getTournamentLogChannel(t.guild_id);
    let removed = await removeExtraCategories(client, t);
    await cleanupSupportTickets(client, t);
    const unsaved = new Set((await ticketsWithChannels(t, { support: true })).map(x => x.channel_id)); // kept: nothing said is lost
    if (t.discord_category_id) {
        for (const channel of [...guild.channels.cache.values()].filter(c => c.parentId === t.discord_category_id && c.id !== logChannelId && !unsaved.has(c.id))) {
            await channel.delete(`Tournament "${t.name}" channels removed`).then(() => removed++).catch(() => {});
        }
        const category = guild.channels.cache.get(t.discord_category_id);
        if (category) await category.delete(`Tournament "${t.name}" channels removed`).then(() => removed++).catch(() => {});
    }
    // Forget the channels and posted messages (in deleted channels or not, they'd be stale).
    const cleared = Object.fromEntries(LAYOUT.filter(c => c.key !== "log").map(c => [c.key, null]));
    await setChannels(t.id, {
        ...cleared, discord_category_id: null, signup_message_id: null, rules_message_id: null, info_message_id: null,
        schedule_message_id: null, vip_message_id: null, winners_message_id: null, support_message_id: null,
    });
    await q(null, "UPDATE tournament_groups SET results_message_id = NULL WHERE tournament_id = ?", [t.id]);
    if (note) await sendTournamentLog(client, t.guild_id, `🗑️ **${t.name}**'s Discord channels were deleted. The tournament is still on the panel and can be reinstated.`);
    return removed;
}

// Brings a finished tournament back on Discord: its category and channels (missing ones
// only), rules, information, schedule, published standings and the winners. Visibility
// (public / private) is as it was; archived tournaments come back read-only.
export async function reinstateOnDiscord(client, t) {
    if (!["completed", "cancelled"].includes(t.status)) throw new TournamentError("Only finished tournaments can be reinstated. A running one uses Settings → Create channels.");
    const made = await createTournamentChannels(client, t, { vip: false });
    if (made.problem) throw new TournamentError(`Couldn't create the channels: ${made.problem}`);
    let fresh = await getTournament(t.id, t.guild_id);
    await applyTournamentVisibility(client, fresh).catch(error => reportFailure(client, t, "change who can see the channels", error));
    const posted = [];
    for (const kind of ["rules", "info"]) {
        if (!fresh[`${kind}_channel_id`]) continue;
        await postTournamentMessage(client, fresh, kind, fresh[`${kind}_channel_id`]).then(() => posted.push(kind === "info" ? "information" : kind)).catch(error => reportFailure(client, t, `post the ${kind === "info" ? "information" : kind} message`, error));
        fresh = await getTournament(t.id, t.guild_id);
    }
    if (fresh.schedule_channel_id && (await getSchedule(fresh)).length) {
        await postTournamentMessage(client, fresh, "schedule", fresh.schedule_channel_id).then(() => posted.push("schedule")).catch(error => reportFailure(client, t, "post the schedule", error));
        fresh = await getTournament(t.id, t.guild_id);
    }
    if (fresh.results_channel_id) {
        await republishAll(client, fresh, null).then(() => posted.push("standings")).catch(error => reportFailure(client, t, "post the standings", error));
    }
    if (fresh.winners_announced_at && fresh.announce_channel_id) {
        const final = await finalStandings(fresh);
        const channel = final ? await client.channels.fetch(fresh.announce_channel_id).catch(() => null) : null;
        if (channel?.send) {
            const message = await channel.send({ embeds: [winnersEmbed(fresh, final)], allowedMentions: { parse: [] } });
            await setChannels(t.id, { winners_message_id: message.id });
            posted.push("winners");
        }
    }
    if (fresh.archived_at) await archiveChannels(client, fresh, { log: false }).catch(error => reportFailure(client, t, "make the channels read-only", error));
    await sendTournamentLog(client, t.guild_id, `♻️ **${t.name}** was reinstated on Discord (${made.created} channel${made.created === 1 ? "" : "s"} created${posted.length ? `; posted ${posted.join(", ")}` : ""}).`);
    return { created: made.created, posted };
}
