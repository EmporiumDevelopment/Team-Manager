import { EmbedBuilder } from "discord.js";
import { getStructure } from "../services/tournament/draw.js";
import { groupLabel } from "../services/tournament/groupNames.js";
import { TournamentError } from "../services/tournament/db.js";
import { sendTournamentLog } from "./log.js";
import { MAPS, mapForGame } from "../services/tournament/matchday.js";

// Room details for a group's game, posted by the room host from the panel into the
// group's announcements channel with a ping for the group's captains.
//
// roomInfoEmbed() is the template: replace it with the club's own design.

export { MAPS };
const COLOUR = 0x9D00FF;

export function roomInfoEmbed({ t, stage, group, game, roomId, password, map, startsAt, note }) {
    const embed = new EmbedBuilder()
        .setColor(COLOUR)
        .setTitle(`Room details · Game ${game} · ${groupLabel(stage, group)}`.slice(0, 256))
        .addFields(
            { name: "Room ID", value: `\`\`\`${roomId}\`\`\``, inline: true },
            { name: "Password", value: password ? `\`\`\`${password}\`\`\`` : "*none*", inline: true },
        )
        .setFooter({ text: `${t.name} · ${stage.name}` })
        .setTimestamp();
    if (map || startsAt) {
        embed.addFields(
            { name: "Map", value: map || "—", inline: true },
            { name: "Starts", value: startsAt ? `<t:${Math.floor(startsAt / 1000)}:t> (<t:${Math.floor(startsAt / 1000)}:R>)` : "—", inline: true },
        );
    }
    if (note) embed.setDescription(note);
    return embed;
}

// data: { groupId, game, roomId, password, map, startsAt, note }. Returns the group label.
export async function postRoomInfo(client, t, stageId, data, postedBy) {
    const stage = (await getStructure(t.id)).find(s => s.id === Number(stageId));
    if (!stage) throw new TournamentError("Stage not found.");
    const group = stage.groups.find(g => g.id === Number(data.groupId));
    if (!group) throw new TournamentError("Pick a group.");
    const game = Number(data.game);
    if (!Number.isInteger(game) || game < 1 || game > 20) throw new TournamentError("Game must be 1-20.");
    const roomId = String(data.roomId ?? "").trim();
    const password = String(data.password ?? "").trim();
    const note = String(data.note ?? "").trim();
    if (!roomId || roomId.length > 30) throw new TournamentError("Enter the room ID (up to 30 characters).");
    if (password.length > 30) throw new TournamentError("The password can be at most 30 characters.");
    if (note.length > 1000) throw new TournamentError("The note can be at most 1000 characters.");
    // An empty map means "the rotation's map for this game" (Settings → Match day).
    const map = MAPS.includes(data.map) ? data.map : (data.map === "none" ? null : mapForGame(t, game));

    const channelId = group.room_channel_id || group.announce_channel_id;
    const channel = channelId ? await client.channels.fetch(channelId).catch(() => null) : null;
    if (!channel) throw new TournamentError(`${groupLabel(stage, group)} has no announcements channel. Use Create / repair on the stage page first.`);
    await channel.send({
        content: group.role_id ? `<@&${group.role_id}>` : undefined,
        allowedMentions: { roles: group.role_id ? [group.role_id] : [] },
        embeds: [roomInfoEmbed({ t, stage, group, game, roomId, password, map, startsAt: data.startsAt, note })],
    });
    await sendTournamentLog(client, t.guild_id, `🎮 Room details for game ${game} sent to **${groupLabel(stage, group)}** (${t.name}) by <@${postedBy}>.`);
    return groupLabel(stage, group);
}
