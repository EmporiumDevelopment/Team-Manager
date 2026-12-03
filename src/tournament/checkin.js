import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, MessageFlags } from "discord.js";
import { getTournament } from "../services/tournament/tournaments.js";
import { checkInByCaptain, getCheckInState, processAutoCheckIns, processCheckIns, setGroupCheckInMessage } from "../services/tournament/checkin.js";
import { groupLabel } from "../services/tournament/groupNames.js";
import { q, TournamentError } from "../services/tournament/db.js";
import { tournamentEvents } from "../services/tournament/events.js";
import { addScheduledJob } from "./scheduler.js";
import { reportFailure, requireChannel, sendTournamentLog } from "./log.js";
import { supportButton } from "./supportTickets.js";
import { syncActiveStageRoles } from "./groupSpaces.js";

// Discord side of check-in: one message per group in its announcements channel with
// the schedule, the deadline (in every reader's own time zone), who has checked in,
// and a Check in button. The message updates as teams check in or get replaced.

export const CHECKIN_PREFIX = "tcheck";
const COLOUR = 0x9D00FF;
const ts = (ms, style) => `<t:${Math.floor(Number(ms) / 1000)}:${style}>`;

export function isCheckInInteraction(customId) {
    return customId.startsWith(`${CHECKIN_PREFIX}:`);
}

function checkInMessage(t, state, group) {
    const { stage } = state;
    // Each group has its own deadline (older check-ins used the stage's).
    const deadline = Number(group.checkin_deadline ?? stage.checkin_deadline);
    const open = stage.checkin_status === "open" && (deadline > Date.now() || group.entries.some(e => e.state === "waiting"));
    const text = group.checkin_text ?? (group.checkin_opened_at ? "" : stage.checkin_text ?? "");
    const gameLine = group.checkin_game_at ? `🎮 Your games start **${ts(group.checkin_game_at, "F")}** (${ts(group.checkin_game_at, "R")}).` : "";
    const lines = group.entries.map(({ team, row, state: s }) => {
        const mark = s === "in" ? "✅" : s === "late" ? "❌" : "⏳";
        const extra = row?.is_replacement && s !== "in" ? ` · moved up from the waitlist, check in ${ts(row.deadline, "R")}` : "";
        return `${mark} **${team?.name ?? "?"}**${extra}`;
    });
    const checked = group.entries.filter(e => e.state === "in").length;
    const embed = new EmbedBuilder()
        .setColor(COLOUR)
        .setTitle(`Check-in · ${groupLabel(stage, group)} · ${t.name}`.slice(0, 256))
        .setDescription([
            text,
            gameLine,
            "",
            open
                ? `**Check in before ${ts(deadline, "F")}** (${ts(deadline, "R")}). Teams that don't check in lose their spot to the next team in line.`
                : "**Check-in is closed.**",
            "",
            `**Teams (${checked}/${group.entries.length} checked in)**`,
            ...lines,
        ].join("\n").slice(0, 4000));
    const button = new ButtonBuilder()
        .setCustomId(`${CHECKIN_PREFIX}:${stage.id}`)
        .setLabel(open ? "Check in" : "Check-in closed")
        .setStyle(ButtonStyle.Success)
        .setDisabled(!open);
    return { embeds: [embed], components: [new ActionRowBuilder().addComponents(button, supportButton(t))] };
}

// Posts a fresh check-in message in each group whose check-in is open (or only the
// given groups), deleting older ones and pinging the group's role.
export async function postCheckInMessages(client, tournamentId, guildId, stageId, { groupIds = null } = {}) {
    const t = await getTournament(tournamentId, guildId);
    if (!t) return;
    const state = await getCheckInState(t, stageId);
    const missing = [];
    const targets = state.groups.filter(g => (groupIds ? groupIds.includes(g.id) : g.entries.some(e => e.row)));
    for (const group of targets) {
        const channel = group.announce_channel_id ? await client.channels.fetch(group.announce_channel_id).catch(() => null) : null;
        if (!channel) { missing.push(groupLabel(state.stage, group)); continue; }
        if (group.checkin_message_id) await channel.messages.delete(group.checkin_message_id).catch(() => {});
        const sent = await channel.send({
            content: group.role_id ? `<@&${group.role_id}>` : undefined,
            allowedMentions: { roles: group.role_id ? [group.role_id] : [] },
            ...checkInMessage(t, state, group),
        });
        await setGroupCheckInMessage(group.id, sent.id);
    }
    const names = targets.map(g => groupLabel(state.stage, g)).join(", ");
    const deadline = Math.max(...targets.map(g => Number(g.checkin_deadline ?? state.stage.checkin_deadline) || 0));
    await sendTournamentLog(client, t.guild_id, missing.length
        ? `⚠️ Check-in for **${t.name}** · ${names} sent, but these groups have no announcements channel: ${missing.join(", ")}. Use Create / repair on the stage page, then Repost.`
        : `📋 Check-in sent for **${t.name}** · ${names}, deadline ${ts(deadline, "F")}.`);
}

