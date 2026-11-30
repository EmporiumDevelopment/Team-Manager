import express from "express";
import { ChannelType } from "discord.js";
import * as views from "./views.js";
import { TournamentError } from "../services/tournament/db.js";
import {
    createTournament, getTournamentLogChannel, listTournaments, requireTournament, setCaptainRole, setChannels, setStatus,
    setTournamentLogChannel, teamCounts, updateSettings,
} from "../services/tournament/tournaments.js";
import { roleProblem } from "../tournament/captainRoles.js";
import {
    acceptTeam, deleteTeam, fillSlots, listRosterRequests, listTeams, removeTeam, requireTeam, reviewRosterRequest, setChecks, setVip,
} from "../services/tournament/teams.js";
import { advanceStage, drawGroups, getStructure, previewDraw } from "../services/tournament/draw.js";
import { getGroupDetail, getStageStandings, saveGroupResults, setVisibility, VISIBILITY_LABELS } from "../services/tournament/results.js";
import {
    addBan, blockApplicant, listApplicationBlocks, listBans, removeBan, unblockApplicant,
} from "../services/tournament/bans.js";
import { PostError, postSignupMessage, refreshSignupMessage, republishAll } from "../tournament/discord.js";
import { sendTournamentLog } from "../tournament/log.js";

// Panel routes under /g/:guildId. Every route below requireLogin has req.user and
// req.guilds (servers where the user holds the bot manager role); guild routes refuse
// any server not in that list, and tournament routes only load the server's own rows.

const flash = req => ({ ok: String(req.query.ok ?? "").slice(0, 300), err: String(req.query.err ?? "").slice(0, 500) });
const withMessage = (url, key, text) => `${url}${url.includes("?") ? "&" : "?"}${key}=${encodeURIComponent(text)}`;

// Wraps a POST handler: it returns { ok, redirect } and user mistakes come back as ?err=.
function action(handler) {
    return async (req, res, next) => {
        const back = req.baseUrl + (req.backPath ?? "");
        try {
            const result = await handler(req, res);
            if (res.headersSent) return;
            res.redirect(withMessage(result?.redirect ?? back, "ok", result?.ok ?? "Saved."));
        } catch (error) {
            if (error instanceof TournamentError || error instanceof PostError) return res.redirect(withMessage(back, "err", error.message));
            next(error);
        }
    };
}

// Display names for Discord IDs (members not in the server fall back to the ID).
async function memberNames(guild, ids) {
    const unique = [...new Set(ids.filter(Boolean))];
    const names = new Map();
    for (let i = 0; i < unique.length; i += 100) {
        const batch = unique.slice(i, i + 100);
        const members = await guild.members.fetch({ user: batch }).catch(() => null);
        members?.forEach(m => names.set(m.id, `@${m.displayName}`));
    }
    return names;
}

// Roles an admin could pick as the captain role, highest first, flagged when the bot
// can't hand them out.
function assignableRoles(guild) {
    return [...guild.roles.cache.values()]
        .filter(r => r.id !== guild.id && !r.managed)
        .sort((a, b) => b.position - a.position)
        .map(r => ({ id: r.id, name: r.name, problem: roleProblem(guild, r) }));
}

function textChannels(guild) {
    return [...guild.channels.cache.values()]
        .filter(c => c.type === ChannelType.GuildText || c.type === ChannelType.GuildAnnouncement)
        .sort((a, b) => a.rawPosition - b.rawPosition)
        .map(c => ({ id: c.id, name: c.name }));
}

