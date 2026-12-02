import {
    ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, FileUploadBuilder, LabelBuilder, MessageFlags, ModalBuilder, TextInputBuilder, TextInputStyle,
} from "discord.js";
import { getTournament } from "../services/tournament/tournaments.js";
import { q, TournamentError } from "../services/tournament/db.js";
import { groupLabel } from "../services/tournament/groupNames.js";
import { captainGroup, createSubmission, MAX_SHOT_BYTES } from "../services/tournament/submissions.js";
import { sendTournamentLog } from "./log.js";

// Captains send in their results from Discord: each group's results channel has a
// "Submit result" message; the button opens a form for the game, placement and kills
// with a screenshot. Staff approve or deny it on the panel (see submissions.js), and the
// captain gets a message either way (tournament/discord.js).
//
// Custom IDs: "tresult:open:<tournamentId>:<groupId>" (button) and
// "tresultm:submit:<tournamentId>:<groupId>" (form).

const PREFIX = "tresult";
const MODAL_PREFIX = "tresultm";
const COLOUR = 0x9D00FF;

export function isResultSubmitInteraction(customId) {
    return customId.startsWith(`${PREFIX}:`) || customId.startsWith(`${MODAL_PREFIX}:`);
}

function promptPayload(t, stage, group) {
    const embed = new EmbedBuilder()
        .setColor(COLOUR)
        .setTitle(`📸 Submit your results · ${groupLabel(stage, group)}`.slice(0, 256))
        .setDescription([
            "Captains: after each game press **Submit result**, enter your **placement** and **kills** and add a **screenshot** of the results screen.",
            "",
            "Staff check it and add it to the standings. You get a message when it's approved (or if something's wrong).",
        ].join("\n"))
        .setFooter({ text: `${t.name} · ${stage.name}` });
    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`${PREFIX}:open:${t.id}:${group.id}`).setLabel("Submit result").setEmoji("📸").setStyle(ButtonStyle.Primary),
    );
    return { embeds: [embed], components: [row] };
}

// Posts the "Submit result" message in each group's results channel that doesn't have it.
export async function ensureSubmitPrompts(client, t, stage) {
    let posted = 0;
    for (const group of stage.groups) {
        if (!group.results_channel_id) continue;
        const channel = await client.channels.fetch(group.results_channel_id).catch(() => null);
        if (!channel?.send) continue;
        if (group.submit_message_id && await channel.messages?.fetch(group.submit_message_id).catch(() => null)) continue;
        const message = await channel.send(promptPayload(t, stage, group)).catch(error => {
            console.error("[tournament] Couldn't post the Submit result message:", error.message);
            return null;
        });
        if (!message) continue;
        await q(null, "UPDATE tournament_groups SET submit_message_id = ? WHERE id = ?", [message.id, group.id]);
        posted++;
    }
    return posted;
}

function field(id, label, { placeholder, value, max = 3 } = {}) {
    const input = new TextInputBuilder().setCustomId(id).setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(max);
    if (placeholder) input.setPlaceholder(placeholder);
    if (value) input.setValue(String(value));
    return new LabelBuilder().setLabel(label).setTextInputComponent(input);
}

// The game after the last one the team has a result (or a submission) for.
async function nextGame(groupId, teamId, games) {
    const [{ last }] = await q(null, `
        SELECT GREATEST(
            COALESCE((SELECT MAX(game_number) FROM tournament_results WHERE group_id = ? AND team_id = ?), 0),
            COALESCE((SELECT MAX(game_number) FROM tournament_result_submissions WHERE group_id = ? AND team_id = ? AND status IN ('pending', 'approved')), 0)
        ) AS last
    `, [groupId, teamId, groupId, teamId]);
    return Math.min(games, Number(last) + 1);
}

function submitModal(t, group, stage, teamCount, game) {
    return new ModalBuilder()
        .setCustomId(`${MODAL_PREFIX}:submit:${t.id}:${group.id}`)
        .setTitle(`Result · ${groupLabel(stage, group)}`.slice(0, 45))
        .addLabelComponents(
            field("game", `Game (1-${stage.games})`, { value: game, max: 2 }),
            field("placement", `Placement (1-${teamCount})`, { placeholder: "e.g. 3", max: 3 }),
            field("kills", "Kills", { placeholder: "e.g. 7", max: 2 }),
            new LabelBuilder()
                .setLabel("Screenshot of the results screen")
                .setDescription("PNG, JPG, WebP or GIF, up to 8 MB.")
                .setFileUploadComponent(new FileUploadBuilder().setCustomId("shot").setRequired(true).setMinValues(1).setMaxValues(1)),
        );
}

const ephemeral = content => ({ content, flags: MessageFlags.Ephemeral });

export async function handleResultSubmitInteraction(interaction) {
    const [prefix, , tournamentId, groupId] = interaction.customId.split(":");
    const t = await getTournament(tournamentId, interaction.guildId);
    if (!t) return interaction.reply(ephemeral("This tournament no longer exists."));
    try {
        if (prefix === PREFIX) {
            const { team, group, stage, teamCount } = await captainGroup(t, interaction.user.id);
            if (group.id !== Number(groupId)) {
                throw new TournamentError(`This button is for another group. Use the one in ${group.results_channel_id ? `<#${group.results_channel_id}>` : "your group's results channel"}.`);
            }
            return await interaction.showModal(submitModal(t, group, stage, teamCount, await nextGame(group.id, team.id, stage.games)));
        }
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const file = interaction.fields.getUploadedFiles("shot")?.first();
        if (!file) throw new TournamentError("Add a screenshot of the results screen.");
        if (file.size > MAX_SHOT_BYTES) throw new TournamentError("The screenshot must be 8 MB or smaller.");
        const response = await fetch(file.url, { signal: AbortSignal.timeout(20000) }).catch(() => null);
        if (!response?.ok) throw new TournamentError("Couldn't download that screenshot from Discord. Try again.");
        const s = await createSubmission(t, {
            userId: interaction.user.id, groupId,
            game: interaction.fields.getTextInputValue("game"),
            placement: interaction.fields.getTextInputValue("placement"),
            kills: interaction.fields.getTextInputValue("kills"),
            image: Buffer.from(await response.arrayBuffer()),
        });
        const panel = process.env.PANEL_URL?.replace(/\/+$/, "");
        const link = panel ? ` Review it on the panel: ${panel}/g/${t.guild_id}/t/${t.id}/groups/${s.group.id}` : " Review it on the group's results page on the panel.";
        await sendTournamentLog(interaction.client, t.guild_id,
            `📥 **${s.team.name}** sent a result for game ${s.game} in **${groupLabel(s.stage, s.group)}** (${t.name}): #${s.placement}, ${s.kills} kill${s.kills === 1 ? "" : "s"}.${s.alreadyEntered ? " A result was already entered for that game." : ""}${link}`);
        return await interaction.editReply(`✅ Sent to staff: **game ${s.game}**, placement **#${s.placement}**, **${s.kills}** kill${s.kills === 1 ? "" : "s"}. You'll get a message when it's checked.`);
    } catch (error) {
        if (!(error instanceof TournamentError)) throw error;
        const text = `⚠️ ${error.message}`;
        return interaction.deferred || interaction.replied ? interaction.editReply(text) : interaction.reply(ephemeral(text));
    }
}
