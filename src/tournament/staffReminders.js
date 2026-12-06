import { addScheduledJob } from "./scheduler.js";
import { reportFailure, sendTournamentLog } from "./log.js";
import { postSupportMessages, syncSupportAccess } from "./supportTickets.js";
import { syncStaffRoles } from "./staffRole.js";
import { ensureStaffChat, ensureSupportChannel, staffMembers } from "./tournamentChannels.js";
import { accessVersion } from "../services/panelAccess.js";
import { getManagerRoleId } from "../services/botManager.js";
import { q } from "../services/tournament/db.js";
import { dueStaffReminders, markStaffReminded, ROLES } from "../services/tournament/schedule.js";

// Schedule reminders in each tournament's staff-chat:
//   the day before   a match day with open slots: every staff member is pinged to claim one
//   2 hours before   who does what; pings the people on it, or everyone if slots are open
// Tournaments without their own category get them in the logs channel, without pings.

const ts = (ms, style) => `<t:${Math.floor(Number(ms) / 1000)}:${style}>`;

export function staffReminderText({ t, section, day, title, startsAt, open, soon }) {
    const name = title === section.name ? title : `${section.name} · ${title}`;
    const lines = Object.entries(ROLES).map(([role, label]) => {
        const slots = day.slots.filter(s => s.role === role);
        return slots.length ? `**${label}**: ${slots.map(s => (s.user_id ? `<@${s.user_id}>` : "nobody yet")).join(", ")}` : null;
    }).filter(Boolean);
    const panel = process.env.PANEL_URL?.replace(/\/+$/, "");
    const claim = panel ? `Claim a task: <${panel}/g/${t.guild_id}/t/${t.id}/calendar/view/${section.id}>` : "Claim a task on the panel's schedule.";
    return [
        soon ? `⏰ **${name}** starts ${ts(startsAt, "R")} (${ts(startsAt, "t")}).` : `⚠️ **${name}** still needs staff. It starts ${ts(startsAt, "F")}.`,
        ...lines,
        open.length ? claim : null,
    ].filter(Boolean).join("\n");
}

export async function sendStaffReminder(client, due) {
    const { t, day, open } = due;
    const text = staffReminderText(due);
    const channel = await ensureStaffChat(client, t);
    if (!channel) return sendTournamentLog(client, t.guild_id, `**${t.name}**\n${text}`);

    const onIt = day.slots.map(s => s.user_id).filter(Boolean);
    const users = [...new Set([...onIt, ...(open.length ? await staffMembers(client.guilds.cache.get(t.guild_id), t) : [])])].slice(0, 50);
    const roleId = users.length ? null : await getManagerRoleId(t.guild_id); // no staff list: the bot managers run it
    const extra = users.filter(id => !onIt.includes(id)).map(id => `<@${id}>`); // the rest are named in the text
    await channel.send({
        content: [text, roleId ? `<@&${roleId}>` : extra.join(" ")].filter(Boolean).join("\n"),
        allowedMentions: { users, roles: roleId ? [roleId] : [] },
    });
}

let syncedAccess = null;

// After the Staff page changes (and once at start-up): staff get their role, running tournaments get their
// staff-chat and support channel if they don't have them, and the right people can see it.
export async function syncStaffChats(client) {
    if (syncedAccess === accessVersion()) return;
    syncedAccess = accessVersion();
    await syncStaffRoles(client);
    const running = await q(null, "SELECT * FROM tournaments WHERE status NOT IN ('completed', 'cancelled') AND discord_category_id IS NOT NULL");
    for (const t of running) {
        await ensureStaffChat(client, t).catch(error => reportFailure(client, t, "update the staff chat", error));
        await ensureSupportChannel(client, t).catch(error => reportFailure(client, t, "create the support channel", error));
    }
    await syncSupportAccess(client);
}

let attached = false;
export function attachStaffReminders() {
    if (attached) return;
    attached = true;
    addScheduledJob(syncStaffChats);
    addScheduledJob(postSupportMessages);
    addScheduledJob(async (client, now) => {
        for (const due of await dueStaffReminders(now)) {
            await markStaffReminded(due); // sent once, even if posting fails
            await sendStaffReminder(client, due).catch(error => reportFailure(client, due.t, "remind the staff about a match day", error));
        }
    });
}
