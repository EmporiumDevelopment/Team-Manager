import { ChannelType, PermissionFlagsBits as P } from "discord.js";
import { getTournament, getTournamentLogChannel, setChannels, setTournamentLogChannel } from "../services/tournament/tournaments.js";
import { getManagerRoleId } from "../services/botManager.js";
import { getMasterId, isDeveloper, listStaff } from "../services/panelAccess.js";
import { q, TournamentError } from "../services/tournament/db.js";
import { spaceProblem } from "./groupSpaces.js";
import { addNotice, getDmThread, setDmThread } from "../services/tournament/notices.js";

// A tournament's own Discord category, made when it's created (or later from Settings).
// It starts private (bot manager role only); made public (from Settings, or by opening
// registration) the public channels become readable by everyone, or in test mode only
// by the chosen test role / members:
//   announcements, information, schedule, results, rules, registration, support and vip, which
//   everyone reads and only the bot and staff write in; captain-chat for the captain
//   role; staff-chat for everyone on the panel's Staff page (schedule reminders go there); tournament-logs for staff, unless the server already has a logs channel; and
//   a private "VIP tickets" category the VIP ticket channels open in.
// Each channel is saved as the tournament's channel for that job, so the panel's
// "post" buttons start there. Channels the tournament already has are left alone.
// The category stays when the tournament is deleted: it holds the server's history.

export const LAYOUT = [
    { key: "announce_channel_id", name: "announcements", access: "read", topic: "Registration opening and closing, and tournament news." },
    { key: "info_channel_id", name: "information", access: "read", topic: "How the tournament works." },
    { key: "schedule_channel_id", name: "schedule", access: "read", topic: "Match days and start times." },
    { key: "results_channel_id", name: "results", access: "read", topic: "Standings after each game." },
    { key: "rules_channel_id", name: "rules", access: "read", topic: "Tournament rules." },
    { key: "signup_channel_id", name: "registration", access: "read", topic: "Register your team here." },
    { key: "support_channel_id", name: "support", access: "read", topic: "Need help? Open a private chat with the staff." },
    { key: "captain_chat_channel_id", name: "captain-chat", access: "captains", topic: "Chat for team captains." },
    { key: "staff_chat_channel_id", name: "staff-chat", access: "team", topic: "Chat for tournament staff, and reminders for the schedule." },
    { key: "log", name: "tournament-logs", access: "staff", topic: "What staff and the bot did." },
    { key: "vip_channel_id", name: "vip", access: "read", topic: "Buy a VIP slot." },
];

const BOT = [P.ViewChannel, P.SendMessages, P.EmbedLinks, P.AttachFiles, P.ReadMessageHistory, P.ManageMessages, P.MentionEveryone,
    P.CreatePrivateThreads, P.SendMessagesInThreads, P.ManageThreads];
const STAFF = [P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.EmbedLinks, P.AttachFiles];

// Who sees the public channels: nobody but staff while the tournament is private
// (the default while it's set up); everyone once it's public; and in test mode only
// the chosen test role / members, so the server doesn't see a rehearsal.
function visibility(t) {
    if (!Number(t.channels_public)) return { hidden: true, viewers: [] };
    if (!Number(t.test_mode)) return { hidden: false, viewers: [] };
    const viewers = [t.test_viewer_role_id, ...String(t.test_viewer_ids ?? "").split(",")].filter(Boolean);
    return { hidden: true, viewers };
}

const READ_ONLY = { allow: [P.ViewChannel, P.ReadMessageHistory], deny: [P.SendMessages, P.CreatePublicThreads, P.CreatePrivateThreads] };

