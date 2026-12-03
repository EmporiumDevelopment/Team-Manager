import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, MessageFlags } from "discord.js";
import { getTournament } from "../services/tournament/tournaments.js";
import { getRound, getRoundView, markReminded, setRoundMessage, togglePick } from "../services/tournament/picks.js";
import { formatDay } from "../services/tournament/schedule.js";
import { TournamentError } from "../services/tournament/db.js";
import { tournamentEvents } from "../services/tournament/events.js";
import { getTeam } from "../services/tournament/teams.js";
import { dmCaptain } from "./discord.js";
import { syncTeamCaptainRole } from "./captainRoles.js";
import { reportFailure, sendTournamentLog } from "./log.js";
import { groupColour } from "../services/tournament/groupNames.js";

// Discord side of day picks: one message per stage with its groups (days), how many
// teams can play each, and a button per group. A captain presses every group their
// team can play (again to take it off); the reply shows their days. Posted in the
// announcements channel (else the sign-up channel), pinging the captain role.

export const PICK_PREFIX = "tpick";
const COLOUR = 0x9D00FF;
const ts = (ms, style) => `<t:${Math.floor(Number(ms) / 1000)}:${style}>`;

export function isPickInteraction(customId) {
    return customId.startsWith(`${PICK_PREFIX}:`);
}

const dayName = day => (day.startsAt ? `${day.label} · ${formatDay(day.startsAt)}` : day.label);

