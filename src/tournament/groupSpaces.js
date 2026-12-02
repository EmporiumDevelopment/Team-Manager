import { ChannelType, EmbedBuilder, PermissionFlagsBits as P } from "discord.js";
import { getTournament } from "../services/tournament/tournaments.js";
import { listTeams } from "../services/tournament/teams.js";
import { getStructure, groupChannelIds, setGroupSpace, setStageCategory } from "../services/tournament/draw.js";
import { getManagerRoleId } from "../services/botManager.js";
import { groupColour, groupLabel, groupShortName, groupSlug } from "../services/tournament/groupNames.js";
import { sendTournamentLog } from "./log.js";
import { ensureSubmitPrompts } from "./resultSubmit.js";

// Each group of a running stage gets its own Discord space, created by the bot:
//   a role "Red · <tournament>" given to the captains in that group, and channels
//   📢│red-announcements, 📊│red-results, 🔒│red-room-id (captains read only) and
//   💬│red-chat, with "-----" divider channels between groups (staff only),
// under a category per stage. Only the group's role, the bot manager role and the
// bot can see them. They're removed when the stage finishes, on a redraw, and when
// the tournament completes or is cancelled. Admins can rebuild / delete / re-sync
// from the panel.

const SINGLE_GROUP_COLOUR = 0xB98AFF;
const DIVIDER = "-----------------";
const CHANNELS = {
    announce: { emoji: "📢", suffix: "announcements", readOnly: true, topic: "game times and check-in." },
    results: { emoji: "📊", suffix: "results", readOnly: true, topic: "results sheets." },
    room: { emoji: "🔒", suffix: "room-id", readOnly: true, topic: "room ID and password for each game." },
    chat: { emoji: "💬", suffix: "chat", readOnly: false, topic: "chat between the captains in this group." },
};

export function spaceProblem(guild) {
    const me = guild?.members.me;
    if (!me) return "The bot isn't in this server.";
    if (!me.permissions.has(P.ManageChannels)) return "The bot needs the Manage Channels permission.";
    if (!me.permissions.has(P.ManageRoles)) return "The bot needs the Manage Roles permission.";
    return null;
}

// Test mode: the testers picked under Visibility (a role and/or members) watch every
// group's channels read-only once the tournament is "public for testers", whether or
// not their own team is still in.
function testViewers(t) {
    if (!Number(t?.test_mode) || !Number(t?.channels_public)) return [];
    return [t.test_viewer_role_id, ...String(t.test_viewer_ids ?? "").split(",")].filter(Boolean);
}

function overwrites(guild, roleId, managerRoleId, { readOnly, viewers = [] }) {
    const list = [
        { id: guild.id, deny: [P.ViewChannel] },
        { id: guild.members.me.id, allow: [P.ViewChannel, P.SendMessages, P.EmbedLinks, P.ReadMessageHistory, P.ManageMessages, P.MentionEveryone] },
    ];
    if (roleId) {
        list.push(readOnly
            ? { id: roleId, allow: [P.ViewChannel, P.ReadMessageHistory], deny: [P.SendMessages, P.CreatePublicThreads, P.CreatePrivateThreads] }
            : { id: roleId, allow: [P.ViewChannel, P.ReadMessageHistory, P.SendMessages, P.AttachFiles, P.EmbedLinks] });
    }
    if (managerRoleId && guild.roles.cache.has(managerRoleId)) {
        list.push({ id: managerRoleId, allow: [P.ViewChannel, P.ReadMessageHistory, P.SendMessages] });
    }
    for (const id of viewers) {
        if (id === roleId || id === managerRoleId) continue;
        list.push({ id, type: guild.roles.cache.has(id) ? 0 : 1, allow: [P.ViewChannel, P.ReadMessageHistory], deny: [P.SendMessages, P.CreatePublicThreads, P.CreatePrivateThreads] });
    }
    return list;
}

async function context(client, tournamentId, guildId) {
    const t = await getTournament(tournamentId, guildId);
    const guild = t ? client.guilds.cache.get(t.guild_id) : null;
    return { t, guild };
}

