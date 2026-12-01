import { AttachmentBuilder } from "discord.js";
import { getLogo } from "../services/tournament/logos.js";
import { getTemplate, sheetRows, stageTeams, teamListSlots, templateForStage } from "../services/tournament/sheets.js";
import { groupLabel } from "../services/tournament/groupNames.js";
import { TournamentError } from "../services/tournament/db.js";
import { decodeLogos, renderSheet, renderTeamList } from "./sheetRender.js";
import { sendTournamentLog } from "./log.js";

// Builds results sheet images for a group and posts them to Discord.

const LOGO_FETCH_LIMIT = 2 * 1024 * 1024;

// Logo bytes: our own uploads come straight from the database, old external links are
// fetched (briefly, size-capped).
async function fetchLogoBytes(url) {
    const own = String(url).match(/\/logos\/([0-9a-f]{32})$/);
    if (own) return (await getLogo(own[1]))?.data ?? null;
    if (!/^https?:\/\//.test(url)) return null;
    const response = await fetch(url, { signal: AbortSignal.timeout(5000) }).catch(() => null);
    if (!response?.ok) return null;
    const bytes = Buffer.from(await response.arrayBuffer());
    return bytes.length <= LOGO_FETCH_LIMIT ? bytes : null;
}

// kind: "overall" or "game" (with game). Returns { buffer, filename, label }.
export async function buildSheet(t, groupId, kind, game) {
    const { detail, rows } = await sheetRows(t, groupId, kind, game);
    const template = await templateForStage(t, detail.stage);
    if (!template) throw new TournamentError("Pick a results sheet template for this stage first (stage page, or the tournament's Settings).");
    const logos = await decodeLogos(rows.map(r => r.logoUrl), fetchLogoBytes);
    const group = groupLabel(detail.stage, detail.group);
    const label = kind === "overall" ? `${detail.stage.name} · ${group} · Overall` : `${detail.stage.name} · ${group} · Game ${game}`;
    const buffer = await renderSheet(template, rows.map(r => ({ ...r, logo: logos.get(r.logoUrl) })), {
        showWins: kind === "overall",
        tokens: { stage: detail.stage.name, group: detail.stage.group_count > 1 ? group : detail.stage.name, game: kind === "overall" ? "" : `Game ${game}` },
    });
    const slug = `${detail.stage.name}-${group}-${kind === "overall" ? "overall" : `game-${game}`}`.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    return { buffer, filename: `${slug}.png`, label, detail };
}

// The team list sheet for a stage (e.g. the grand finals line-up). Returns { buffer, filename, stage, teams, slots }.
export async function buildTeamList(t, stageId) {
    const { stage, teams } = await stageTeams(t, stageId);
    if (!teams.length) throw new TournamentError("No teams have been drawn into this stage yet.");
    const template = t.teamlist_template_id ? await getTemplate(t.guild_id, t.teamlist_template_id) : null;
    if (!template || template.kind !== "teamlist") throw new TournamentError("Pick a team list template in the tournament's Settings first.");
    const logos = await decodeLogos(teams.map(team => team.logo_url), fetchLogoBytes);
    const buffer = await renderTeamList(template, teams.map(team => ({ name: team.name, logo: logos.get(team.logo_url) })), { tokens: { stage: stage.name, group: stage.name, game: "" } });
    const slug = `${stage.name}-team-list`.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    return { buffer, filename: `${slug}.png`, stage, teams, slots: teamListSlots(template.layout) };
}

// target: "results" (results channel) or "announce" (the tournament's announcements channel).
export async function postTeamList(client, t, stageId, target, postedBy) {
    const channelId = target === "announce" ? t.announce_channel_id : t.results_channel_id;
    if (!channelId) throw new TournamentError(`Set ${target === "announce" ? "an announcements" : "a results"} channel in the tournament's Settings first.`);
    const channel = await client.channels.fetch(channelId).catch(() => null);
    if (!channel?.isTextBased?.()) throw new TournamentError("Couldn't open that channel.");
    const sheet = await buildTeamList(t, stageId);
    await channel.send({ content: `**${t.name} · ${sheet.stage.name}** team list`, files: [new AttachmentBuilder(sheet.buffer, { name: sheet.filename })] });
    await sendTournamentLog(client, t.guild_id, `🖼️ Team list for **${sheet.stage.name}** (${t.name}) posted in <#${channelId}> by <@${postedBy}>.`);
    return sheet;
}

// which: "overall", "game:<n>" or "all" (every game with results, then overall).
// target: "results" (tournament results channel) or "group" (the group's announcements).
export async function postSheets(client, t, groupId, which, target, postedBy) {
    const first = await sheetRows(t, groupId, "overall");
    const { stage, group } = first.detail;
    const playedGames = [...new Set(first.detail.results.map(r => r.game_number))].sort((a, b) => a - b);
    const jobs = which === "all"
        ? [...playedGames.map(g => ["game", g]), ["overall"]]
        : which === "overall" ? [["overall"]] : [["game", Number(String(which).split(":")[1])]];
    if (!jobs.length) throw new TournamentError("There are no results to put on a sheet yet.");

    const channelId = target === "group" ? (group.results_channel_id || group.announce_channel_id) : t.results_channel_id;
    if (!channelId) {
        throw new TournamentError(target === "group" ? "This group has no announcements channel." : "Set a results channel in the tournament's Settings first.");
    }
    const channel = await client.channels.fetch(channelId).catch(() => null);
    if (!channel?.isTextBased?.()) throw new TournamentError("Couldn't open that channel.");

    const files = [];
    for (const [kind, game] of jobs) {
        const sheet = await buildSheet(t, groupId, kind, game);
        files.push(new AttachmentBuilder(sheet.buffer, { name: sheet.filename }));
    }
    // Discord allows 10 attachments per message.
    for (let i = 0; i < files.length; i += 10) {
        await channel.send({ content: i === 0 ? `**${t.name} · ${stage.name} · ${groupLabel(stage, group)}** results` : undefined, files: files.slice(i, i + 10) });
    }
    await sendTournamentLog(client, t.guild_id, `🖼️ ${files.length} results sheet${files.length === 1 ? "" : "s"} for **${groupLabel(stage, group)}** (${t.name}) posted in <#${channelId}> by <@${postedBy}>.`);
    return files.length;
}