export function pickMessage(t, view) {
    const { round, days } = view;
    const open = round.status === "open";
    const firstStage = round.stage_order === 1;
    const state = {
        closed: "🔒 **Picks are closed.** The groups are drawn soon.",
        drawn: "✅ **The groups are drawn.** Check the announcement for your group.",
        cancelled: "Picks for this stage were stopped.",
    }[round.status];
    const rule = firstStage ? "Teams that don't pick go on the waitlist." : "Teams that don't pick can be put on any day.";
    // The start time most groups share goes at the top; a group starting at another
    // time says so on its own line.
    const DAY_MS = 24 * 60 * 60 * 1000;
    const timeOf = ms => ((Number(ms) % DAY_MS) + DAY_MS) % DAY_MS;
    const tally = new Map();
    for (const day of days) if (day.startsAt) tally.set(timeOf(day.startsAt), (tally.get(timeOf(day.startsAt)) ?? 0) + 1);
    const usual = [...tally.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    const usualDay = days.find(day => day.startsAt && timeOf(day.startsAt) === usual);
    const lines = days.map(day => {
        const when = day.startsAt
            ? `${ts(day.startsAt, "D")}${timeOf(day.startsAt) === usual ? "" : ` · starts at **${ts(day.startsAt, "t")}**`} · `
            : "";
        return `${groupColour(day.number).emoji} **${day.label}**\n` +
            `> ${when}${day.count} team${day.count === 1 ? "" : "s"} can play${day.only ? ` (${day.only} only this day)` : ""}`;
    });
    const top = open
        ? [`Press **every group your team can play**. Press it again to take it off.`, usualDay ? `🕗 All games start at **${ts(usualDay.startsAt, "t")}**.` : null]
        : [state];
    const embed = new EmbedBuilder()
        .setColor(COLOUR)
        .setTitle(`📅 Pick your days · ${round.stage_name} · ${t.name}`.slice(0, 256))
        .setDescription([...top.filter(Boolean), "", ...lines].join("\n").slice(0, 4096))
        .setFooter({ text: `${view.picked.length} of ${view.eligible} teams have picked${open ? ` · ${rule}` : ""}` });
    // "Group Red" with the group's colour as an emoji.
    const buttons = days.slice(0, 25).map(day => new ButtonBuilder()
        .setCustomId(`${PICK_PREFIX}:${round.id}:${day.number}`)
        .setLabel(day.label.slice(0, 80))
        .setEmoji(groupColour(day.number).emoji)
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(!open));
    const rows = [];
    for (let i = 0; i < buttons.length; i += 5) rows.push(new ActionRowBuilder().addComponents(buttons.slice(i, i + 5)));
    return { embeds: [embed], components: rows };
}

async function channelFor(client, t) {
    for (const id of [t.announce_channel_id, t.signup_channel_id]) {
        const channel = id ? await client.channels.fetch(id).catch(() => null) : null;
        if (channel?.send) return channel;
    }
    return null;
}

// Posts the round's message (replacing an older one) and pings the captains.
export async function postPickMessage(client, tournamentId, guildId, roundId) {
    const t = await getTournament(tournamentId, guildId);
    const round = await getRound(roundId);
    if (!t || !round) return false;
    const channel = await channelFor(client, t);
    if (!channel) {
        await sendTournamentLog(client, t.guild_id, `⚠️ Day picks for **${t.name}** · ${round.stage_name} are open, but there's no announcements or sign-up channel to post them in.`);
        return false;
    }
    if (round.channel_id && round.message_id) {
        const old = await client.channels.fetch(round.channel_id).catch(() => null);
        await old?.messages?.delete(round.message_id).catch(() => {});
    }
    const role = t.captain_role_id && channel.guild?.roles.cache.has(t.captain_role_id) ? t.captain_role_id : null;
    const sent = await channel.send({
        content: role ? `<@&${role}> pick the days you can play for **${round.stage_name}**.` : undefined,
        allowedMentions: { roles: role ? [role] : [] },
        ...pickMessage(t, await getRoundView(t, round)),
    });
    await setRoundMessage(round.id, channel.id, sent.id);
    await sendTournamentLog(client, t.guild_id, `📅 Day picks for **${t.name}** · ${round.stage_name} posted in <#${channel.id}>.`);
    return true;
}

export async function refreshPickMessage(client, tournamentId, guildId, roundId, { remove = false } = {}) {
    const t = await getTournament(tournamentId, guildId);
    const round = await getRound(roundId);
    if (!t || !round?.channel_id || !round.message_id) return;
    const channel = await client.channels.fetch(round.channel_id).catch(() => null);
    const message = await channel?.messages?.fetch(round.message_id).catch(() => null);
    if (!message) return;
    if (remove) {
        await channel.messages.delete(message.id).catch(() => {});
        await setRoundMessage(round.id, null, null);
        return;
    }
    await message.edit(pickMessage(t, await getRoundView(t, round)));
}

// Messages every captain whose team hasn't picked yet. Returns { sent, missing }.
export async function remindMissing(client, t, round) {
    if (round.status !== "open") throw new TournamentError("Picks are closed, so there's nobody to remind.");
    const view = await getRoundView(t, round);
    const link = round.channel_id && round.message_id ? `https://discord.com/channels/${t.guild_id}/${round.channel_id}/${round.message_id}` : null;
    let sent = 0;
    for (const team of view.missing) {
        const text = `📅 **${team.name}** hasn't picked its days for **${round.stage_name}** in **${t.name}** yet. ` +
            `${link ? `Press every group you can play here: ${link}` : "Press every group you can play on the day picks message."}` +
            (round.stage_order === 1 ? "\nTeams that don't pick won't be drawn into a group." : "");
        if (await dmCaptain(client, t, team, text).catch(() => null)) sent++;
    }
    await markReminded(round.id);
    return { sent, missing: view.missing.length };
}

export async function handlePickInteraction(interaction) {
    const [, roundIdText, groupText] = interaction.customId.split(":");
    const round = await getRound(roundIdText);
    const t = round ? await getTournament(round.tournament_id, interaction.guildId) : null;
    if (!t) return interaction.reply({ content: "These day picks no longer exist.", flags: MessageFlags.Ephemeral });
    try {
        const { team, picks } = await togglePick(t, round.id, interaction.user.id, groupText);
        const view = await getRoundView(t, round);
        const names = picks.map(n => dayName(view.days[n - 1] ?? { label: `Group ${n}` }));
        const content = picks.length
            ? `✅ **${team.name}** can play: ${names.map(n => `**${n}**`).join(", ")}.\nPress a group again to take it off.`
            : `**${team.name}** has no days picked. ${round.stage_order === 1 ? "Teams without picks won't be drawn into a group." : "Teams without picks can be placed on any day."}`;
        return interaction.reply({ content, flags: MessageFlags.Ephemeral });
    } catch (error) {
        if (!(error instanceof TournamentError)) throw error;
        return interaction.reply({ content: `⚠️ ${error.message}`, flags: MessageFlags.Ephemeral });
    }
}

// ---------- wiring ----------

export function attachPicks(client) {
    const timers = new Map();
    const later = (key, tournament, what, fn, ms = 1500) => {
        clearTimeout(timers.get(key));
        timers.set(key, setTimeout(() => {
            timers.delete(key);
            fn().catch(error => reportFailure(client, tournament, what, error));
        }, ms));
    };

    tournamentEvents.on("picks", ({ tournament, roundId, kind }) => {
        if (kind === "opened") {
            clearTimeout(timers.get(`picks:${roundId}`));
            later(`picks-post:${roundId}`, tournament, "post the day picks message", () => postPickMessage(client, tournament.id, tournament.guild_id, roundId), 0);
            return;
        }
        later(`picks:${roundId}`, tournament, "update the day picks message", () => refreshPickMessage(client, tournament.id, tournament.guild_id, roundId, { remove: kind === "cancelled" }));
    });

    // After a draw with picks: captains hear why they're waiting, out, or in after all.
    tournamentEvents.on("picksOutcome", ({ tournament, stageName, waitlisted = [], lost = [], movedIn = [] }) => {
        (async () => {
            const t = await getTournament(tournament.id, tournament.guild_id) ?? tournament;
            const teams = new Map();
            for (const id of [...waitlisted.map(w => w.id), ...lost, ...movedIn]) teams.set(id, await getTeam(t.id, id));
            const notify = async (id, text) => {
                const team = teams.get(id);
                if (!team) return;
                await syncTeamCaptainRole(client, t.id, t.guild_id, team.id).catch(error => reportFailure(client, t, "update a captain's role", error));
                await dmCaptain(client, t, team, text).catch(error => reportFailure(client, t, "message a captain", error));
            };
            for (const { id, reason } of waitlisted) await notify(id, `⏳ **${t.name}**: ${reason}`);
            for (const id of lost) {
                await notify(id, `❌ **${t.name}**: every day **${teams.get(id)?.name ?? "your team"}** picked for ${stageName} was full, so its place went to the next best team that could play.`);
            }
            for (const id of movedIn) await notify(id, `✅ **${t.name}**: a place opened up in **${stageName}** and your team is in! Check the groups announcement for your group.`);
            const names = ids => ids.map(id => teams.get(id)?.name).filter(Boolean).join(", ");
            const parts = [
                waitlisted.length ? `${waitlisted.length} to the waitlist (${names(waitlisted.map(w => w.id))})` : null,
                lost.length ? `${lost.length} without room on their days (${names(lost)})` : null,
                movedIn.length ? `${movedIn.length} moved up (${names(movedIn)})` : null,
            ].filter(Boolean);
            if (parts.length) await sendTournamentLog(client, t.guild_id, `📅 ${stageName} of **${t.name}** drawn from day picks: ${parts.join(" · ")}.`.slice(0, 1900));
        })().catch(error => reportFailure(client, tournament, "tell captains how the day picks turned out", error));
    });
}