// Creates whatever is missing for a stage's groups, then gives captains their roles.
// Returns a short summary for the panel.
export async function buildStageSpaces(client, tournamentId, guildId, stageId) {
    const { t, guild } = await context(client, tournamentId, guildId);
    if (!t) return "Tournament not found.";
    const problem = spaceProblem(guild);
    if (problem) {
        await sendTournamentLog(client, t.guild_id, `⚠️ Couldn't create group channels for **${t.name}**: ${problem}`);
        return problem;
    }
    const stage = (await getStructure(t.id)).find(s => s.id === Number(stageId));
    if (!stage || !stage.groups.length) return "That stage has no groups yet.";
    const managerRoleId = await getManagerRoleId(t.guild_id);
    const viewers = testViewers(t);
    const reason = `Tournament "${t.name}" · ${stage.name}`;
    let created = 0;

    let category = stage.category_id ? guild.channels.cache.get(stage.category_id) : null;
    if (!category) {
        category = await guild.channels.create({
            name: `${t.name} · ${stage.name}`.slice(0, 100),
            type: ChannelType.GuildCategory,
            permissionOverwrites: overwrites(guild, null, managerRoleId, { readOnly: true, viewers }),
            reason,
        });
        await setStageCategory(stage.id, category.id);
        created++;
    }

    const ordered = [];
    const existing = id => (id ? guild.channels.cache.get(id) : null);
    const divider = async id => existing(id) ?? (created++, await guild.channels.create({
        name: DIVIDER, type: ChannelType.GuildText, parent: category.id,
        permissionOverwrites: overwrites(guild, null, managerRoleId, { readOnly: true, viewers }), reason,
    }));
    for (const group of stage.groups) {
        let role = group.role_id ? guild.roles.cache.get(group.role_id) : null;
        if (!role) {
            role = await guild.roles.create({
                name: `${groupShortName(stage, group)} · ${t.name}`.slice(0, 100),
                colors: { primaryColor: stage.group_count > 1 ? groupColour(group.group_number).hex : SINGLE_GROUP_COLOUR },
                mentionable: true,
                reason,
            });
            created++;
        }
        const slug = groupSlug(stage, group);
        const channel = async (id, kind) => {
            const found = existing(id);
            if (found) return found;
            created++;
            const spec = CHANNELS[kind];
            return guild.channels.create({
                name: `${spec.emoji}│${slug}-${spec.suffix}`, type: ChannelType.GuildText, parent: category.id,
                topic: `${groupLabel(stage, group)} · ${t.name}: ${spec.topic}`,
                permissionOverwrites: overwrites(guild, role.id, managerRoleId, { readOnly: spec.readOnly, viewers }),
                reason,
            });
        };
        const dividerChannel = await divider(group.divider_channel_id);
        const announce = await channel(group.announce_channel_id, "announce");
        const results = await channel(group.results_channel_id, "results");
        const room = await channel(group.room_channel_id, "room");
        const chat = await channel(group.chat_channel_id, "chat");
        ordered.push(dividerChannel, announce, results, room, chat);
        await setGroupSpace(group.id, {
            roleId: role.id, announceChannelId: announce.id, resultsChannelId: results.id, roomChannelId: room.id, chatChannelId: chat.id, dividerChannelId: dividerChannel.id,
        });
    }
    const endDivider = await divider(stage.end_divider_id);
    ordered.push(endDivider);
    await setStageCategory(stage.id, category.id, endDivider.id);
    // Keep the layout in order (also puts back anything moved by hand).
    try {
        await guild.channels.setPositions(ordered.map((c, i) => ({ channel: c.id, position: i, parent: category.id })));
    } catch (error) {
        console.error("[tournament] Couldn't order group channels:", error.message); // order is cosmetic: carry on
    }

    const synced = await syncStageRoles(client, t.id, t.guild_id, stage.id);
    // Captains send their results with the button in their group's results channel.
    const withChannels = (await getStructure(t.id)).find(s => s.id === stage.id);
    if (withChannels) await ensureSubmitPrompts(client, t, withChannels);
    if (created) {
        await sendTournamentLog(client, t.guild_id, `🗂️ Created ${stage.group_count} group space${stage.group_count === 1 ? "" : "s"} for **${t.name}** · ${stage.name} (roles and channels under <#${category.id}>).`);
    }
    return `${created ? `Created ${created} role${created === 1 ? "" : "s"}/channels` : "Everything already existed"}; ${synced}`;
}