function overwrites(guild, access, { managerRoleId, captainRoleId, staff = [], hidden = false, viewers = [] }) {
    const list = [{ id: guild.members.me.id, allow: BOT }];
    if (access === "read" && !hidden) {
        list.push({ id: guild.id, ...READ_ONLY });
    } else {
        list.push({ id: guild.id, deny: [P.ViewChannel] });
    }
    if (access === "read") {
        for (const id of viewers) list.push({ id, type: guild.roles.cache.has(id) ? 0 : 1, ...READ_ONLY });
    }
    if (access === "captains" && captainRoleId && guild.roles.cache.has(captainRoleId)) {
        list.push({ id: captainRoleId, allow: STAFF });
    }
    // Panel staff don't need the bot manager role, so they're let in one by one.
    if (access === "team") for (const id of staff) list.push({ id, type: 1, allow: STAFF });
    if (managerRoleId && guild.roles.cache.has(managerRoleId)) list.push({ id: managerRoleId, allow: STAFF });
    return list;
}

const exists = (guild, id) => Boolean(id && guild.channels.cache.has(id));

// Creates the category and whichever channels are missing. Returns a summary for the
// panel / command; a missing permission comes back as text rather than an error.
// vip: false skips the VIP tickets category (reinstating a finished tournament).
export async function createTournamentChannels(client, t, { vip = true } = {}) {
    const guild = client.guilds.cache.get(t.guild_id);
    const problem = spaceProblem(guild);
    if (problem) return { created: 0, problem };
    const managerRoleId = await getManagerRoleId(t.guild_id);
    const logChannelId = await getTournamentLogChannel(t.guild_id);
    const reason = `Tournament "${t.name}"`;
    const opts = { managerRoleId, captainRoleId: t.captain_role_id, staff: await staffMembers(guild, t), ...visibility(t) };

    let category = exists(guild, t.discord_category_id) ? guild.channels.cache.get(t.discord_category_id) : null;
    if (!category) {
        category = await guild.channels.create({
            name: t.name.slice(0, 100), type: ChannelType.GuildCategory,
            permissionOverwrites: overwrites(guild, "read", opts), reason,
        });
        await setChannels(t.id, { discord_category_id: category.id });
    }

    let created = 0;
    const saved = {};
    for (const channel of LAYOUT) {
        const current = channel.key === "log" ? logChannelId : t[channel.key];
        if (exists(guild, current)) continue;
        const made = await guild.channels.create({
            name: channel.name, type: ChannelType.GuildText, parent: category.id, topic: channel.topic,
            permissionOverwrites: overwrites(guild, channel.access, opts), reason,
        });
        created++;
        if (channel.key === "log") await setTournamentLogChannel(t.guild_id, made.id);
        else saved[channel.key] = made.id;
    }
    if (saved.support_channel_id) saved.support_message_id = null; // posted by supportTickets.js
    if (Object.keys(saved).length) await setChannels(t.id, saved);
    if (vip && await ensureVipCategory(client, t)) created++;
    return { created, problem: null, categoryId: category.id };
}

// The panel's staff who are in the server: the master, the Staff page, and the bot's
// developer when they're on this tournament's schedule.
export async function staffMembers(guild, t) {
    const claimed = await q(null, "SELECT DISTINCT user_id FROM tournament_schedule_slots WHERE tournament_id = ? AND user_id IS NOT NULL", [t.id]);
    const ids = [await getMasterId(guild.id), ...(await listStaff(guild.id)).map(s => s.user_id), ...claimed.map(c => c.user_id).filter(isDeveloper)];
    const unique = [...new Set(ids.filter(Boolean))];
    return unique.length ? [...(await guild.members.fetch({ user: unique })).keys()] : [];
}

// The tournament's staff-chat with the current staff let in, created if it's missing.
// null when the tournament has no category of its own.
export async function ensureStaffChat(client, t) {
    const guild = client.guilds.cache.get(t.guild_id);
    if (!guild || !exists(guild, t.discord_category_id)) return null;
    const problem = spaceProblem(guild);
    if (problem) throw new TournamentError(problem);
    const { name, topic, access } = LAYOUT.find(c => c.key === "staff_chat_channel_id");
    const permissionOverwrites = overwrites(guild, access, { managerRoleId: await getManagerRoleId(guild.id), staff: await staffMembers(guild, t) });
    const reason = `Tournament "${t.name}" staff`;
    if (exists(guild, t.staff_chat_channel_id)) {
        const channel = guild.channels.cache.get(t.staff_chat_channel_id);
        await channel.permissionOverwrites.set(permissionOverwrites, reason);
        return channel;
    }
    const channel = await guild.channels.create({ name, topic, type: ChannelType.GuildText, parent: t.discord_category_id, permissionOverwrites, reason });
    await setChannels(t.id, { staff_chat_channel_id: channel.id });
    return channel;
}

