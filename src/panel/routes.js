import express from "express";
import { ChannelType } from "discord.js";
import * as views from "./views.js";
import { TournamentError } from "../services/tournament/db.js";
import {
    createTournament, deleteTournament, getTournamentLogChannel, listTournaments, requireTournament, setCaptainRole, setChannels, setMessageText,
    setRegistrationSchedule, setStatus, setTournamentLogChannel, teamCounts, updateSettings, setChannelVisibility,
} from "../services/tournament/tournaments.js";
import { emit } from "../services/tournament/events.js";
import { fromInput } from "./time.js";
import { MESSAGE_KINDS } from "../services/tournament/presets.js";
import { roleProblem } from "../tournament/captainRoles.js";
import {
    acceptTeam, adminRegisterTeam, deleteTeam, fillSlots, getTeam, listRosterRequests, listTeams, removeTeam, requireTeam, reviewRosterRequest, rosterFlags,
    setChecks, setVip, verificationQueue,
} from "../services/tournament/teams.js";
import { changeCaptain } from "../services/tournament/captainTransfer.js";
import {
    advanceStage, drawGroups, drawStage, getStructure, previewDraw, previewStageDraw, revertPlan, revertStage, setStageGames,
} from "../services/tournament/draw.js";
import * as Picks from "../services/tournament/picks.js";
import { postPickMessage, remindMissing } from "../tournament/picks.js";
import { getGroupDetail, getStageStandings, saveGroupResults, setVisibility, VISIBILITY_LABELS } from "../services/tournament/results.js";
import {
    addBan, blockApplicant, listApplicationBlocks, listBans, removeBan, unblockApplicant,
} from "../services/tournament/bans.js";
import {
    PostError, deleteTournamentMessages, removeScheduleMessage, postSignupMessage, postTournamentMessage, refreshSignupMessage, refreshTournamentMessage, republishAll,
} from "../tournament/discord.js";
import { reportFailure, sendTournamentLog, logChannelProblem } from "../tournament/log.js";
import { buildStageSpaces, deleteStageSpaces, spaceProblem, syncStageRoles } from "../tournament/groupSpaces.js";
import { clearCaptainRoles } from "../tournament/captainRoles.js";
import {
    checkInPlan, closeCheckIn, extendCheckIn, getCheckInState, openCheckIn, replaceTeam, replacementQueue, setCheckedIn, setCheckInAuto,
    setCheckInSettings, setQueuePriority,
} from "../services/tournament/checkin.js";
import { postCheckInMessages } from "../tournament/checkin.js";
import {
    createTemplate, deleteTemplate, getTemplate, listTemplates, setStageTemplate, setTeamListTemplate, setTournamentTemplate, updateTemplate,
} from "../services/tournament/sheets.js";
import { imageSize, renderSheet, renderTeamList } from "../tournament/sheetRender.js";
import { buildSheet, buildTeamList, postSheets, postTeamList } from "../tournament/sheetPost.js";
import { MAPS, postRoomInfo } from "../tournament/roomInfo.js";
import * as Schedule from "../services/tournament/schedule.js";
import { cleanupSupportTickets } from "../tournament/supportTickets.js";
import { getTicket, getTicketFile, getTicketTranscript, getVipStages, listTickets, setVipOptions, setVipStages } from "../services/tournament/vip.js";
import { finishTicket, postVipMessage } from "../tournament/vipTickets.js";
import { createTournamentChannels, describeChannels, ensureVipCategory } from "../tournament/tournamentChannels.js";
import { findStaffRole } from "../tournament/staffRole.js";
import { ALL_PERMISSIONS, can, getMasterId, getStaffRoleIds, isDeveloper, listStaff, PERMISSIONS, removeStaff, saveStaff, setStaffRoleId } from "../services/panelAccess.js";
import { getManagerRoleId } from "../services/botManager.js";
import { allowed, hideForbidden, isMasterLevel } from "./permissionRules.js";
import { addBotTeams, botsCheckIn, botsMissCheckIn, fillRandomResults, removeBotTeams, setBotCheckInPercent } from "../services/tournament/testMode.js";
import { recordActivity, listActivity, activityPeople } from "../services/panelActivity.js";
import { addPenalty, removePenalty, penaltyLabel } from "../services/tournament/penalties.js";
import { setPrizes } from "../services/tournament/prizes.js";
import { guildStats, tournamentStats } from "../services/tournament/stats.js";
import { setMatchdaySettings } from "../services/tournament/matchday.js";
import { announceWinners, archiveChannels, deleteTournamentChannels, finalStandings, reinstateOnDiscord, removeExtraCategories } from "../tournament/finish.js";

// Panel routes under /g/:guildId. Every route below requireLogin has req.user and
// req.guilds (servers where the user holds the bot manager role); guild routes refuse
// any server not in that list, and tournament routes only load the server's own rows.

const flash = req => ({ ok: String(req.query.ok ?? "").slice(0, 300), err: String(req.query.err ?? "").slice(0, 500) });
const withMessage = (url, key, text) => `${url}${url.includes("?") ? "&" : "?"}${key}=${encodeURIComponent(text)}`;

// Where to return after a form: the panel page it was sent from (keeping its tab),
// else this router's page (+ backPath).
function backUrl(req) {
    try {
        const ref = new URL(req.get("referer"));
        if (ref.host === req.get("host") && ref.pathname.startsWith(req.baseUrl)) {
            ref.searchParams.delete("ok");
            ref.searchParams.delete("err");
            return ref.pathname + (ref.search || "");
        }
    } catch {
        // no or invalid referer
    }
    return req.baseUrl + (req.backPath ?? "");
}

// Wraps a POST handler: it returns { ok, redirect } and user mistakes come back as ?err=.
function action(handler) {
    return async (req, res, next) => {
        const back = backUrl(req);
        try {
            const result = await handler(req, res);
            // Staff activity: every change made on the panel, for the Activity page.
            if (req.user && req.guild) {
                recordActivity({
                    guildId: req.guild.id, tournamentId: req.t?.id ?? null, userId: req.user.id, userName: req.user.name,
                    path: req.originalUrl.split("?")[0], text: req.logText ?? result?.ok ?? "Saved.",
                }).catch(error => console.error("[panel] Couldn't record activity:", error.message));
            }
            if (res.headersSent) return;
            // Sent in the background by panel.js: answer with the message, the page stays.
            if (req.get("X-Panel-Fetch")) return res.json({ ok: result?.ok ?? "Saved.", redirect: result?.redirect ?? null });
            res.redirect(withMessage(result?.redirect ?? back, "ok", result?.ok ?? "Saved."));
        } catch (error) {
            if (error instanceof TournamentError || error instanceof PostError) {
                if (req.get("X-Panel-Fetch")) return res.status(400).json({ err: error.message });
                return res.redirect(withMessage(back, "err", error.message));
            }
            next(error);
        }
    };
}

// The member an admin typed: a Discord ID, a mention, or a username / display name.
// Returns null for an empty field; throws when nobody (or more than one member) matches.
async function findMember(guild, text) {
    const value = String(text ?? "").trim();
    if (!value) return null;
    const idMatch = value.match(/^<@!?(\d{15,25})>$/) ?? value.match(/^(\d{15,25})$/);
    if (idMatch) {
        const member = await guild.members.fetch(idMatch[1]).catch(() => null);
        if (!member) throw new TournamentError(`Nobody with the ID ${idMatch[1]} is in this server.`);
        return member;
    }
    const name = value.replace(/^@/, "").toLowerCase();
    const found = await guild.members.fetch({ query: name, limit: 20 }).catch(() => null);
    const exact = [...(found?.values() ?? [])].filter(m => [m.user.username, m.user.globalName, m.displayName].some(n => n?.toLowerCase() === name));
    if (exact.length === 1) return exact[0];
    throw new TournamentError(exact.length
        ? `More than one member is called "${value}": use their Discord ID.`
        : `Nobody called "${value}" is in this server. Use their username or Discord ID.`);
}

// Error text from the services mentions members as <@id>: show their names instead.
async function withNames(guild, text) {
    const ids = [...text.matchAll(/<@!?(\d{15,25})>/g)].map(m => m[1]);
    const names = await memberNames(guild, ids);
    return text.replace(/<@!?(\d{15,25})>/g, (m, id) => names.get(id) ?? id);
}