// The testers changed (or the tournament went public / private): update who can watch
// the running stage's group channels. Returns how many channels were updated.
export async function syncSpaceViewers(client, tournamentId, guildId) {
    const { t, guild } = await context(client, tournamentId, guildId);
    if (!t || !guild || !Number(t.test_mode) || spaceProblem(guild)) return 0;
    const managerRoleId = await getManagerRoleId(t.guild_id);
    const viewers = testViewers(t);
    const reason = `Tournament "${t.name}" testers changed`;
    let updated = 0;
    const apply = async (id, roleId, readOnly) => {
        const channel = id ? guild.channels.cache.get(id) : null;
        if (!channel?.permissionOverwrites) return;
        await channel.permissionOverwrites.set(overwrites(guild, roleId, managerRoleId, { readOnly, viewers }), reason);
        updated++;
    };
    for (const stage of (await getStructure(t.id)).filter(s => s.status === "active")) {
        await apply(stage.category_id, null, true);
        await apply(stage.end_divider_id, null, true);
        for (const group of stage.groups) {
            await apply(group.divider_channel_id, null, true);
            await apply(group.announce_channel_id, group.role_id, CHANNELS.announce.readOnly);
            await apply(group.results_channel_id, group.role_id, CHANNELS.results.readOnly);
            await apply(group.room_channel_id, group.role_id, CHANNELS.room.readOnly);
            await apply(group.chat_channel_id, group.role_id, CHANNELS.chat.readOnly);
        }
    }
    return updated;
}

// Gives each group's role to the captains of the accepted teams in that group and
// takes it from anyone else (the roles are the bot's own, used only for this).
export async function syncStageRoles(client, tournamentId, guildId, stageId) {
    const { t, guild } = await context(client, tournamentId, guildId);
    if (!t || !guild) return "nothing to sync";
    const stage = (await getStructure(t.id)).find(s => s.id === Number(stageId));
    if (!stage) return "nothing to sync";
    const teams = new Map((await listTeams(t.id)).map(team => [team.id, team]));
    await guild.members.fetch().catch(() => null); // so role.members is complete
    let added = 0, removed = 0;
    const problems = [];

    for (const group of stage.groups) {
        const role = group.role_id ? guild.roles.cache.get(group.role_id) : null;
        if (!role) continue;
        const wanted = new Set(group.teamIds
            .map(id => teams.get(id))
            .filter(team => team?.status === "accepted" && !team.is_bot)
            .map(team => team.captain_discord_id));
        for (const member of role.members.values()) {
            if (wanted.has(member.id)) continue;
            await member.roles.remove(role, "No longer a captain in this group").then(() => removed++).catch(e => problems.push(e.message));
        }
        for (const userId of wanted) {
            if (role.members.has(userId)) continue;
            const member = await guild.members.fetch(userId).catch(() => null);
            if (!member) { problems.push(`<@${userId}> isn't in the server`); continue; }
            await member.roles.add(role, `Captain in ${groupLabel(stage, group)}`).then(() => added++).catch(e => problems.push(e.message));
        }
    }
    if (problems.length) {
        await sendTournamentLog(client, t.guild_id, `⚠️ Group roles for **${t.name}**: ${[...new Set(problems)].slice(0, 5).join("; ")}`);
    }
    return `${added} captain role${added === 1 ? "" : "s"} given, ${removed} removed`;
}