// Tournaments from before the support channel get one (once: a deleted one stays deleted).
export async function ensureSupportChannel(client, t) {
    const guild = client.guilds.cache.get(t.guild_id);
    if (!guild || t.support_channel_id || !exists(guild, t.discord_category_id)) return;
    const problem = spaceProblem(guild);
    if (problem) throw new TournamentError(problem);
    const { name, topic, access } = LAYOUT.find(c => c.key === "support_channel_id");
    const channel = await guild.channels.create({
        name, topic, type: ChannelType.GuildText, parent: t.discord_category_id, reason: `Tournament "${t.name}" support`,
        permissionOverwrites: overwrites(guild, access, { managerRoleId: await getManagerRoleId(guild.id), ...visibility(t) }),
    });
    await setChannels(t.id, { support_channel_id: channel.id, support_message_id: null });
}

// VIP tickets get their own private category (staff and the buyer see each ticket).
// Made with the tournament's channels, and again when the VIP message is posted or a
// ticket opens if it's missing. Returns the new category id, or null if one exists.
export async function ensureVipCategory(client, t) {
    const guild = client.guilds.cache.get(t.guild_id);
    if (!guild || exists(guild, t.vip_category_id) || spaceProblem(guild)) return null;
    const managerRoleId = await getManagerRoleId(t.guild_id);
    const staffRoleId = t.vip_role_id && guild.roles.cache.has(t.vip_role_id) ? t.vip_role_id : managerRoleId;
    const category = await guild.channels.create({
        name: `${t.name} · VIP tickets`.slice(0, 100), type: ChannelType.GuildCategory,
        permissionOverwrites: overwrites(guild, "staff", { managerRoleId: staffRoleId }), reason: `Tournament "${t.name}" VIP tickets`,
    });
    await setChannels(t.id, { vip_category_id: category.id });
    t.vip_category_id = category.id;
    return category.id;
}

// Support tickets open in their own private category, made with the first ticket.
// Tickets opened at the same moment share one. Returns its id.
const makingSupportCategory = new Map();
export function ensureSupportCategory(client, t) {
    if (!makingSupportCategory.has(t.id)) {
        makingSupportCategory.set(t.id, supportCategory(client, t).finally(() => makingSupportCategory.delete(t.id)));
    }
    return makingSupportCategory.get(t.id);
}

async function supportCategory(client, { id, guild_id: guildId }) {
    const t = await getTournament(id, guildId);
    const guild = client.guilds.cache.get(guildId);
    if (exists(guild, t.support_category_id)) return t.support_category_id;
    const category = await guild.channels.create({
        name: `${t.name.slice(0, 80)} · Support tickets`, type: ChannelType.GuildCategory,
        permissionOverwrites: overwrites(guild, "staff", { managerRoleId: await getManagerRoleId(guildId) }), reason: `Tournament "${t.name}" support tickets`,
    });
    await setChannels(id, { support_category_id: category.id });
    return category.id;
}