export function guildRouter(client) {
    const router = express.Router({ mergeParams: true });
    const log = (req, text) => sendTournamentLog(client, req.guild.id, `🖥️ ${text} (<@${req.user.id}> on the panel)`);

    router.use((req, res, next) => {
        const allowed = req.guilds.some(g => g.id === req.params.guildId);
        req.guild = allowed ? client.guilds.cache.get(req.params.guildId) : null;
        if (!req.guild) return res.status(403).send(views.messagePage("No access", "You don't have the bot manager role in that server.", { user: req.user }));
        req.ctx = { user: req.user, guild: req.guild, flash: flash(req) };
        next();
    });

    // ---------- server home & bans ----------

    router.get("/", async (req, res) => {
        const [tournaments, logChannelId] = await Promise.all([listTournaments(req.guild.id), getTournamentLogChannel(req.guild.id)]);
        res.send(views.guildHomePage({ ...req.ctx, tournaments, logChannelId, channels: textChannels(req.guild) }));
    });

    router.post("/settings/logs", action(async req => {
        const channelId = String(req.body.channel_id ?? "");
        if (channelId && !textChannels(req.guild).some(c => c.id === channelId)) throw new TournamentError("Pick a text channel in this server.");
        if (channelId) {
            const perms = req.guild.channels.cache.get(channelId)?.permissionsFor(req.guild.members.me);
            if (!perms?.has(["ViewChannel", "SendMessages", "EmbedLinks"])) throw new TournamentError("The bot can't post there (needs View Channel, Send Messages, Embed Links).");
        }
        await setTournamentLogChannel(req.guild.id, channelId || null);
        if (channelId) log(req, "📋 Tournament logs will be posted here");
        return { ok: channelId ? "Tournament logs channel saved." : "Tournament logs now go to the general bot logs." };
    }));

    router.post("/tournaments", action(async req => {
        const t = await createTournament(req.guild.id, req.body, req.user.id);
        log(req, `🏆 Tournament **${t.name}** created`);
        return { redirect: `${req.baseUrl}/t/${t.id}`, ok: "Tournament created. Post the sign-up message, then open registration." };
    }));

    router.get("/bans", async (req, res) => {
        const [bans, blocks] = await Promise.all([listBans(req.guild.id), listApplicationBlocks(req.guild.id)]);
        const names = await memberNames(req.guild, [...bans, ...blocks].flatMap(b => [b.discord_id, b.created_by]));
        res.send(views.bansPage({ ...req.ctx, bans, blocks, names }));
    });

    router.post("/blocks", (req, res, next) => { req.backPath = "/bans"; next(); }, action(async req => {
        await blockApplicant(req.guild.id, req.body.discord_id, req.body.reason, req.user.id);
        log(req, `🚫 <@${String(req.body.discord_id).trim()}> blocked from sending tournament applications`);
        return { ok: "User blocked from applying." };
    }));

    router.post("/blocks/:discordId/delete", (req, res, next) => { req.backPath = "/bans"; next(); }, action(async req => {
        await unblockApplicant(req.guild.id, req.params.discordId);
        log(req, `✅ <@${req.params.discordId}> can send tournament applications again`);
        return { ok: "User unblocked." };
    }));

    router.post("/bans", (req, res, next) => { req.backPath = "/bans"; next(); }, action(async req => {
        await addBan(req.guild.id, { gameId: req.body.game_id, discordId: req.body.discord_id, reason: req.body.reason }, req.user.id);
        log(req, `🚫 Tournament ban added: ${[req.body.game_id && `player ID ${req.body.game_id}`, req.body.discord_id && `<@${req.body.discord_id}>`].filter(Boolean).join(" / ")}`);
        return { ok: "Ban added." };
    }));

    router.post("/bans/:banId/delete", (req, res, next) => { req.backPath = "/bans"; next(); }, action(async req => {
        await removeBan(req.guild.id, req.params.banId);
        log(req, "🚫 A tournament ban was lifted");
        return { ok: "Ban lifted." };
    }));

    // ---------- tournament ----------

    const tournament = express.Router({ mergeParams: true });
    router.use("/t/:tournamentId", async (req, res, next) => {
        try {
            req.t = await requireTournament(req.params.tournamentId, req.guild.id);
            next();
        } catch (error) {
            if (error instanceof TournamentError) return res.status(404).send(views.messagePage("Not found", error.message, { user: req.user }));
            next(error);
        }
    }, tournament);

    tournament.get("/", async (req, res) => {
        const [counts, teams, requests, blocks] = await Promise.all([
            teamCounts(req.t.id), listTeams(req.t.id), listRosterRequests(req.t.id), listApplicationBlocks(req.guild.id),
        ]);
        const blocked = new Set(blocks.map(b => b.discord_id));
        const ids = [
            ...teams.flatMap(team => [team.captain_discord_id, team.registered_by, ...team.players.map(p => p.discord_id)]),
            ...requests.flatMap(r => [r.requested_by, r.roster.captainId, ...r.roster.players.map(p => p.discordId)]),
        ];
        const names = await memberNames(req.guild, ids);
        res.send(views.tournamentPage({
            ...req.ctx, t: req.t, counts, teams, requests, channels: textChannels(req.guild), roles: assignableRoles(req.guild), names, blocked,
        }));
    });

    tournament.post("/captain-role", action(async req => {
        const roleId = String(req.body.role_id ?? "");
        if (roleId) {
            const problem = roleProblem(req.guild, req.guild.roles.cache.get(roleId));
            if (problem) throw new TournamentError(problem);
        }
        await setCaptainRole(req.t, roleId || null);
        log(req, roleId ? `🎖️ Captain role for **${req.t.name}** set to <@&${roleId}>` : `🎖️ Captain role for **${req.t.name}** turned off`);
        return { ok: roleId ? "Captain role saved. Accepted captains are getting it now." : "Captain role turned off and removed from captains." };
    }));

    tournament.post("/teams/:teamId/block", action(async req => {
        const team = await requireTeam(req.t.id, req.params.teamId);
        await blockApplicant(req.guild.id, team.registered_by, req.body.reason, req.user.id);
        log(req, `🚫 <@${team.registered_by}> (applicant for **${team.name}**) blocked from sending tournament applications${req.body.reason ? `: ${req.body.reason}` : ""}`);
        return { ok: "Applicant blocked. They can't send applications or roster edits until unblocked." };
    }));

    tournament.post("/teams/:teamId/unblock", action(async req => {
        const team = await requireTeam(req.t.id, req.params.teamId);
        await unblockApplicant(req.guild.id, team.registered_by);
        log(req, `✅ <@${team.registered_by}> can send tournament applications again`);
        return { ok: "Applicant unblocked." };
    }));

    tournament.post("/teams/:teamId/delete", action(async req => {
        const team = await deleteTeam(req.t, req.params.teamId);
        log(req, `🗑️ Application from **${team.name}** deleted from **${req.t.name}**`);
        return { ok: `Application from ${team.name} deleted.` };
    }));

    tournament.post("/status", action(async req => {
        const updated = await setStatus(req.t, req.body.action);
        await refreshSignupMessage(client, req.t.id, req.guild.id).catch(() => {});
        log(req, `🏆 **${req.t.name}** is now ${updated.status.replace("_", " ")}`);
        return { ok: `Tournament is now: ${updated.status.replace("_", " ")}.` };
    }));

    tournament.post("/settings", action(async req => {
        const updated = await updateSettings(req.t, req.body);
        // More slots may let waitlisted teams in.
        if (updated.max_teams > req.t.max_teams) await fillSlots(updated);
        await refreshSignupMessage(client, req.t.id, req.guild.id).catch(() => {});
        return { ok: "Settings saved." };
    }));

    tournament.post("/signup", action(async req => {
        await postSignupMessage(client, req.t, String(req.body.channel_id ?? ""));
        log(req, `🏆 Sign-up message for **${req.t.name}** posted in <#${req.body.channel_id}>`);
        return { ok: "Sign-up message posted." };
    }));

    tournament.post("/results-channel", action(async req => {
        const channelId = String(req.body.channel_id ?? "");
        if (!textChannels(req.guild).some(c => c.id === channelId)) throw new TournamentError("Pick a text channel in this server.");
        await setChannels(req.t.id, { results_channel_id: channelId });
        await republishAll(client, { ...req.t, results_channel_id: channelId }, req.t.results_channel_id);
        return { ok: "Results channel saved." };
    }));

    tournament.post("/teams/:teamId/review", action(async req => {
        const team = await requireTeam(req.t.id, req.params.teamId);
        const choice = req.body.action;
        if (choice === "save" || choice === "accept") {
            await setChecks(req.t, team.id, { level: req.body.level, emulator: req.body.emulator, ingameBan: req.body.ingame_ban });
        }
        if (choice === "save") return { ok: `Checks saved for ${team.name}.` };
        if (choice === "accept") {
            const updated = await acceptTeam(req.t, team.id, req.user.id);
            log(req, `✅ **${team.name}** ${updated.status === "accepted" ? "accepted into" : "waitlisted for"} **${req.t.name}**`);
            return { ok: `${team.name} ${updated.status === "accepted" ? "accepted" : "verified and put on the waitlist (tournament is full)"}.` };
        }
        if (choice === "deny") {
            await removeTeam(req.t, team.id, { status: "denied", reason: req.body.reason, actorId: req.user.id });
            log(req, `❌ **${team.name}** denied/removed from **${req.t.name}**${req.body.reason ? `: ${req.body.reason}` : ""}`);
            return { ok: `${team.name} denied.` };
        }
        throw new TournamentError("Unknown action.");
    }));

    tournament.post("/teams/:teamId/vip", action(async req => {
        const team = await requireTeam(req.t.id, req.params.teamId);
        const vip = req.body.vip === "1";
        await setVip(req.t, team.id, vip);
        log(req, `⭐ VIP ticket ${vip ? "given to" : "removed from"} **${team.name}** in **${req.t.name}**`);
        return { ok: vip ? `${team.name} has a VIP ticket.` : `VIP ticket removed from ${team.name}.` };
    }));

    tournament.post("/requests/:requestId", action(async req => {
        const approve = req.body.action === "approve";
        const team = await reviewRosterRequest(req.t, req.params.requestId, approve, req.user.id);
        log(req, `✏️ Roster change for **${team.name}** ${approve ? "approved" : "denied"}`);
        return { ok: `Roster change ${approve ? "approved" : "denied"}.` };
    }));

    // ---------- draw, stages, results ----------

    tournament.get("/draw", async (req, res) => {
        const [preview, stages, teams] = await Promise.all([previewDraw(req.t), getStructure(req.t.id), listTeams(req.t.id)]);
        const teamNames = new Map(teams.map(team => [team.id, `${team.name} [${team.tag}]`]));
        res.send(views.drawPage({ ...req.ctx, t: req.t, preview, stages, teamNames }));
    });

    tournament.post("/draw", (req, res, next) => { req.backPath = "/draw"; next(); }, action(async req => {
        const redraw = req.t.status === "in_progress";
        await drawGroups(req.t);
        log(req, `🎲 Groups ${redraw ? "redrawn" : "drawn"} for **${req.t.name}**`);
        return { ok: redraw ? "Groups redrawn." : "Groups drawn. The tournament has started." };
    }));

    tournament.get("/stages/:stageId", async (req, res, next) => {
        try {
            res.send(views.stagePage({ ...req.ctx, t: req.t, stage: await getStageStandings(req.t, req.params.stageId) }));
        } catch (error) {
            if (error instanceof TournamentError) return res.status(404).send(views.messagePage("Not found", error.message, { user: req.user }));
            next(error);
        }
    });

    const stageBack = (req, res, next) => { req.backPath = `/stages/${Number(req.params.stageId) || 0}`; next(); };

    tournament.post("/stages/:stageId/visibility", stageBack, action(async req => {
        await setVisibility(req.t, req.params.stageId, req.body.visibility);
        log(req, `📊 Results visibility for **${req.t.name}** set to ${VISIBILITY_LABELS[req.body.visibility]}`);
        return { ok: `Visibility set to ${VISIBILITY_LABELS[req.body.visibility]}.` };
    }));

    tournament.post("/stages/:stageId/advance", stageBack, action(async req => {
        const next = await advanceStage(req.t, req.params.stageId);
        log(req, next ? `➡️ **${req.t.name}** advanced to ${next.name}` : `🏁 **${req.t.name}** completed`);
        return next
            ? { redirect: `${req.baseUrl}/stages/${next.id}`, ok: `${next.name} drawn.` }
            : { redirect: `${req.baseUrl}/draw`, ok: "Tournament completed." };
    }));

    tournament.get("/groups/:groupId", async (req, res, next) => {
        try {
            res.send(views.groupPage({ ...req.ctx, t: req.t, detail: await getGroupDetail(req.t, req.params.groupId) }));
        } catch (error) {
            if (error instanceof TournamentError) return res.status(404).send(views.messagePage("Not found", error.message, { user: req.user }));
            next(error);
        }
    });

    tournament.post("/groups/:groupId/results", (req, res, next) => { req.backPath = `/groups/${Number(req.params.groupId) || 0}`; next(); }, action(async req => {
        const cells = [];
        for (const [key, value] of Object.entries(req.body)) {
            const match = key.match(/^p_(\d+)_(\d+)$/);
            if (match) cells.push({ teamId: match[1], game: match[2], placement: value, kills: req.body[`k_${match[1]}_${match[2]}`] });
        }
        await saveGroupResults(req.t, req.params.groupId, cells);
        return { ok: "Results saved." };
    }));

    return router;
}