// After a draw: tells the captains in the tournament's announcements channel (pinging the
// captain role) that the groups are out, where their group's channels are, and to
// watch them for check-in and game updates.
export async function announceGroups(client, tournamentId, guildId, stageId) {
    const { t, guild } = await context(client, tournamentId, guildId);
    if (!t?.announce_channel_id || !guild) return false;
    const channel = await client.channels.fetch(t.announce_channel_id).catch(() => null);
    const stage = (await getStructure(t.id)).find(s => s.id === Number(stageId));
    if (!channel?.send || !stage?.groups.length) return false;
    const teams = new Map((await listTeams(t.id)).map(team => [team.id, team]));
    const lines = stage.groups.map(group => {
        const names = group.teamIds.map(id => teams.get(id)?.name).filter(Boolean);
        return `**${groupLabel(stage, group)}**${group.announce_channel_id ? ` · <#${group.announce_channel_id}>` : ""}
${names.join(", ") || "*no teams*"}`;
    });
    const embed = new EmbedBuilder()
        .setColor(0x9D00FF)
        .setTitle(`🎲 ${stage.name}: the groups are out · ${t.name}`.slice(0, 256))
        .setDescription([
            `Captains, your group has its own channels${stage.category_id ? ` under <#${stage.category_id}>` : ""}: announcements, results, room ID and chat. Only your group can see them.`,
            "",
            "👀 **Keep an eye on your group's announcements channel.** Check-in is posted there before your games (teams that don't check in lose their spot), along with game times and any updates.",
            "",
            ...lines,
        ].join("\n").slice(0, 4096))
        .setTimestamp();
    const role = t.captain_role_id && guild.roles.cache.has(t.captain_role_id) ? t.captain_role_id : null;
    await channel.send({ content: role ? `<@&${role}>` : undefined, allowedMentions: { roles: role ? [role] : [] }, embeds: [embed] });
    return true;
}

// Deletes the given channels, then categories, then roles (missing ones are skipped).
export async function deleteSpaces(client, guildId, { roleIds = [], channelIds = [], categoryIds = [] }) {
    const guild = client.guilds.cache.get(guildId);
    if (!guild) return 0;
    let deleted = 0;
    for (const id of [...channelIds, ...categoryIds]) {
        const channel = guild.channels.cache.get(id) ?? await guild.channels.fetch(id).catch(() => null);
        if (channel) await channel.delete("Tournament group space no longer needed").then(() => deleted++).catch(() => {});
    }
    for (const id of roleIds) {
        const role = guild.roles.cache.get(id);
        if (role) await role.delete("Tournament group space no longer needed").then(() => deleted++).catch(() => {});
    }
    return deleted;
}

export async function deleteStageSpaces(client, tournamentId, guildId, stageId) {
    const { t } = await context(client, tournamentId, guildId);
    if (!t) return "Tournament not found.";
    const stage = (await getStructure(t.id)).find(s => s.id === Number(stageId));
    if (!stage) return "Stage not found.";
    const spaces = {
        roleIds: stage.groups.map(g => g.role_id).filter(Boolean),
        channelIds: [...stage.groups.flatMap(groupChannelIds), stage.end_divider_id].filter(Boolean),
        categoryIds: [stage.category_id].filter(Boolean),
    };
    const deleted = await deleteSpaces(client, t.guild_id, spaces);
    for (const group of stage.groups) await setGroupSpace(group.id, {});
    await setStageCategory(stage.id, null);
    if (deleted) await sendTournamentLog(client, t.guild_id, `🗂️ Removed the group roles and channels for **${t.name}** · ${stage.name}.`);
    return `Removed ${deleted} role${deleted === 1 ? "" : "s"}/channels`;
}

export async function deleteAllSpaces(client, tournamentId, guildId) {
    const { t } = await context(client, tournamentId, guildId);
    if (!t) return;
    for (const stage of await getStructure(t.id)) {
        if (stage.category_id || stage.groups.some(g => g.role_id || groupChannelIds(g).length)) {
            await deleteStageSpaces(client, t.id, t.guild_id, stage.id);
        }
    }
}

// Re-syncs roles for whichever stage is running (after a captain change or a team swap).
export async function syncActiveStageRoles(client, tournamentId, guildId) {
    const t = await getTournament(tournamentId, guildId);
    if (!t || t.status !== "in_progress") return;
    const active = (await getStructure(t.id)).find(s => s.status === "active");
    if (active) await syncStageRoles(client, t.id, t.guild_id, active.id);
}