// Applies the tournament's visibility (private / public / test viewers) to its own
// category and the public channels in it; channels picked from elsewhere, captain-chat,
// tournament-logs and VIP tickets keep their permissions. Returns how many changed.
export async function applyTournamentVisibility(client, t) {
    const guild = client.guilds.cache.get(t.guild_id);
    if (!guild || spaceProblem(guild) || !exists(guild, t.discord_category_id)) return 0;
    const opts = { managerRoleId: await getManagerRoleId(t.guild_id), captainRoleId: t.captain_role_id, ...visibility(t) };
    const reason = `Tournament "${t.name}" is now ${!opts.hidden ? "public" : opts.viewers.length ? "visible to its testers" : "private"}`;
    const targets = [t.discord_category_id, ...LAYOUT.filter(c => c.access === "read").map(c => t[c.key])]
        .filter(id => exists(guild, id))
        .map(id => guild.channels.cache.get(id))
        .filter(channel => channel.id === t.discord_category_id || channel.parentId === t.discord_category_id);
    for (const channel of targets) await channel.permissionOverwrites.set(overwrites(guild, "read", opts), reason);
    return targets.length;
}

// The captain role changed: let the new one into captain-chat.
export async function syncCaptainChat(client, t) {
    const guild = client.guilds.cache.get(t.guild_id);
    const channel = exists(guild, t.captain_chat_channel_id) ? guild.channels.cache.get(t.captain_chat_channel_id) : null;
    if (!channel || spaceProblem(guild)) return;
    const opts = { managerRoleId: await getManagerRoleId(t.guild_id), captainRoleId: t.captain_role_id };
    await channel.permissionOverwrites.set(overwrites(guild, "captains", opts), `Tournament "${t.name}" captain role`);
}

// The person's private thread in the registration channel: the one they already have
// (reopened if it was archived), or a new one with them added (which notifies them).
// Only they and staff can see it.
async function dmThread(t, signup, member) {
    const known = await getDmThread(t.id, member.id);
    if (known) {
        const thread = signup.threads.cache?.get(known) ?? await signup.threads.fetch?.(known).catch(() => null);
        if (thread) {
            if (thread.archived) await thread.setArchived?.(false).catch(() => {});
            return thread;
        }
    }
    const thread = await signup.threads.create({
        name: `Messages for ${member.displayName ?? member.user?.username ?? "captain"}`.slice(0, 100),
        type: ChannelType.PrivateThread, invitable: false, autoArchiveDuration: 10080,
        reason: "Couldn't DM tournament messages",
    });
    await thread.members.add(member.id);
    await setDmThread(t.id, member.id, thread.id);
    return thread;
}

// Sends a captain (or would-be captain) a message by DM; when their DMs are closed,
// in their private thread in the registration channel (pinging them), so captain-chat
// isn't filled with it; failing that it's shown the next time they press "My team".
// Requests with buttons (captain transfers) already show under "My team", so they
// aren't stored. Returns "dm", "thread", "notice" or null.
export async function messageCaptain(client, tournament, userId, payload) {
    const message = typeof payload === "string" ? { content: payload } : payload;
    const user = await client.users.fetch(userId).catch(() => null);
    if (await user?.send(message).then(() => true).catch(() => false)) return "dm";

    const t = await getTournament(tournament.id, tournament.guild_id) ?? tournament;
    const guild = client.guilds.cache.get(t.guild_id);
    const member = guild ? await guild.members.fetch(userId).catch(() => null) : null;
    const signup = guild && exists(guild, t.signup_channel_id) ? guild.channels.cache.get(t.signup_channel_id) : null;
    if (signup?.threads?.create && member) {
        try {
            const thread = await dmThread(t, signup, member);
            await thread.send({
                ...message,
                content: `<@${userId}>${message.content ? ` ${message.content}` : ""}`,
                allowedMentions: { users: [userId] },
            });
            return "thread";
        } catch (error) {
            console.error("[tournament] Couldn't post in the private thread:", error.message);
        }
    }
    if (message.components?.length) return null;
    const text = message.content || message.embeds?.map(e => e.data?.description ?? e.description).filter(Boolean).join("\n");
    if (!text) return null;
    await addNotice(t.id, userId, text);
    return "notice";
}

export function describeChannels(result) {
    if (result.problem) return `Couldn't create the Discord channels: ${result.problem}`;
    return result.created ? `Created ${result.created} channel${result.created === 1 ? "" : "s"} in the tournament's category.` : "All the tournament's channels already exist.";
}