// Display names for Discord IDs (members not in the server fall back to the ID).
async function memberNames(guild, ids) {
    const unique = [...new Set(ids.filter(id => /^\d{15,25}$/.test(String(id ?? ""))))]; // skips test-mode bot captains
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
    const log = (req, text) => {
        req.logText = text; // also the Activity page entry (see action())
        return sendTournamentLog(client, req.guild.id, `🖥️ ${text} (<@${req.user.id}> on the panel)`);
    };

    router.use((req, res, next) => {
        const entry = req.guilds.find(g => g.id === req.params.guildId);
        req.guild = entry ? client.guilds.cache.get(req.params.guildId) : null;
        if (!req.guild) return res.status(403).send(views.messagePage("No access", "You don't have panel access in that server.", { user: req.user }));
        req.access = entry.access;
        req.ctx = { user: req.user, guild: req.guild, flash: flash(req) };
        // Pages only show the buttons this person may press (see permissionRules.js).
        const send = res.send.bind(res);
        res.send = body => send(typeof body === "string" && body.startsWith("<!doctype html") ? hideForbidden(body, req.access) : body);
        if (req.method === "POST" && !allowed(req.access, req.path, req.body)) {
            const message = "You don't have permission to do that. Ask the server's panel master.";
            if (req.path === "/sheets/upload") return res.status(403).json({ error: message });
            return res.redirect(withMessage(backUrl(req), "err", message));
        }
        next();
    });

    // ---------- staff & permissions (master / developer only) ----------

    const masterOnly = (req, res, next) => (isMasterLevel(req.access) ? next()
        : res.status(403).send(views.messagePage("No access", "Only the server's panel master can manage staff.", { user: req.user })));

    router.get("/staff", masterOnly, async (req, res) => {
        const [staff, masterId, roleId] = await Promise.all([listStaff(req.guild.id), getMasterId(req.guild.id), getManagerRoleId(req.guild.id)]);
        const roleMembers = roleId ? [...(req.guild.roles.cache.get(roleId)?.members?.values() ?? [])].filter(m => !m.user.bot) : [];
        const names = await memberNames(req.guild, [masterId, ...staff.map(s => s.user_id)]);
        res.send(views.staffPage({ ...req.ctx, staff, masterId, names, roleMembers, permissions: PERMISSIONS,
            roles: assignableRoles(req.guild), roleIds: await getStaffRoleIds(req.guild.id), staffRole: await findStaffRole(req.guild) }));
    });

    async function resolveStaffMember(guild, query) {
        const text = String(query ?? "").trim().replace(/^<@!?(\d+)>$/, "$1").replace(/^@/, "");
        if (!text) throw new TournamentError("Enter a username or user ID.");
        let member = /^\d{15,25}$/.test(text) ? await guild.members.fetch(text).catch(() => null) : null;
        if (!member) {
            const found = await Promise.resolve().then(() => guild.members.search({ query: text, limit: 10 })).catch(() => null);
            const lower = text.toLowerCase();
            member = found?.find(m => m.user.username.toLowerCase() === lower || m.displayName.toLowerCase() === lower) ?? null;
        }
        if (!member) throw new TournamentError(`Couldn't find "${text}" in this server.`);
        if (member.user.bot) throw new TournamentError("Bots can't be panel staff.");
        return member;
    }
    const permsFrom = body => (body.admin === "1" ? ALL_PERMISSIONS : ALL_PERMISSIONS.filter(p => body[`perm_${p}`] === "1"));
    const staffBack = (req, res, next) => { req.backPath = "/staff"; next(); };

    router.post("/staff", staffBack, action(async req => {
        const member = await resolveStaffMember(req.guild, req.body.member);
        if (member.id === await getMasterId(req.guild.id)) throw new TournamentError("That's the master: they already have every permission.");
        if (isDeveloper(member.id)) throw new TournamentError("That's the bot developer: they already have every permission.");
        await saveStaff(req.guild.id, member.id, permsFrom(req.body), req.user.id);
        log(req, `🛡️ <@${member.id}> added to panel staff`);
        return { ok: `@${member.displayName} added to the staff.` };
    }));
    router.post("/staff/role", staffBack, action(async req => {
        const roleId = String(req.body.role_id ?? "");
        if (roleId) {
            const role = req.guild.roles.cache.get(roleId);
            const problem = roleProblem(req.guild, role);
            if (problem) throw new TournamentError(problem);
            // Nobody hands out Discord permissions they don't have themselves.
            const member = await req.guild.members.fetch(req.user.id).catch(() => null);
            if (!member?.permissions.has(role.permissions)) throw new TournamentError(`@${role.name} has Discord permissions you don't have yourself. Ask a server admin to pick it.`);
        }
        await setStaffRoleId(req.guild.id, roleId || null);
        log(req, roleId ? `🛡️ Staff role set to <@&${roleId}>` : "🛡️ Staff role set to the bot's own");
        return { ok: "Staff role saved. Staff get it within a minute." };
    }));
    router.post("/staff/:userId", staffBack, action(async req => {
        const staff = await listStaff(req.guild.id);
        if (!staff.some(s => s.user_id === req.params.userId)) throw new TournamentError("That person isn't on the staff list.");
        await saveStaff(req.guild.id, req.params.userId, permsFrom(req.body), req.user.id);
        log(req, `🛡️ Panel permissions for <@${req.params.userId}> changed`);
        return { ok: "Permissions saved." };
    }));
    router.post("/staff/:userId/delete", staffBack, action(async req => {
        await removeStaff(req.guild.id, req.params.userId);
        log(req, `🛡️ <@${req.params.userId}> removed from panel staff`);
        return { ok: "Removed from the staff." };
    }));

    // ---------- server home & bans ----------

    router.get("/", async (req, res) => {
        res.send(views.guildHomePage({ ...req.ctx, tournaments: await listTournaments(req.guild.id) }));
    });

    router.get("/settings", async (req, res) => {
        const logChannelId = await getTournamentLogChannel(req.guild.id);
        res.send(views.guildSettingsPage({ ...req.ctx, logChannelId, logProblem: logChannelProblem(req.guild, logChannelId), channels: textChannels(req.guild) }));
    });

    router.post("/settings/logs", (req, res, next) => { req.backPath = "/settings"; next(); }, action(async req => {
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
        let channels = "";
        if (req.body.channels === "1") {
            const result = await createTournamentChannels(client, t).catch(error => ({ created: 0, problem: error.message }));
            channels = ` ${describeChannels(result)}`;
            if (result.created) log(req, `📁 Channels for **${t.name}** created`);
        }
        return { redirect: `${req.baseUrl}/t/${t.id}`, ok: `Tournament created.${channels} Post the sign-up message, then open registration.` };
    }));

    // Staff activity: every change made on the panel, newest first, filterable.
    router.get("/stats", async (req, res) => {
        res.send(views.guildStatsPage({ ...req.ctx, stats: await guildStats(req.guild.id) }));
    });

    router.get("/activity", async (req, res) => {
        const filter = {
            tournamentId: Number(req.query.t) || null, userId: /^\d{15,25}$/.test(String(req.query.user ?? "")) ? String(req.query.user) : null,
            search: String(req.query.q ?? "").trim().slice(0, 100), before: Number(req.query.before) || null,
        };
        const [{ rows, more }, people, tournaments] = await Promise.all([
            listActivity(req.guild.id, filter), activityPeople(req.guild.id), listTournaments(req.guild.id),
        ]);
        const mentioned = rows.flatMap(r => [...r.text.matchAll(/<@!?(\d{15,25})>/g)].map(m => m[1]));
        const names = await memberNames(req.guild, mentioned);
        res.send(views.activityPage({ ...req.ctx, rows, more, people, tournaments, filter, names }));
    });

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

    // ---------- results sheet templates ----------

    router.get("/sheets", async (req, res) => {
        res.send(views.sheetsPage({ ...req.ctx, templates: await listTemplates(req.guild.id) }));
    });

    // The file is sent as the raw request body by panel.js (no multipart parsing needed).
    router.post("/sheets/upload", express.raw({ type: () => true, limit: "11mb" }), async (req, res) => {
        try {
            const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
            let size;
            try {
                size = await imageSize(buffer);
            } catch {
                throw new TournamentError("That file isn't an image the bot can read.");
            }
            const id = await createTemplate(req.guild.id, req.query.name, buffer, size, req.query.kind === "teamlist" ? "teamlist" : "results");
            log(req, `🖼️ Results sheet template **${String(req.query.name).slice(0, 80)}** uploaded`);
            res.json({ redirect: `${req.baseUrl}/sheets/${id}?ok=${encodeURIComponent("Uploaded. Line the rows up with your design, then save.")}` });
        } catch (error) {
            if (error instanceof TournamentError) return res.status(400).json({ error: error.message });
            console.error("[panel] Template upload failed:", error);
            res.status(500).json({ error: "Upload failed. The error has been logged." });
        }
    });

    const SAMPLE = ["The Fighters", "New Opponent", "Eight8 Academy", "Noob Force", "Gottxtwynox", "Regen Esports", "Division", "Wild Esports", "Thunders",
        "Bat Squad", "Epic E-Sport", "Team Kazama", "Zero Esport", "Sleepy Esports", "The 9 Aces", "BG Ghost Team", "Imortal Eclipse"];
    const loadTemplate = async (req, res) => {
        const template = await getTemplate(req.guild.id, req.params.templateId);
        if (!template) res.status(404).send(views.messagePage("Not found", "Template not found.", { user: req.user }));
        return template;
    };

    router.get("/sheets/:templateId", async (req, res) => {
        const template = await loadTemplate(req, res);
        if (template) res.send(views.sheetEditorPage({ ...req.ctx, template }));
    });

    router.get("/sheets/:templateId/preview.png", async (req, res) => {
        const template = await loadTemplate(req, res);
        if (!template) return;
        if (template.kind === "teamlist") {
            const png = await renderTeamList(template, SAMPLE.map(name => ({ name })), { tokens: { stage: "Grand finals", group: "Grand finals", game: "" } });
            res.setHeader("Content-Type", "image/png");
            res.setHeader("Cache-Control", "private, max-age=300");
            return res.send(png);
        }
        const overall = req.query.kind !== "game";
        const rows = SAMPLE.map((name, i) => ({ pos: i + 1, name, wins: i < 3 ? 1 : 0, place: Math.max(0, 16 - i), kills: 18 - (i % 7), total: 34 - i * 2 }));
        const png = await renderSheet(template, rows, { showWins: overall, tokens: { stage: "Quarter finals", group: "Group C", game: "Game 1" } });
        res.setHeader("Content-Type", "image/png");
        res.setHeader("Cache-Control", "private, max-age=300");
        res.send(png);
    });

    router.post("/sheets/:templateId", (req, res, next) => { req.backPath = `/sheets/${Number(req.params.templateId) || 0}`; next(); }, action(async req => {
        const b = req.body;
        const template = await getTemplate(req.guild.id, req.params.templateId);
        if (!template) throw new TournamentError("Template not found.");
        if (template.kind === "teamlist") {
            await updateTemplate(req.guild.id, template.id, {
                name: b.name,
                layout: {
                    grid: {
                        left: b.grid_left, colStep: b.grid_colStep, columns: b.grid_columns, rowTops: b.grid_rowTops,
                        tileWidth: b.grid_tileWidth, tileHeight: b.grid_tileHeight, stripOffset: b.grid_stripOffset, nameWidth: b.grid_nameWidth,
                    },
                    font: { size: b.font_size, color: b.font_color, uppercase: b.font_uppercase },
                    logo: { enabled: b.logo_enabled, size: b.logo_size },
                    date: { enabled: b.date_enabled, x: b.date_x, y: b.date_y, size: b.date_size },
                    caption: { enabled: b.caption_enabled, text: b.caption_text, x: b.caption_x, y: b.caption_y, size: b.caption_size, rotation: b.caption_rotation, color: b.caption_color },
                },
            });
            return { ok: "Layout saved." };
        }
        const columns = template.layout.columns.map((_, i) => Object.fromEntries(["pos", "logo", "name", "nameWidth", "wins", "place", "kills", "total"].map(f => [f, b[`c${i}_${f}`]])));
        await updateTemplate(req.guild.id, template.id, {
            name: b.name,
            layout: {
                rows: { top: b.rows_top, height: b.rows_height, step: b.rows_step, perColumn: b.rows_perColumn },
                columns,
                font: { size: b.font_size, color: b.font_color, uppercase: b.font_uppercase },
                logo: { enabled: b.logo_enabled, size: b.logo_size },
                numberEmpty: b.numberEmpty,
                date: { enabled: b.date_enabled, x: b.date_x, y: b.date_y, size: b.date_size },
                caption: { enabled: b.caption_enabled, text: b.caption_text, x: b.caption_x, y: b.caption_y, size: b.caption_size, rotation: b.caption_rotation, color: b.caption_color },
            },
        });
        return { ok: "Layout saved." };
    }));

    router.post("/sheets/:templateId/delete", (req, res, next) => { req.backPath = "/sheets"; next(); }, action(async req => {
        await deleteTemplate(req.guild.id, req.params.templateId);
        return { redirect: `${req.baseUrl}/sheets`, ok: "Template deleted." };
    }));

    // ---------- tournament ----------

    const tournament = express.Router({ mergeParams: true });
    router.use("/t/:tournamentId", async (req, res, next) => {
        try {
            req.t = await requireTournament(req.params.tournamentId, req.guild.id);
            // Counts for the side menu badges (and the overview).
            const [counts, requests] = await Promise.all([teamCounts(req.t.id), listRosterRequests(req.t.id)]);
            req.counts = counts;
            req.requests = requests;
            req.ctx = { ...req.ctx, nav: { pending: counts.pending, requests: requests.length } };
            next();
        } catch (error) {
            if (error instanceof TournamentError) return res.status(404).send(views.messagePage("Not found", error.message, { user: req.user }));
            next(error);
        }
    }, tournament);

    // ---------- pages ----------

    tournament.get("/", async (req, res) => {
        res.send(views.overviewPage({
            ctx: req.ctx, t: req.t, counts: req.counts, requestCount: req.requests.length, logChannelId: await getTournamentLogChannel(req.guild.id),
            schedule: await Schedule.scheduleProgress(req.t),
            final: ["completed", "cancelled"].includes(req.t.status) ? await finalStandings(req.t) : null,
        }));
    });

    tournament.get("/teams", async (req, res) => {
        const [teams, blocks] = await Promise.all([listTeams(req.t.id), listApplicationBlocks(req.guild.id)]);
        const tab = views.TEAM_TABS[req.query.tab] ? req.query.tab : (req.counts.pending ? "pending" : "accepted");
        const names = await memberNames(req.guild, teams.flatMap(team => [team.captain_discord_id, team.registered_by, ...team.players.map(p => p.discord_id)]));
        const openId = Number(req.query.team) || null;
        res.send(views.teamsPage({ ctx: req.ctx, t: req.t, teams, tab, names, blocked: new Set(blocks.map(b => b.discord_id)), openId }));
    });

    tournament.get("/verify", async (req, res) => {
        const queue = await verificationQueue(req.t.id);
        const wanted = Number(req.query.team);
        const teamId = queue.includes(wanted) ? wanted : queue[0];
        const team = teamId ? await getTeam(req.t.id, teamId) : null;
        const index = queue.indexOf(teamId);
        const flags = team ? await rosterFlags(req.t, team) : [];
        const names = team ? await memberNames(req.guild, [team.captain_discord_id, ...team.players.map(p => p.discord_id)]) : new Map();
        res.send(views.verifyPage({
            ctx: req.ctx, t: req.t, team, position: index + 1, total: queue.length,
            prevId: index > 0 ? queue[index - 1] : null, nextId: index >= 0 && index < queue.length - 1 ? queue[index + 1] : null, flags, names,
        }));
    });

    tournament.post("/teams/bulk-accept", action(async req => {
        const ids = [].concat(req.body.team_ids ?? []).map(Number).filter(Boolean);
        if (!ids.length) throw new TournamentError("Tick at least one team.");
        let accepted = 0, waitlisted = 0;
        for (const id of ids) {
            const team = await requireTeam(req.t.id, id);
            if (team.status !== "pending") continue;
            await setChecks(req.t, team.id, { level: 1, emulator: 1, ingameBan: 1 });
            const updated = await acceptTeam(req.t, team.id, req.user.id);
            if (updated.status === "accepted") accepted++; else waitlisted++;
        }
        log(req, `✅ ${accepted + waitlisted} teams accepted in bulk for **${req.t.name}**`);
        return { ok: `Accepted ${accepted}${waitlisted ? `; ${waitlisted} went on the waitlist (tournament full)` : ""}.` };
    }));

    tournament.get("/requests", async (req, res) => {
        const names = await memberNames(req.guild, req.requests.flatMap(r => [r.requested_by, r.roster.captainId, ...r.roster.players.map(p => p.discordId)]));
        res.send(views.requestsPage({ ctx: req.ctx, t: req.t, requests: req.requests, names }));
    });

    tournament.get("/settings", async (req, res) => {
        res.send(views.settingsPage({ ctx: req.ctx, t: req.t, channels: textChannels(req.guild), roles: assignableRoles(req.guild), templates: await listTemplates(req.guild.id) }));
    });

    tournament.get("/messages", (req, res) => {
        res.send(views.messagesPage({ ctx: req.ctx, t: req.t, channels: textChannels(req.guild) }));
    });

    // ---------- VIP slots ----------

    const vipBack = (req, res, next) => { req.backPath = "/vip"; next(); };
    const categories = guild => [...guild.channels.cache.values()].filter(c => c.type === ChannelType.GuildCategory).sort((a, b) => a.position - b.position);

    tournament.get("/stats", async (req, res) => {
        res.send(views.statsPage({ ctx: req.ctx, t: req.t, stats: await tournamentStats(req.t) }));
    });

    tournament.get("/vip", async (req, res) => {
        const [stages, tickets] = await Promise.all([getVipStages(req.t), listTickets(req.t)]);
        const names = await memberNames(req.guild, tickets.map(x => x.user_id));
        res.send(views.vipPage({ ctx: req.ctx, t: req.t, stages, tickets, names, channels: textChannels(req.guild), categories: categories(req.guild), roles: assignableRoles(req.guild) }));
    });
    tournament.post("/vip/stages", vipBack, action(async req => {
        const stages = await getVipStages(req.t);
        await setVipStages(req.t, stages.map(s => ({ order: s.order, price: req.body[`price_${s.order}`], places: req.body[`places_${s.order}`] })));
        return { ok: "VIP prices and places saved." };
    }));
    tournament.post("/vip/options", vipBack, action(async req => {
        const categoryId = String(req.body.category_id ?? ""), roleId = String(req.body.role_id ?? "");
        if (categoryId && !categories(req.guild).some(c => c.id === categoryId)) throw new TournamentError("Pick a category in this server.");
        if (roleId && !req.guild.roles.cache.has(roleId)) throw new TournamentError("That role doesn't exist.");
        await setVipOptions(req.t, { categoryId, roleId, note: req.body.note });
        return { ok: "Ticket settings saved." };
    }));
    tournament.post("/vip/post", vipBack, action(async req => {
        const channelId = String(req.body.channel_id ?? "");
        if (!textChannels(req.guild).some(c => c.id === channelId)) throw new TournamentError("Pick a channel to post in.");
        await postVipMessage(client, req.t, channelId);
        log(req, `⭐ VIP slots message for **${req.t.name}** posted in <#${channelId}>`);
        // Tournaments made before the VIP tickets category existed get it now.
        const category = await ensureVipCategory(client, req.t).catch(error => ({ error: error.message }));
        if (category?.error) return { ok: `VIP slots message posted, but I couldn't create the VIP tickets category: ${category.error}` };
        if (category) log(req, `📁 VIP tickets category for **${req.t.name}** created`);
        return { ok: category ? "VIP slots message posted, and the VIP tickets category created." : "VIP slots message posted." };
    }));
    // A saved ticket transcript, and its files (receipts). Images show inline; any other
    // file is only ever a download, so nothing a buyer uploaded runs on the panel.
    tournament.get("/vip/tickets/:id", async (req, res) => {
        const transcript = await getTicketTranscript(req.t, req.params.id);
        // Names for the buyer and everyone mentioned or writing in the ticket.
        const ids = [transcript.ticket.user_id, ...transcript.messages.flatMap(m => [m.author_id, ...[...String(m.content ?? "").matchAll(/<@!?(\d{5,25})>/g)].map(x => x[1])])];
        const names = await memberNames(req.guild, ids);
        const roles = new Map([...req.guild.roles.cache.values()].map(r => [r.id, r.name]));
        const stage = (await getVipStages(req.t)).find(s => s.order === transcript.ticket.stage_order);
        res.send(views.vipTicketPage({ ctx: req.ctx, t: req.t, transcript, names, roles, stageName: stage?.name ?? `Stage ${transcript.ticket.stage_order}` }));
    });
    tournament.get("/vip/files/:fileId", async (req, res) => {
        const file = await getTicketFile(req.t, req.params.fileId);
        if (!file) return res.status(404).send("File not found.");
        const image = ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(file.mime);
        res.setHeader("Content-Type", image ? file.mime : "application/octet-stream");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Content-Disposition", `${image ? "inline" : "attachment"}; filename="${file.name.replace(/[^w.-]+/g, "_")}"`);
        res.setHeader("Cache-Control", "private, max-age=86400");
        res.send(file.data);
    });

    // Support tickets: captains' private conversations with the staff.
    tournament.get("/support", async (req, res) => {
        const tickets = await listTickets(req.t, { support: true });
        res.send(views.supportPage({ ctx: req.ctx, t: req.t, tickets, names: await memberNames(req.guild, tickets.map(x => x.user_id)) }));
    });
    tournament.post("/support/:id/close", (req, res, next) => { req.backPath = "/support"; next(); }, action(async req => {
        const ticket = await getTicket(req.params.id);
        if (!ticket || ticket.tournament_id !== req.t.id || ticket.stage_order !== 0) throw new TournamentError("Ticket not found.");
        await finishTicket(client, req.t, ticket.id, { delayMs: 0 });
        log(req, `💬 Support ticket #${ticket.id} for **${req.t.name}** closed`);
        return { ok: "Ticket closed." };
    }));

    tournament.post("/vip/tickets/:id/close", vipBack, action(async req => {
        await finishTicket(client, req.t, req.params.id, { delayMs: 0 });
        log(req, `⭐ VIP ticket #${Number(req.params.id) || 0} for **${req.t.name}** closed`);
        return { ok: "Ticket closed and its place freed." };
    }));

    // ---------- schedule ----------

    const calBack = (req, res, next) => { req.backPath = "/calendar"; next(); };

    // /calendar: view or edit; /calendar/<mode>: pick a stage; /calendar/<mode>/<id>: that stage.
    tournament.get("/calendar", async (req, res) => {
        const schedule = await Schedule.getSchedule(req.t);
        res.send(views.scheduleHomePage({ ctx: req.ctx, t: req.t, schedule, me: req.user.id, canEdit: can(req.access, "schedule") }));
    });
    const scheduleMode = (req, res, next) => (["view", "edit"].includes(req.params.mode) ? next() : next("route"));
    tournament.get("/calendar/:mode", scheduleMode, async (req, res) => {
        if (req.params.mode === "edit" && !can(req.access, "schedule")) return res.redirect(`${req.baseUrl}/calendar/view`);
        const schedule = await Schedule.getSchedule(req.t);
        res.send(views.scheduleStagesPage({ ctx: req.ctx, t: req.t, schedule, me: req.user.id, mode: req.params.mode, channels: textChannels(req.guild) }));
    });
    tournament.get("/calendar/:mode/:sectionId", scheduleMode, async (req, res) => {
        const canEdit = can(req.access, "schedule");
        const mode = req.params.mode === "edit" && canEdit ? "edit" : "view";
        const schedule = await Schedule.getSchedule(req.t);
        const section = schedule.find(s => s.id === Number(req.params.sectionId));
        if (!section) return res.redirect(withMessage(`${req.baseUrl}/calendar/${mode}`, "err", "That stage is no longer on the schedule."));
        const names = await memberNames(req.guild, section.days.flatMap(d => d.slots.map(x => x.user_id)));
        const page = mode === "edit" ? views.scheduleEditPage : views.scheduleViewPage;
        res.send(page({ ctx: req.ctx, t: req.t, schedule, section, names, me: req.user.id, canEdit }));
    });
    tournament.post("/calendar/rebuild", calBack, action(async req => {
        await Schedule.rebuildSchedule(req.t);
        log(req, `📅 Schedule for **${req.t.name}** rebuilt from its settings`);
        return { ok: "Schedule planned again from the settings.", redirect: `${req.baseUrl}/calendar/edit` };
    }));
    tournament.post("/calendar/options", calBack, action(async req => {
        await Schedule.setScheduleOptions(req.t, { note: req.body.note, showStaff: req.body.show_staff === "1", imageUrl: req.body.image_url, footer: req.body.footer });
        return { ok: "Saved." };
    }));
    tournament.post("/calendar/post", calBack, action(async req => {
        const channelId = String(req.body.channel_id ?? "");
        if (!textChannels(req.guild).some(c => c.id === channelId)) throw new TournamentError("Pick a channel to post in.");
        const updating = req.t.schedule_message_id && req.t.schedule_channel_id === channelId;
        await postTournamentMessage(client, req.t, "schedule", channelId);
        // The information message stops carrying the schedule once it has its own message.
        await refreshTournamentMessage(client, await requireTournament(req.t.id, req.guild.id), "info").catch(error => reportFailure(client, req.t, "update the information message", error));
        log(req, `📅 Schedule for **${req.t.name}** ${updating ? "updated" : "posted"} in <#${channelId}>`);
        return { ok: updating ? "Schedule message updated." : "Schedule posted. It updates by itself when you change the schedule." };
    }));
    tournament.post("/calendar/unpost", calBack, action(async req => {
        await removeScheduleMessage(client, req.t);
        log(req, `📅 Schedule message for **${req.t.name}** removed`);
        return { ok: "Schedule message removed." };
    }));
    tournament.post("/calendar/dates", calBack, action(async req => {
        let first;
        try { first = fromInput(req.body.first); } catch (error) { throw new TournamentError(error.message); }
        const count = await Schedule.fillDates(req.t, first);
        return { ok: `Dated ${count} match day${count === 1 ? "" : "s"}.` };
    }));
    tournament.post("/calendar/sections", calBack, action(async req => {
        const id = await Schedule.addSection(req.t, req.body.name);
        return { ok: "Stage added.", redirect: `${req.baseUrl}/calendar/edit/${id}` };
    }));
    tournament.post("/calendar/sections/:id", calBack, action(async req => {
        await Schedule.updateSection(req.t, req.params.id, { name: req.body.name, lines: req.body.lines, live: req.body.live === "1", games: req.body.games ?? null, gameMinutes: req.body.game_minutes ?? null, streamUrl: req.body.stream_url });
        return { ok: "Stage saved." };
    }));
    tournament.post("/calendar/sections/:id/delete", calBack, action(async req => {
        await Schedule.deleteSection(req.t, req.params.id);
        return { ok: "Stage removed.", redirect: `${req.baseUrl}/calendar/edit` };
    }));
    tournament.post("/calendar/sections/:id/dates", calBack, action(async req => {
        let first;
        try { first = fromInput(req.body.first); } catch (error) { throw new TournamentError(error.message); }
        const count = await Schedule.fillSectionDates(req.t, req.params.id, first, Number(req.body.every ?? 1));
        return { ok: `Dated ${count} match day${count === 1 ? "" : "s"}.` };
    }));
    tournament.post("/calendar/sections/:id/days", calBack, action(async req => {
        await Schedule.addDay(req.t, req.params.id);
        return { ok: "Match day added." };
    }));
    tournament.post("/calendar/days/:id", calBack, action(async req => {
        let startsAt;
        try { startsAt = fromInput(req.body.starts_at); } catch (error) { throw new TournamentError(error.message); }
        await Schedule.updateDay(req.t, req.params.id, { startsAt, label: req.body.label });
        return { ok: "Match day saved." };
    }));
    tournament.post("/calendar/days/:id/delete", calBack, action(async req => {
        await Schedule.deleteDay(req.t, req.params.id);
        return { ok: "Match day removed." };
    }));
    tournament.post("/calendar/days/:id/slots", calBack, action(async req => {
        await Schedule.addSlot(req.t, req.params.id, String(req.body.role ?? ""));
        return { ok: "Slot added." };
    }));
    tournament.post("/calendar/slots/:id/delete", calBack, action(async req => {
        await Schedule.removeSlot(req.t, req.params.id);
        return { ok: "Slot removed." };
    }));
    tournament.post("/calendar/slots/:id/claim", calBack, action(async req => {
        const { role, day } = await Schedule.claimSlot(req.t, req.params.id, req.user.id);
        log(req, `📅 Claimed **${role}** for ${day} (${req.t.name})`);
        return { ok: `You're ${role.toLowerCase()} for ${day}.` };
    }));
    tournament.post("/calendar/slots/:id/release", calBack, action(async req => {
        const { role, day, userId } = await Schedule.releaseSlot(req.t, req.params.id, { actorId: req.user.id, mayReleaseOthers: can(req.access, "schedule") });
        log(req, userId === req.user.id ? `📅 Left **${role}** for ${day} (${req.t.name})` : `📅 Took <@${userId}> off **${role}** for ${day} (${req.t.name})`);
        return { ok: "Slot released." };
    }));

    // ---------- rules & information embeds ----------

    tournament.post("/messages/:kind", (req, res, next) => { req.backPath = "/messages"; next(); }, action(async req => {
        const kind = req.params.kind;
        const kindInfo = MESSAGE_KINDS[kind];
        if (!kindInfo) throw new TournamentError("Unknown message.");
        const text = req.body.action === "reset" ? kindInfo.preset(req.t) : req.body.text;
        const t = await setMessageText(req.t, kind, text);

        if (req.body.action === "post") {
            const channelId = String(req.body.channel_id ?? "");
            if (!textChannels(req.guild).some(c => c.id === channelId)) throw new TournamentError("Pick a channel to post in.");
            await postTournamentMessage(client, t, kind, channelId);
            log(req, `${kindInfo.emoji} ${kindInfo.label} for **${t.name}** posted in <#${channelId}>`);
            return { ok: `${kindInfo.label} posted in #${req.guild.channels.cache.get(channelId)?.name ?? "channel"}.` };
        }
        const updated = await refreshTournamentMessage(client, t, kind);
        if (updated) log(req, `${kindInfo.emoji} ${kindInfo.label} for **${t.name}** updated`);
        const what = req.body.action === "reset" ? "Reset to the preset" : "Saved";
        return { ok: updated ? `${what} and updated the posted message.` : `${what}. Use Save & post to put it in a channel.` };
    }));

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

    tournament.post("/delete", action(async req => {
        // Discord first, while the rows that point at channels / roles / messages still exist.
        // Group channels and the VIP tickets (no point saving transcripts that go with it).
        await removeExtraCategories(client, req.t, { save: false });
        await cleanupSupportTickets(client, req.t, { save: false });
        await clearCaptainRoles(client, req.t.id, req.guild.id);
        await deleteTournamentMessages(client, req.t);
        // Ticked in the delete dialog: the tournament's own category and its channels go too.
        let channels = "";
        if (req.body.channels === "1" && req.t.discord_category_id) {
            const removed = await deleteTournamentChannels(client, req.t, { note: false }).catch(() => null);
            channels = removed == null ? " Its Discord category couldn't be removed; delete it by hand." : " Its Discord category and channels were removed too.";
        }
        await deleteTournament(req.t);
        log(req, `🗑️ Tournament **${req.t.name}** deleted${req.body.channels === "1" ? " with its Discord category" : ""}`);
        return { redirect: `/g/${req.guild.id}`, ok: `${req.t.name} deleted.${channels}` };
    }));

    tournament.post("/status", action(async req => {
        const updated = await setStatus(req.t, req.body.action);
        await refreshSignupMessage(client, req.t.id, req.guild.id).catch(error => reportFailure(client, req.t, "update the sign-up message", error));
        log(req, `🏆 **${req.t.name}** is now ${updated.status.replace("_", " ")}`);
        return { ok: `Tournament is now: ${updated.status.replace("_", " ")}.` };
    }));

    tournament.post("/visibility", (req, res, next) => { req.backPath = "/settings"; next(); }, action(async req => {
        const roleId = String(req.body.test_role_id ?? "");
        if (roleId && !req.guild.roles.cache.has(roleId)) throw new TournamentError("That role doesn't exist.");
        const change = req.body.public === undefined ? {} : { isPublic: req.body.public === "1" };
        if (req.t.test_mode && req.body.testers === "1") Object.assign(change, { testRoleId: roleId, testUserIds: req.body.test_user_ids ?? "" });
        const updated = await setChannelVisibility(req.t, change);
        if (change.isPublic !== undefined) log(req, `👁️ **${req.t.name}** made ${updated.channels_public ? "public" : "private"}`);
        return { ok: change.isPublic === undefined ? "Test viewers saved."
            : updated.channels_public ? (req.t.test_mode ? "Public for the test viewers." : "The tournament's channels are public.") : "The tournament's channels are private again." };
    }));
    tournament.post("/channels", (req, res, next) => { req.backPath = "/settings"; next(); }, action(async req => {
        const result = await createTournamentChannels(client, req.t);
        if (result.problem) throw new TournamentError(describeChannels(result));
        if (result.created) log(req, `📁 Channels for **${req.t.name}** created`);
        return { ok: describeChannels(result) };
    }));
    tournament.post("/settings", action(async req => {
        const updated = await updateSettings(req.t, req.body);
        // More slots may let waitlisted teams in.
        if (updated.max_teams > req.t.max_teams) await fillSlots(updated);
        // New scoring: recalculate posted standings.
        if (updated.placement_points !== req.t.placement_points || updated.kill_points !== req.t.kill_points) {
            for (const stage of await getStructure(req.t.id)) emit("results", { tournament: updated, stageId: stage.id });
        }
        await refreshSignupMessage(client, req.t.id, req.guild.id).catch(error => reportFailure(client, req.t, "update the sign-up message", error));
        return { ok: "Settings saved." };
    }));

    tournament.post("/schedule", action(async req => {
        let times = { opensAt: null, closesAt: null };
        if (!req.body.clear) {
            try {
                times = { opensAt: fromInput(req.body.opens_at), closesAt: fromInput(req.body.closes_at) };
            } catch (error) {
                throw new TournamentError(error.message);
            }
            const now = Date.now();
            if ((times.opensAt && times.opensAt < now - 60000) || (times.closesAt && times.closesAt < now - 60000)) {
                throw new TournamentError("Pick times in the future.");
            }
        }
        await setRegistrationSchedule(req.t, times);
        log(req, times.opensAt || times.closesAt ? `⏰ Registration schedule for **${req.t.name}** updated` : `⏰ Registration schedule for **${req.t.name}** cleared`);
        return { ok: times.opensAt || times.closesAt ? "Schedule saved." : "Schedule cleared." };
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
        const queue = req.body.next === "queue" ? `${req.baseUrl}/verify` : undefined;
        if (choice === "save") return { ok: `Checks saved for ${team.name}.`, redirect: queue ? `${queue}?team=${team.id}` : undefined };
        if (choice === "accept") {
            const updated = await acceptTeam(req.t, team.id, req.user.id);
            log(req, `✅ **${team.name}** ${updated.status === "accepted" ? "accepted into" : "waitlisted for"} **${req.t.name}**`);
            return { ok: `${team.name} ${updated.status === "accepted" ? "accepted" : "verified and put on the waitlist (tournament is full)"}.`, redirect: queue };
        }
        if (choice === "deny") {
            await removeTeam(req.t, team.id, { status: "denied", reason: req.body.reason, actorId: req.user.id });
            log(req, `❌ **${team.name}** denied/removed from **${req.t.name}**${req.body.reason ? `: ${req.body.reason}` : ""}`);
            return { ok: `${team.name} denied.`, redirect: queue };
        }
        throw new TournamentError("Unknown action.");
    }));

    tournament.post("/teams/:teamId/priority", action(async req => {
        const team = await requireTeam(req.t.id, req.params.teamId);
        const first = req.body.first === "1";
        await setQueuePriority(req.t, team.id, first);
        log(req, first ? `⏭️ **${team.name}** put first in line to replace a team that misses check-in (${req.t.name})` : `⏭️ **${team.name}** back in the normal waitlist order (${req.t.name})`);
        return { ok: first ? `${team.name} is next in line for a free spot.` : `${team.name} is back in the normal waitlist order.` };
    }));
    tournament.post("/prizes", (req, res, next) => { req.backPath = "/settings"; next(); }, action(async req => {
        const places = Object.keys(req.body).map(k => k.match(/^prize_(\d+)$/)?.[1]).filter(Boolean).map(Number).sort((a, b) => a - b);
        const list = places.length ? Array.from({ length: Math.max(...places) }, (_, i) => req.body[`prize_${i + 1}`] ?? "") : [];
        await setPrizes(req.t, { total: req.body.total, places: list, extras: req.body.extras, note: req.body.note });
        log(req, `💰 Prize pool for **${req.t.name}** updated`);
        return { ok: req.t.info_message_id ? "Prize pool saved. The information message is being updated." : "Prize pool saved." };
    }));
    tournament.post("/matchday-settings", (req, res, next) => { req.backPath = "/settings"; next(); }, action(async req => {
        const games = Object.keys(req.body).map(k => k.match(/^map_(\d+)$/)?.[1]).filter(Boolean).map(Number);
        const maps = games.length ? Array.from({ length: Math.max(...games) }, (_, i) => req.body[`map_${i + 1}`] ?? "") : undefined;
        await setMatchdaySettings(req.t, { maps, reminderMinutes: req.body.reminder_minutes });
        return { ok: "Match day settings saved." };
    }));

    // ---------- wrapping up a finished tournament ----------

    const overviewBack = (req, res, next) => { req.backPath = ""; next(); };
    tournament.post("/finish/announce", overviewBack, action(async req => {
        const result = await announceWinners(client, req.t, req.user.id);
        req.logText = `🏆 Winners of **${req.t.name}** announced`;
        return { ok: `Winners announced in #${req.guild.channels.cache.get(result.channelId)?.name ?? "announcements"}. ${result.messaged} captain${result.messaged === 1 ? "" : "s"} messaged; the group and VIP ticket categories were removed.` };
    }));
    tournament.post("/finish/archive", overviewBack, action(async req => {
        await archiveChannels(client, req.t);
        req.logText = `🗄️ **${req.t.name}**'s channels archived`;
        return { ok: "Channels archived: everyone can still read them, nobody but staff can post." };
    }));
    tournament.post("/finish/delete-channels", overviewBack, action(async req => {
        const removed = await deleteTournamentChannels(client, req.t);
        req.logText = `🗑️ **${req.t.name}**'s Discord channels deleted`;
        return { ok: `Deleted ${removed} channel${removed === 1 ? "" : "s"}. Everything is still here on the panel and can be reinstated.` };
    }));
    tournament.post("/finish/reinstate", overviewBack, action(async req => {
        const result = await reinstateOnDiscord(client, req.t);
        req.logText = `♻️ **${req.t.name}** reinstated on Discord`;
        return { ok: `Reinstated on Discord: ${result.created} channel${result.created === 1 ? "" : "s"} created${result.posted.length ? `, posted ${result.posted.join(", ")}` : ""}.` };
    }));

    tournament.post("/checkin-settings", (req, res, next) => { req.backPath = "/settings"; next(); }, action(async req => {
        await setCheckInSettings(req.t, { enabled: req.body.enabled === "1", openHours: req.body.open_hours, windowHours: req.body.window_hours, replaceMinutes: req.body.replace_minutes });
        return { ok: "Check-in settings saved." };
    }));
    tournament.post("/teams/:teamId/vip", action(async req => {
        const team = await requireTeam(req.t.id, req.params.teamId);
        const vip = req.body.vip === "1";
        await setVip(req.t, team.id, vip);
        log(req, `⭐ VIP ${vip ? "given to" : "removed from"} **${team.name}** in **${req.t.name}**`);
        return { ok: vip ? `${team.name} is VIP: it skips the waitlist.` : `VIP removed from ${team.name}.` };
    }));
    tournament.post("/teams/:teamId/captain", action(async req => {
        const team = await requireTeam(req.t.id, req.params.teamId);
        const member = await findMember(req.guild, req.body.captain);
        if (!member) throw new TournamentError("Enter the new captain's Discord username or ID.");
        if (member.user.bot) throw new TournamentError("A bot can't be the captain.");
        try {
            await changeCaptain(req.t, team.id, member.id);
        } catch (error) {
            if (error instanceof TournamentError) throw new TournamentError(await withNames(req.guild, error.message));
            throw error;
        }
        log(req, `👑 Captain of **${team.name}** in **${req.t.name}** changed from <@${team.captain_discord_id}> to <@${member.id}>`);
        return { ok: `@${member.displayName} is now the captain of ${team.name}.` };
    }));
    tournament.get("/teams/new", (req, res) => {
        res.send(views.addTeamPage({ ctx: req.ctx, t: req.t }));
    });
    tournament.post("/teams/new", action(async req => {
        const body = req.body;
        const captain = await findMember(req.guild, body.captain);
        if (!captain) throw new TournamentError("Enter the captain's Discord username or ID.");
        if (captain.user.bot) throw new TournamentError("A bot can't be the captain.");
        const players = [];
        for (let i = 1; i <= req.t.max_players; i++) {
            const ign = String(body[`ign_${i}`] ?? "").trim();
            const gameId = String(body[`game_${i}`] ?? "").trim();
            const who = String(body[`discord_${i}`] ?? "").trim();
            if (!ign && !gameId && !who) continue;
            const member = who ? await findMember(req.guild, who) : null;
            players.push({ ign, gameId, discordId: member?.id ?? null });
        }
        const roster = { name: String(body.name ?? ""), tag: String(body.tag ?? ""), logoUrl: String(body.logo_url ?? ""), captainId: captain.id, players };
        const vip = body.vip === "1";
        const result = await adminRegisterTeam(req.t, roster, req.user.id, { vip });
        if (!result.ok) throw new TournamentError(await withNames(req.guild, result.problems.join(" ")));
        const { team } = result;
        log(req, `➕ **${team.name}** registered for **${req.t.name}** with captain <@${captain.id}>${vip ? " as VIP" : ""}`);
        return {
            redirect: `${req.baseUrl}/teams?tab=${team.status}&team=${team.id}`,
            ok: team.status === "accepted" ? `${team.name} is registered and accepted.` : `${team.name} is registered. The tournament is full, so it's on the waitlist${vip ? " (first in line as VIP)" : ""}.`,
        };
    }));

    tournament.post("/requests/:requestId", action(async req => {
        const approve = req.body.action === "approve";
        const team = await reviewRosterRequest(req.t, req.params.requestId, approve, req.user.id);
        log(req, `✏️ Roster change for **${team.name}** ${approve ? "approved" : "denied"}`);
        return { ok: `Roster change ${approve ? "approved" : "denied"}.` };
    }));

    // ---------- draw, stages, results ----------

    tournament.get("/draw", async (req, res) => {
        const [preview, stages, teams, rounds, offer] = await Promise.all([
            previewDraw(req.t), getStructure(req.t.id), listTeams(req.t.id), Picks.listRounds(req.t.id), Picks.firstStageOffer(req.t),
        ]);
        const teamNames = new Map(teams.map(team => [team.id, `${team.name} [${team.tag}]`]));
        const roundViews = new Map();
        for (const round of rounds.filter(r => ["open", "closed"].includes(r.status))) roundViews.set(round.stage_order, await Picks.getRoundView(req.t, round));
        res.send(views.drawPage({ ctx: req.ctx, t: req.t, preview, stages, teamNames, rounds, roundViews, offer }));
    });

    tournament.post("/draw", (req, res, next) => { req.backPath = "/draw"; next(); }, action(async req => {
        const redraw = req.t.status === "in_progress";
        const { waitlisted } = await drawGroups(req.t);
        log(req, `🎲 Groups ${redraw ? "redrawn" : "drawn"} for **${req.t.name}**`);
        const extra = waitlisted ? ` ${waitlisted} team${waitlisted === 1 ? "" : "s"} went to the waitlist (no room on their days, or no days picked).` : "";
        return { ok: `${redraw ? "Groups redrawn." : "Groups drawn. The tournament has started."}${extra}` };
    }));

    // ---------- day picks ----------

    tournament.get("/picks/:roundId", async (req, res, next) => {
        try {
            const round = await Picks.requireRound(req.t, req.params.roundId);
            const view = await Picks.getRoundView(req.t, round);
            const names = await memberNames(req.guild, [...view.picked.map(p => p.team.captain_discord_id), ...view.missing.map(team => team.captain_discord_id)]);
            let projection = null;
            if (["open", "closed"].includes(round.status)) {
                if (round.stage_order === 1) {
                    const preview = await previewDraw(req.t);
                    if (preview.picks) projection = { groups: preview.picks.groups, out: [...preview.picks.waitlist, ...preview.picks.noPick], movedIn: [], firstStage: true };
                } else {
                    const stage = (await getStructure(req.t.id)).find(s => s.stage_order === round.stage_order);
                    const p = stage ? await previewStageDraw(req.t, stage.id) : null;
                    if (p) projection = { groups: p.groups, out: p.lost, movedIn: p.movedIn, firstStage: false, stageId: stage.id };
                }
            }
            const teamNames = new Map((await listTeams(req.t.id)).map(team => [team.id, team.name]));
            res.send(views.picksPage({ ctx: req.ctx, t: req.t, view, names, projection, teamNames }));
        } catch (error) {
            if (error instanceof TournamentError) return next();
            next(error);
        }
    });

    tournament.post("/picks", (req, res, next) => { req.backPath = "/draw"; next(); }, action(async req => {
        const round = await Picks.openFirstStagePicks(req.t);
        log(req, `📅 Day picks for **${req.t.name}** · ${round.stage_name} sent (${round.group_count} groups)`);
        return { redirect: `${req.baseUrl}/picks/${round.id}`, ok: `Day picks sent for ${round.group_count} groups. Captains can pick now.` };
    }));

    tournament.post("/picks/:roundId/:op", action(async req => {
        const round = await Picks.requireRound(req.t, req.params.roundId);
        const op = req.params.op;
        if (op === "close" || op === "open") {
            await Picks.setRoundOpen(req.t, round.id, op === "open");
            log(req, `📅 Day picks for **${req.t.name}** · ${round.stage_name} ${op === "open" ? "reopened" : "closed"}`);
            return { ok: op === "open" ? "Picks reopened." : "Picks closed. Captains can't change them now." };
        }
        if (op === "repost") {
            if (!["open", "closed"].includes(round.status)) throw new TournamentError("These picks are finished.");
            if (!(await postPickMessage(client, req.t.id, req.guild.id, round.id))) throw new TournamentError("Set an announcements or sign-up channel first.");
            return { ok: "Day picks message posted again." };
        }
        if (op !== "remind") throw new TournamentError("Unknown action.");
        const { sent, missing } = await remindMissing(client, req.t, round);
        log(req, `📅 Reminded ${sent} captain${sent === 1 ? "" : "s"} to pick days for **${req.t.name}** · ${round.stage_name}`);
        return { ok: missing ? `Reminded ${sent} of ${missing} captains who haven't picked.` : "Every team has picked." };
    }));

    tournament.post("/stages/:stageId/draw", (req, res, next) => { req.backPath = "/draw"; next(); }, action(async req => {
        const stage = await drawStage(req.t, req.params.stageId);
        const changes = stage.lost.length ? ` ${stage.lost.length} qualifier${stage.lost.length === 1 ? "" : "s"} had no room on their days; ${stage.movedIn.length} next-best team${stage.movedIn.length === 1 ? "" : "s"} moved up.` : "";
        log(req, `🎲 ${stage.name} of **${req.t.name}** drawn`);
        return { redirect: `${req.baseUrl}/stages/${stage.id}`, ok: `${stage.name} drawn.${changes}` };
    }));

    tournament.get("/stages/:stageId", async (req, res, next) => {
        try {
            const stage = await getStageStandings(req.t, req.params.stageId);
            const revert = revertPlan(req.t, await getStructure(req.t.id), stage.id);
            res.send(views.stagePage({ ctx: req.ctx, t: req.t, stage, templates: await listTemplates(req.guild.id), revert }));
        } catch (error) {
            if (error instanceof TournamentError) return res.status(404).send(views.messagePage("Not found", error.message, { user: req.user }));
            next(error);
        }
    });

    const stageBack = (req, res, next) => { req.backPath = `/stages/${Number(req.params.stageId) || 0}`; next(); };

    // ---------- results sheets ----------

    tournament.post("/announcements", action(async req => {
        const channelId = String(req.body.channel_id ?? "");
        const roleId = String(req.body.role_id ?? "");
        if (channelId && !textChannels(req.guild).some(c => c.id === channelId)) throw new TournamentError("Pick a text channel in this server.");
        if (roleId && roleId !== req.guild.id && !req.guild.roles.cache.has(roleId)) throw new TournamentError("That role doesn't exist.");
        await setChannels(req.t.id, { announce_channel_id: channelId || null, announce_role_id: channelId ? (roleId || null) : null });
        return { ok: channelId ? "Announcements channel saved." : "Scheduled registration won't be announced." };
    }));

    tournament.post("/sheet-template", action(async req => {
        await setTournamentTemplate(req.t, Number(req.body.template_id) || null);
        return { ok: "Default results sheet saved." };
    }));

    tournament.post("/stages/:stageId/sheet-template", (req, res, next) => { req.backPath = `/stages/${Number(req.params.stageId) || 0}`; next(); }, action(async req => {
        await setStageTemplate(req.t, req.params.stageId, Number(req.body.template_id) || null);
        return { ok: "Results sheet for this stage saved." };
    }));

    tournament.post("/teamlist-template", action(async req => {
        await setTeamListTemplate(req.t, Number(req.body.template_id) || null);
        return { ok: "Team list sheet saved." };
    }));

    tournament.get("/stages/:stageId/teamlist.png", async (req, res, next) => {
        try {
            const sheet = await buildTeamList(req.t, req.params.stageId);
            res.setHeader("Content-Type", "image/png");
            res.setHeader("Content-Disposition", `inline; filename="${sheet.filename}"`);
            res.setHeader("Cache-Control", "no-store");
            res.send(sheet.buffer);
        } catch (error) {
            if (error instanceof TournamentError) return res.status(400).send(views.messagePage("Can't make that sheet", error.message, { user: req.user }));
            next(error);
        }
    });

    tournament.post("/stages/:stageId/teamlist/post", stageBack, action(async req => {
        const sheet = await postTeamList(client, req.t, req.params.stageId, req.body.target === "results" ? "results" : "announce", req.user.id);
        const extra = sheet.teams.length > sheet.slots ? ` Only the first ${sheet.slots} of ${sheet.teams.length} teams fit on the template.` : "";
        return { ok: `Team list posted.${extra}` };
    }));

    tournament.get("/groups/:groupId/sheet.png", async (req, res, next) => {
        try {
            const kind = req.query.kind === "game" ? "game" : "overall";
            const sheet = await buildSheet(req.t, req.params.groupId, kind, req.query.game);
            res.setHeader("Content-Type", "image/png");
            res.setHeader("Content-Disposition", `inline; filename="${sheet.filename}"`);
            res.setHeader("Cache-Control", "no-store");
            res.send(sheet.buffer);
        } catch (error) {
            if (error instanceof TournamentError) return res.status(400).send(views.messagePage("Can't make that sheet", error.message, { user: req.user }));
            next(error);
        }
    });

    tournament.post("/groups/:groupId/sheets/post", action(async req => {
        const target = req.body.target === "group" ? "group" : "results";
        const count = await postSheets(client, req.t, req.params.groupId, String(req.body.which ?? "all"), target, req.user.id);
        return { ok: `Posted ${count} sheet${count === 1 ? "" : "s"}.` };
    }));

    // ---------- room info ----------

    tournament.get("/stages/:stageId/room", async (req, res) => {
        const stage = (await getStructure(req.t.id)).find(s => s.id === Number(req.params.stageId));
        if (!stage) return res.status(404).send(views.messagePage("Not found", "Stage not found.", { user: req.user }));
        res.send(views.roomPage({ ctx: req.ctx, t: req.t, stage, maps: MAPS, groupId: Number(req.query.group) || null }));
    });

    tournament.post("/stages/:stageId/room", (req, res, next) => { req.backPath = `/stages/${Number(req.params.stageId) || 0}/room`; next(); }, action(async req => {
        let startsAt = null;
        try {
            startsAt = fromInput(req.body.starts_at);
        } catch (error) {
            throw new TournamentError(error.message);
        }
        const label = await postRoomInfo(client, req.t, req.params.stageId, {
            groupId: req.body.group_id, game: req.body.game, roomId: req.body.room_id, password: req.body.password,
            map: req.body.map, startsAt, note: req.body.note,
        }, req.user.id);
        return { ok: `Room details sent to ${label}.` };
    }));

    // ---------- test mode ----------

    const activeStage = async t => (await getStructure(t.id)).find(s => s.status === "active") ?? null;

    tournament.get("/test", async (req, res) => {
        if (!req.t.test_mode) return res.redirect(req.baseUrl);
        const active = await activeStage(req.t);
        const bots = (await listTeams(req.t.id)).filter(team => team.is_bot && team.status !== "withdrawn").length;
        res.send(views.testToolsPage({ ctx: req.ctx, t: req.t, counts: req.counts, active, checkin: active?.checkin_status, bots }));
    });

    tournament.post("/test/bots", action(async req => {
        const { accepted, waitlisted } = await addBotTeams(req.t, req.body.count);
        log(req, `🧪 ${accepted + waitlisted} bot teams added to **${req.t.name}**`);
        return { ok: `Added ${accepted} accepted and ${waitlisted} waitlisted bot teams.` };
    }));

    tournament.post("/test/bot-rate", action(async req => {
        await setBotCheckInPercent(req.t, req.body.percent);
        return { ok: `Bot teams now check in ${Number(req.body.percent)}% of the time.` };
    }));

    tournament.post("/test/bots/remove", action(async req => {
        const n = await removeBotTeams(req.t);
        return { ok: `Removed ${n} bot teams.` };
    }));

    tournament.post("/test/checkin", action(async req => {
        const active = await activeStage(req.t);
        if (!active) throw new TournamentError("Draw the groups first.");
        const { checkedIn, stillWaiting } = await botsCheckIn(req.t, active.id, req.body.percent);
        return { ok: `${checkedIn} bot teams checked in; ${stillWaiting} still waiting.` };
    }));

    tournament.post("/test/miss", action(async req => {
        const active = await activeStage(req.t);
        if (!active) throw new TournamentError("Draw the groups first.");
        const n = await botsMissCheckIn(req.t, active.id);
        return { ok: n ? `${n} bot teams missed their deadline; they'll be removed and replaced within 30 seconds.` : "No bot team is waiting to check in." };
    }));

    tournament.post("/test/results", action(async req => {
        const active = await activeStage(req.t);
        if (!active) throw new TournamentError("Draw the groups first.");
        const games = await fillRandomResults(req.t, active.id);
        return { ok: games ? `Filled ${games} game${games === 1 ? "" : "s"} with random results.` : "Every game already has results." };
    }));

    // ---------- check-in ----------

    tournament.get("/stages/:stageId/checkin", async (req, res, next) => {
        try {
            const state = await getCheckInState(req.t, req.params.stageId);
            res.send(views.checkinPage({ ctx: req.ctx, t: req.t, state, plan: await checkInPlan(req.t, state.stage), queue: await replacementQueue(req.t, 5) }));
        } catch (error) {
            if (error instanceof TournamentError) return res.status(404).send(views.messagePage("Not found", error.message, { user: req.user }));
            next(error);
        }
    });

    const checkinBack = (req, res, next) => { req.backPath = `/stages/${Number(req.params.stageId) || 0}/checkin`; next(); };
    const deadlineFrom = value => {
        try {
            return fromInput(value);
        } catch (error) {
            throw new TournamentError(error.message);
        }
    };

    tournament.post("/stages/:stageId/checkin/open", checkinBack, action(async req => {
        const groupIds = [req.body.group_ids ?? []].flat().flatMap(v => String(v).split(",")).map(Number).filter(Boolean);
        if (!groupIds.length) throw new TournamentError("Pick at least one group.");
        const sendAt = req.body.send_at ? deadlineFrom(req.body.send_at) : null;
        const result = await openCheckIn(req.t, req.params.stageId, {
            text: req.body.text, deadline: deadlineFrom(req.body.deadline), groupIds, sendAt,
            replacementMinutes: req.body.replacement_minutes || req.t.checkin_replace_minutes || 60, auto: req.body.auto === "1",
        });
        log(req, result.scheduled ? `📋 Check-in for **${req.t.name}** scheduled` : `📋 Check-in sent for **${req.t.name}**`);
        return { ok: result.scheduled ? "Check-in scheduled. It's sent by itself at that time." : `Check-in sent to ${result.groups} group${result.groups === 1 ? "" : "s"}.` };
    }));

    tournament.post("/stages/:stageId/checkin/extend", checkinBack, action(async req => {
        await extendCheckIn(req.t, req.params.stageId, deadlineFrom(req.body.deadline));
        log(req, `⏰ Check-in deadline for **${req.t.name}** changed`);
        return { ok: "Deadline changed." };
    }));

    tournament.post("/stages/:stageId/checkin/auto", checkinBack, action(async req => {
        await setCheckInAuto(req.t, req.params.stageId, req.body.auto === "1");
        return { ok: req.body.auto === "1" ? "Automatic removal is on." : "Automatic removal is off: nobody is removed until you do it." };
    }));

    tournament.post("/stages/:stageId/checkin/close", checkinBack, action(async req => {
        await closeCheckIn(req.t, req.params.stageId);
        log(req, `📋 Check-in for **${req.t.name}** closed by hand`);
        return { ok: "Check-in closed." };
    }));

    tournament.post("/stages/:stageId/checkin/repost", checkinBack, action(async req => {
        await postCheckInMessages(client, req.t.id, req.guild.id, req.params.stageId);
        return { ok: "Check-in messages reposted." };
    }));

    tournament.post("/stages/:stageId/checkin/run", checkinBack, action(async req => {
        const state = await getCheckInState(req.t, req.params.stageId);
        const late = state.groups.flatMap(g => g.entries).filter(e => e.state === "late");
        let replaced = 0;
        for (const entry of late) {
            const result = await replaceTeam(req.t, req.params.stageId, entry.team.id, { reason: "Missed the check-in.", actorId: req.user.id });
            if (result.replacement) replaced++;
        }
        if (late.length) log(req, `⏱️ ${late.length} team${late.length === 1 ? "" : "s"} removed from **${req.t.name}** for missing check-in, ${replaced} replaced from the waitlist`);
        return { ok: late.length ? `Removed ${late.length} late team${late.length === 1 ? "" : "s"}; ${replaced} replaced from the waitlist.` : "No team has missed its deadline." };
    }));

    tournament.post("/stages/:stageId/checkin/teams/:teamId", checkinBack, action(async req => {
        const team = await requireTeam(req.t.id, req.params.teamId);
        if (req.body.action === "in" || req.body.action === "out") {
            await setCheckedIn(req.t, req.params.stageId, team.id, req.body.action === "in", req.user.id);
            log(req, `✅ **${team.name}** ${req.body.action === "in" ? "checked in" : "check-in undone"} by an admin`);
            return { ok: `${team.name} ${req.body.action === "in" ? "checked in" : "is no longer checked in"}.` };
        }
        if (req.body.action === "replace") {
            const result = await replaceTeam(req.t, req.params.stageId, team.id, { reason: "Removed by an admin.", actorId: req.user.id });
            log(req, `🔁 **${team.name}** removed from **${req.t.name}**${result.replacement ? `; **${result.replacement.name}** moved up from the waitlist` : ""}`);
            return { ok: result.replacement ? `${team.name} removed; ${result.replacement.name} moved up from the waitlist.` : `${team.name} removed. The waitlist is empty.` };
        }
        throw new TournamentError("Unknown action.");
    }));

    tournament.post("/stages/:stageId/spaces", stageBack, action(async req => {
        const problem = spaceProblem(req.guild);
        if (problem && req.body.action !== "delete") throw new TournamentError(problem);
        const stageId = Number(req.params.stageId);
        if (!(await getStructure(req.t.id)).some(s => s.id === stageId)) throw new TournamentError("Stage not found.");
        if (req.body.action === "build") return { ok: await buildStageSpaces(client, req.t.id, req.guild.id, stageId) };
        if (req.body.action === "sync") return { ok: await syncStageRoles(client, req.t.id, req.guild.id, stageId) };
        if (req.body.action === "delete") {
            log(req, `🗂️ Group roles and channels for **${req.t.name}** deleted by hand`);
            return { ok: await deleteStageSpaces(client, req.t.id, req.guild.id, stageId) };
        }
        throw new TournamentError("Unknown action.");
    }));

    tournament.post("/stages/:stageId/games", stageBack, action(async req => {
        await setStageGames(req.t, req.params.stageId, req.body.games);
        return { ok: `This stage now has ${Number(req.body.games)} games.` };
    }));

    tournament.post("/stages/:stageId/visibility", stageBack, action(async req => {
        await setVisibility(req.t, req.params.stageId, req.body.visibility);
        log(req, `📊 Results visibility for **${req.t.name}** set to ${VISIBILITY_LABELS[req.body.visibility]}`);
        return { ok: `Visibility set to ${VISIBILITY_LABELS[req.body.visibility]}.` };
    }));

    tournament.post("/stages/:stageId/advance", stageBack, action(async req => {
        const next = await advanceStage(req.t, req.params.stageId);
        log(req, next ? `➡️ **${req.t.name}** advanced to ${next.name}${next.awaitingPicks ? " (day picks open)" : ""}` : `🏁 **${req.t.name}** completed`);
        if (next?.awaitingPicks) {
            const round = await Picks.roundForStage(req.t.id, next.stage_order);
            return { redirect: `${req.baseUrl}/picks/${round.id}`, ok: `Stage finished. Day picks for ${next.name} are open: draw it when the captains have picked.` };
        }
        return next
            ? { redirect: `${req.baseUrl}/stages/${next.id}`, ok: `${next.name} drawn.` }
            : { redirect: `${req.baseUrl}/draw`, ok: "Tournament completed." };
    }));

    // Undo "Finish stage & advance" (or reopen the finals of a finished tournament).
    tournament.post("/stages/:stageId/revert", stageBack, action(async req => {
        const running = await revertStage(req.t, req.params.stageId);
        log(req, running.kind === "reopen"
            ? `⏪ **${req.t.name}** reopened: ${running.name} is running again`
            : `⏪ **${req.t.name}** reverted to ${running.name} (${running.removed.name} cleared)`);
        return {
            redirect: `${req.baseUrl}/stages/${running.id}`,
            ok: running.kind === "reopen" ? `${running.name} is running again. Its group channels are being rebuilt.` : `Back to ${running.name}: its results are as they were and its group channels are being rebuilt.`,
        };
    }));

    // ---------- penalties ----------

    tournament.post("/groups/:groupId/penalties", (req, res, next) => { req.backPath = `/groups/${Number(req.params.groupId) || 0}`; next(); }, action(async req => {
        const p = await addPenalty(req.t, req.params.groupId, {
            teamId: req.body.team_id, kind: req.body.kind, points: req.body.points, game: req.body.game, reason: req.body.reason,
        }, req.user.id);
        const team = await getTeam(req.t.id, p.teamId);
        log(req, `🟥 Penalty for **${team?.name ?? "a team"}** in ${req.t.name}: ${penaltyLabel(p)} (${p.reason})`);
        return { ok: `Penalty added: ${team?.name ?? "team"}, ${penaltyLabel(p)}.` };
    }));

    tournament.post("/penalties/:id/delete", action(async req => {
        const p = await removePenalty(req.t, req.params.id);
        const team = await getTeam(req.t.id, p.team_id);
        log(req, `🟩 Penalty removed from **${team?.name ?? "a team"}** in ${req.t.name}: ${penaltyLabel(p)} (${p.reason})`);
        return { ok: "Penalty removed." };
    }));

    tournament.get("/groups/:groupId", async (req, res, next) => {
        try {
            const detail = await getGroupDetail(req.t, req.params.groupId);
            res.send(views.groupPage({ ctx: req.ctx, t: req.t, detail }));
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
