import { EmbedBuilder } from "discord.js";
import { addScheduledJob } from "./scheduler.js";
import { reportFailure, requireChannel, sendTournamentLog } from "./log.js";
import { dueReminders, mapForGame, markReminderSent } from "../services/tournament/matchday.js";
import { getStructure } from "../services/tournament/draw.js";
import { stageStartTimes } from "../services/tournament/schedule.js";
import { groupLabel } from "../services/tournament/groupNames.js";

// "Starting soon" ping for each group, a set time (Settings → Match day, default 30
// minutes) before its first game on the schedule, in the group's announcements channel.
// Later games need no reminder: posting the room info pings the group.

const ts = (ms, style) => `<t:${Math.floor(Number(ms) / 1000)}:${style}>`;

export function reminderPayload(t, stage, group, gameAt) {
    const maps = Array.from({ length: stage.games }, (_, i) => mapForGame(t, i + 1)).filter(Boolean);
    const embed = new EmbedBuilder()
        .setColor(0xF59E0B)
        .setTitle(`⏰ Starting soon · ${groupLabel(stage, group)}`.slice(0, 256))
        .setDescription([
            `Your **${stage.name}** games start **${ts(gameAt, "F")}** (${ts(gameAt, "R")}).`,
            "",
            "✅ Get your whole team online and ready.",
            `🔒 Room details for each game are posted in ${group.room_channel_id ? `<#${group.room_channel_id}>` : "your group's room-id channel"} shortly before it starts.`,
            maps.length ? `🗺️ Maps: ${maps.map((m, i) => `${i + 1}. ${m}`).join(" · ")}` : null,
        ].filter(line => line !== null).join("\n"))
        .setFooter({ text: `${t.name} · ${stage.name}` });
    return {
        content: group.role_id ? `<@&${group.role_id}>` : undefined,
        allowedMentions: { roles: group.role_id ? [group.role_id] : [] },
        embeds: [embed],
    };
}

export async function sendReminder(client, { t, stage, group, gameAt }) {
    if (!group.announce_channel_id) return false;
    const channel = await requireChannel(client, group.announce_channel_id, "group's announcements");
    await channel.send(reminderPayload(t, stage, group, gameAt));
    await sendTournamentLog(client, t.guild_id, `⏰ "Starting soon" sent to **${groupLabel(stage, group)}** (${t.name}), first game ${ts(gameAt, "t")}.`);
    return true;
}

let attached = false;
export function attachReminders() {
    if (attached) return;
    attached = true;
    addScheduledJob(async (client, now) => {
        for (const due of await dueReminders(now, stageStartTimes, getStructure)) {
            if (!(await markReminderSent(due.group.id, now))) continue; // sent once, even if posting fails
            await sendReminder(client, due).catch(error => reportFailure(client, due.t, `send the "Starting soon" reminder to ${groupLabel(due.stage, due.group)}`, error));
        }
    });
}