export async function refreshCheckInMessages(client, tournamentId, guildId, stageId) {
    const t = await getTournament(tournamentId, guildId);
    if (!t) return;
    const state = await getCheckInState(t, stageId);
    if (state.stage.checkin_status === "none") return;
    for (const group of state.groups) {
        if (!group.checkin_message_id || !group.announce_channel_id) continue;
        const channel = await client.channels.fetch(group.announce_channel_id).catch(() => null);
        const message = await channel?.messages?.fetch(group.checkin_message_id).catch(() => null);
        if (message) await message.edit(checkInMessage(t, state, group)).catch(error => reportFailure(client, t, "update a check-in message", error));
    }
}

export async function handleCheckInInteraction(interaction) {
    const stageId = Number(interaction.customId.split(":")[1]);
    const [stage] = await q(null, "SELECT tournament_id FROM tournament_stages WHERE id = ?", [stageId]);
    const t = stage ? await getTournament(stage.tournament_id, interaction.guildId) : null;
    if (!t) return interaction.reply({ content: "This check-in no longer exists.", flags: MessageFlags.Ephemeral });
    try {
        const team = await checkInByCaptain(t, stageId, interaction.user.id);
        await sendTournamentLog(interaction.client, t.guild_id, `✅ **${team.name}** checked in for **${t.name}** (<@${interaction.user.id}>).`);
        return interaction.reply({ content: `✅ **${team.name}** is checked in. Good luck!`, flags: MessageFlags.Ephemeral });
    } catch (error) {
        if (!(error instanceof TournamentError)) throw error;
        return interaction.reply({ content: `⚠️ ${error.message}`, flags: MessageFlags.Ephemeral });
    }
}

// Pings the replacement's captain in the group's announcements channel: they have to
// check in fast so the games aren't held up.
export async function announceReplacement(client, { groupId, removed, replacement, deadline }) {
    const [group] = await q(null, "SELECT announce_channel_id FROM tournament_groups WHERE id = ?", [groupId]);
    if (!group?.announce_channel_id || !replacement) return;
    const channel = await requireChannel(client, group.announce_channel_id, "group's announcements");
    const captain = replacement.captain_discord_id;
    const until = deadline ? ` You have until ${ts(deadline, "t")} (${ts(deadline, "R")}), or the spot goes to the next team.` : "";
    await channel.send({
        content: `<@${captain}> **${replacement.name}** takes the place of **${removed.name}**, who didn't check in. **Check in ASAP** with the button on the check-in message above.${until}`,
        allowedMentions: { users: [captain] },
    });
}

// ---------- wiring ----------

export function attachCheckIn(client) {
    const timers = new Map();
    tournamentEvents.on("checkin", ({ tournament, stageId, kind, groupIds = null }) => {
        const run = kind === "opened"
            ? () => postCheckInMessages(client, tournament.id, tournament.guild_id, stageId, { groupIds })
            : () => refreshCheckInMessages(client, tournament.id, tournament.guild_id, stageId);
        const key = `${stageId}:${kind}:${groupIds?.join(",") ?? ""}`;
        clearTimeout(timers.get(key));
        timers.set(key, setTimeout(() => {
            timers.delete(key);
            run().catch(error => reportFailure(client, tournament, kind === "opened" ? "post the check-in messages" : "update the check-in messages", error));
            // Replacements need their group role, removed teams lose it.
            syncActiveStageRoles(client, tournament.id, tournament.guild_id).catch(error => reportFailure(client, tournament, "update the group roles", error));
        }, kind === "opened" ? 0 : 1500));
    });

    // Scheduled first check-ins, then every later group's check-in from the schedule.
    addScheduledJob(async (jobClient, now) => {
        for (const action of await processAutoCheckIns(now)) {
            const label = groupLabel(action.stage, action.group);
            await sendTournamentLog(jobClient, action.tournament.guild_id, `📋 ${action.scheduled ? "Scheduled" : "Automatic"} check-in opened for **${action.tournament.name}** · ${label}, deadline ${ts(action.deadline, "F")}.`);
        }
    });

    addScheduledJob(async (jobClient, now) => {
        for (const action of await processCheckIns(now)) {
            const { tournament: t } = action;
            if (action.closed) {
                await sendTournamentLog(jobClient, t.guild_id, `📋 Check-in for **${t.name}** is closed.`);
            } else if (action.removed) {
                await sendTournamentLog(jobClient, t.guild_id, `⏱️ **${action.removed.name}** missed the check-in for **${t.name}** and was removed.${action.replacement ? ` **${action.replacement.name}** moved up from the waitlist into its spot.` : " The waitlist is empty, so the spot stays open."}`);
                if (action.replacement) await announceReplacement(jobClient, action).catch(error => reportFailure(jobClient, t, `tell ${action.replacement.name} they've moved up from the waitlist`, error));
            }
        }
    });
}
