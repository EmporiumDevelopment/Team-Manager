import {
    ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, MessageFlags, ModalBuilder,
    StringSelectMenuBuilder, TextInputBuilder, TextInputStyle, UserSelectMenuBuilder, LabelBuilder, FileUploadBuilder,
} from "discord.js";
import { MAX_LOGO_BYTES, logoUrl, saveLogo } from "../services/tournament/logos.js";
import { getTournament } from "../services/tournament/tournaments.js";
import {
    EDITABLE_STATUSES, findLastDeniedTeam, findTeamForUser, registerTeam, removeTeam, submitRosterEdit, teamToRoster, TEAM_STATUS_LABELS,
} from "../services/tournament/teams.js";
import { BLOCKED_MESSAGE, isApplicationBlocked } from "../services/tournament/bans.js";
import { ignHasTag, LIMITS } from "../services/tournament/rules.js";
import { TournamentError } from "../services/tournament/db.js";
import { sendTournamentLog } from "./log.js";
import { SIGNUP_PREFIX } from "./discord.js";
import { cancelTransfer, pendingForTeam, pendingForUser, requestTransfer } from "../services/tournament/captainTransfer.js";
import { sendTransferRequest, transferRequestPayload } from "./captainTransfer.js";
import { takeNotices } from "../services/tournament/notices.js";

// Captain-facing sign-up wizard, opened from the tournament's sign-up message.
//
// "Register team" opens a private draft: team details (name, tag, logo link) and up to
// max_players players are added through pop-up forms, the captain is picked from the
// server's members, and Submit runs the automatic checks. "My team" shows the team's
// status and lets the captain edit the roster (same wizard), withdraw, or hand the team
// to someone else (Transfer captain: they have to accept, see captainTransfer.js).
//
// Drafts are kept in memory per server + user + tournament for 2 hours, so closing the
// draft by accident doesn't lose it; a bot restart does.
//
// Custom IDs: "tsign:<action>:<tournamentId>" for buttons/menus and
// "tsignm:<form>:<tournamentId>[:<playerIndex>]" for the pop-up forms.

const MODAL_PREFIX = "tsignm";
const DRAFT_TTL_MS = 2 * 60 * 60 * 1000;
const COLOUR = 0x9D00FF;
const drafts = new Map();

export function isTournamentInteraction(customId) {
    return customId.startsWith(`${SIGNUP_PREFIX}:`) || customId.startsWith(`${MODAL_PREFIX}:`);
}

const draftKey = (interaction, tournamentId) => `${interaction.guildId}:${interaction.user.id}:${tournamentId}`;

function getDraft(interaction, tournamentId) {
    const key = draftKey(interaction, tournamentId);
    const draft = drafts.get(key);
    if (draft && Date.now() - draft.updatedAt > DRAFT_TTL_MS) {
        drafts.delete(key);
        return null;
    }
    return draft ?? null;
}

function saveDraft(interaction, tournamentId, draft) {
    draft.updatedAt = Date.now();
    drafts.set(draftKey(interaction, tournamentId), draft);
    for (const [key, d] of drafts) if (Date.now() - d.updatedAt > DRAFT_TTL_MS) drafts.delete(key);
}

// ---------- views ----------

function draftView(t, draft) {
    const r = draft.roster;
    const lines = [];
    if (draft.notice) lines.push(draft.notice, "");
    lines.push(
        `**Team:** ${r.name ? `${r.name} [${r.tag}]` : "*not set — press Team details*"}`,
        `**Captain:** <@${r.captainId}>${draft.mode === "edit" ? " · *to change it, use **Transfer captain** under My team*" : ""}`,
        `**Logo:** ${r.logoUrl ? `[link](${r.logoUrl})` : "none"}`,
        "",
        `**Players (${r.players.length}/${t.max_players})** — first ${t.min_players} start, the rest are subs`,
    );
    if (!r.players.length) lines.push("*No players yet — press Add player.*");
    r.players.forEach((p, i) => {
        const tagged = r.tag && ignHasTag(p.ign, r.tag) ? "🏷️" : "▫️";
        lines.push(`\`${i + 1}.\` ${tagged} **${p.ign}** · ID ${p.gameId}${p.discordId ? ` · <@${p.discordId}>` : ""}`);
    });
    const taggedCount = r.players.filter(p => r.tag && ignHasTag(p.ign, r.tag)).length;
    lines.push("", `🏷️ ${taggedCount}/${t.min_tagged_players} required players have the tag in their name.`);

    const editing = draft.mode === "edit";
    const embed = new EmbedBuilder()
        .setColor(COLOUR)
        .setTitle(editing ? `Edit roster · ${t.name}` : `Register for ${t.name}`)
        .setDescription(lines.join("\n").slice(0, 4000))
        .setFooter({
            text: editing && t.status !== "registration"
                ? "Changes are sent to the admins for approval."
                : "All players need account level 30+, no emulator and no bans. An admin verifies every team after you submit.",
        });
    if (r.logoUrl) embed.setThumbnail(r.logoUrl);

    const id = t.id;
    const buttons = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`${SIGNUP_PREFIX}:details:${id}`).setLabel("Team details").setEmoji("✏️").setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(`${SIGNUP_PREFIX}:add:${id}`).setLabel("Add player").setEmoji("➕").setStyle(ButtonStyle.Primary)
            .setDisabled(r.players.length >= t.max_players),
        new ButtonBuilder().setCustomId(`${SIGNUP_PREFIX}:submit:${id}`).setLabel(editing ? "Submit changes" : "Submit").setEmoji("✅").setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`${SIGNUP_PREFIX}:cancel:${id}`).setLabel("Discard").setStyle(ButtonStyle.Danger),
    );
    const captain = new ActionRowBuilder().addComponents(
        new UserSelectMenuBuilder().setCustomId(`${SIGNUP_PREFIX}:captain:${id}`).setPlaceholder("Captain").setDefaultUsers([r.captainId]),
    );
    // Once a team exists the captain only changes through a transfer the new captain accepts.
    const rows = editing ? [buttons] : [buttons, captain];
    if (r.players.length || r.logoUrl) {
        const options = r.players.flatMap((p, i) => [
            { label: `Edit player ${i + 1}: ${p.ign}`.slice(0, 100), value: `edit:${i}`, emoji: "✏️" },
            { label: `Remove player ${i + 1}: ${p.ign}`.slice(0, 100), value: `remove:${i}`, emoji: "🗑️" },
        ]);
        if (r.logoUrl) options.push({ label: "Remove logo", value: "logo:0", emoji: "🖼️" });
        rows.push(new ActionRowBuilder().addComponents(
            new StringSelectMenuBuilder().setCustomId(`${SIGNUP_PREFIX}:player:${id}`).setPlaceholder("Edit or remove a player…").addOptions(options),
        ));
    }
    return { content: "", embeds: [embed], components: rows };
}

function teamView(t, team, { pending = null, viewerId = null } = {}) {
    const lines = [
        `**Status:** ${TEAM_STATUS_LABELS[team.status]}${team.vip ? " · ⭐ VIP" : ""}`,
        `**Captain:** <@${team.captain_discord_id}>`,
        ...(pending ? [`⏳ Waiting for <@${pending.to_id}> to accept being captain.`] : []),
        "",
        ...team.players.map((p, i) => `\`${i + 1}.\` **${p.ign}** · ID ${p.game_id}${p.discord_id ? ` · <@${p.discord_id}>` : ""}`),
    ];
    if (team.status === "pending") lines.push("", "An admin still needs to verify your team.");
    const embed = new EmbedBuilder().setColor(COLOUR).setTitle(`${team.name} [${team.tag}] · ${t.name}`).setDescription(lines.join("\n"));
    if (team.logo_url) embed.setThumbnail(team.logo_url);
    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`${SIGNUP_PREFIX}:edit:${t.id}`).setLabel("Edit roster").setEmoji("✏️").setStyle(ButtonStyle.Primary)
            .setDisabled(!EDITABLE_STATUSES.includes(t.status)),
        new ButtonBuilder().setCustomId(`${SIGNUP_PREFIX}:withdraw:${t.id}`).setLabel("Withdraw team").setStyle(ButtonStyle.Danger)
            .setDisabled(!["registration", "closed"].includes(t.status)),
    );
    if (viewerId === team.captain_discord_id) {
        row.addComponents(pending
            ? new ButtonBuilder().setCustomId(`${SIGNUP_PREFIX}:transfercancel:${t.id}`).setLabel("Cancel captain request").setStyle(ButtonStyle.Secondary)
            : new ButtonBuilder().setCustomId(`${SIGNUP_PREFIX}:transfer:${t.id}`).setLabel("Transfer captain").setEmoji("👑").setStyle(ButtonStyle.Secondary)
                .setDisabled(!EDITABLE_STATUSES.includes(t.status)));
    }
    return { content: "", embeds: [embed], components: [row] };
}

const done = text => ({ content: text, embeds: [], components: [] });

// Buttons on the public sign-up message open a new private reply; buttons inside a
// private reply update it in place.
function show(interaction, payload) {
    if (interaction.message?.flags?.has(MessageFlags.Ephemeral)) return interaction.update(payload);
    return interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
}

// ---------- forms ----------

function input(id, label, { value, required = true, max, placeholder } = {}) {
    const field = new TextInputBuilder().setCustomId(id).setLabel(label).setStyle(TextInputStyle.Short).setRequired(required);
    if (max) field.setMaxLength(max);
    if (value) field.setValue(String(value).slice(0, max ?? 4000));
    if (placeholder) field.setPlaceholder(placeholder);
    return new ActionRowBuilder().addComponents(field);
}

function labelledInput(id, label, { value, max, description } = {}) {
    const field = new TextInputBuilder().setCustomId(id).setStyle(TextInputStyle.Short).setRequired(true);
    if (max) field.setMaxLength(max);
    if (value) field.setValue(String(value).slice(0, max ?? 4000));
    const wrapper = new LabelBuilder().setLabel(label).setTextInputComponent(field);
    if (description) wrapper.setDescription(description);
    return wrapper;
}

// Name, tag and an optional logo upload. A form can't show a file already uploaded, so
// leaving the logo empty keeps the current one.
function detailsModal(t, roster) {
    const logo = new LabelBuilder()
        .setLabel(roster.logoUrl ? "New logo (optional)" : "Logo (optional)")
        .setDescription(`PNG, JPG, WebP or GIF, up to 1 MB.${roster.logoUrl ? " Leave empty to keep the current logo." : ""}`)
        .setFileUploadComponent(new FileUploadBuilder().setCustomId("logo").setRequired(false).setMinValues(0).setMaxValues(1));
    return new ModalBuilder().setCustomId(`${MODAL_PREFIX}:details:${t.id}`).setTitle("Team details").addLabelComponents(
        labelledInput("name", "Team name", { value: roster.name, max: LIMITS.teamName }),
        labelledInput("tag", "Team tag", { value: roster.tag, max: LIMITS.tag, description: "As it appears in your players' in-game names" }),
        logo,
    );
}

// Downloads the uploaded logo (if any), checks it and stores it. Returns the new URL,
// null when nothing was uploaded, or throws a TournamentError with the reason.
async function storeUploadedLogo(interaction) {
    const files = interaction.fields.getUploadedFiles("logo");
    const file = files?.first();
    if (!file) return null;
    if (!logoUrl("x")) throw new TournamentError("Logo uploads need the web panel to be running (PANEL_URL isn't set).");
    if (file.size > MAX_LOGO_BYTES) throw new TournamentError("The logo must be 1 MB or smaller.");
    const response = await fetch(file.url, { signal: AbortSignal.timeout(15000) }).catch(() => null);
    if (!response?.ok) throw new TournamentError("Couldn't download that file from Discord. Try again.");
    const id = await saveLogo(interaction.guildId, interaction.user.id, Buffer.from(await response.arrayBuffer()));
    return logoUrl(id);
}

function playerModal(t, index, player) {
    return new ModalBuilder()
        .setCustomId(`${MODAL_PREFIX}:player:${t.id}:${index ?? "new"}`)
        .setTitle(index === null ? "Add player" : `Edit player ${index + 1}`)
        .addComponents(
            input("ign", "In-game name", { value: player?.ign, max: LIMITS.ign }),
            input("gameId", "PUBG Mobile player ID", { value: player?.gameId, max: 15, placeholder: "e.g. 5123456789" }),
            input("discord", "Discord username or user ID (optional)", { value: player?.discordId, required: false, max: 40 }),
        );
}

// Finds a member of this server from a user ID or username. Players don't have to be in
// the server, so a blank field is fine; a non-blank one must match someone.
async function resolveMember(guild, text) {
    const query = text.trim().replace(/^@/, "");
    if (!query) return { id: null };
    if (/^\d{15,25}$/.test(query)) {
        const member = await guild.members.fetch(query).catch(() => null);
        return member ? { id: member.id } : { error: `No member with ID ${query} is in this server.` };
    }
    const found = await guild.members.search({ query, limit: 10 }).catch(() => null);
    const lower = query.toLowerCase();
    const match = found?.find(m => m.user.username.toLowerCase() === lower || m.displayName.toLowerCase() === lower);
    return match ? { id: match.id } : { error: `Couldn't find "${query}" in this server. Leave it blank if they aren't in the server.` };
}

// ---------- handler ----------

export async function handleTournamentInteraction(interaction) {
    const [prefix, action, tournamentIdText, extra] = interaction.customId.split(":");
    const t = await getTournament(tournamentIdText, interaction.guildId);
    if (!t) return interaction.reply({ content: "This tournament no longer exists.", flags: MessageFlags.Ephemeral });

    try {
        if (prefix === MODAL_PREFIX) return await handleModal(interaction, t, action, extra);
        return await handleComponent(interaction, t, action);
    } catch (error) {
        if (!(error instanceof TournamentError)) throw error;
        const payload = { content: `⚠️ ${error.message}`, flags: MessageFlags.Ephemeral };
        return interaction.replied || interaction.deferred ? interaction.followUp(payload) : interaction.reply(payload);
    }
}

async function handleComponent(interaction, t, action) {
    if (action === "register") {
        if (t.status !== "registration") throw new TournamentError("Registration for this tournament is closed.");
        const team = await findTeamForUser(t.id, interaction.user.id);
        if (team) throw new TournamentError(`You already have a team in this tournament (**${team.name}**). Use **My team** to edit it.`);
        if (await isApplicationBlocked(null, t.guild_id, interaction.user.id)) throw new TournamentError(BLOCKED_MESSAGE);
        let draft = getDraft(interaction, t.id);
        if (!draft || draft.mode !== "register") {
            // After a denial, start from the denied application so only the problem needs fixing.
            const denied = await findLastDeniedTeam(t.id, interaction.user.id);
            draft = denied
                ? {
                    mode: "register",
                    roster: teamToRoster(denied),
                    notice: `❌ Your last application was denied${denied.status_reason ? `: **${denied.status_reason}**` : "."}\nIt's filled in below — fix it and submit again.`,
                }
                : { mode: "register", roster: { name: "", tag: "", logoUrl: "", captainId: interaction.user.id, players: [] } };
        }
        saveDraft(interaction, t.id, draft);
        return show(interaction, draftView(t, draft));
    }

    if (action === "myteam") {
        // Messages that couldn't be DMed to them (closed DMs) are shown here, once.
        const notices = await takeNotices(t.id, interaction.user.id);
        const missed = notices.length
            ? `📬 **While your DMs were closed:**\n${notices.map(n => `<t:${Math.floor(Number(n.created_at) / 1000)}:R> ${n.text}`).join("\n")}\n\n`
            : "";
        const withMissed = payload => (missed ? { ...payload, content: `${missed}${payload.content ?? ""}`.slice(0, 2000) } : payload);
        const team = await findTeamForUser(t.id, interaction.user.id);
        if (!team) {
            // Someone asked them to take over their team: answer here if the DM didn't arrive.
            const [incoming] = await pendingForUser(t.id, interaction.user.id);
            if (incoming) return show(interaction, withMissed({ content: "", ...transferRequestPayload(t, incoming, incoming.team_name, null) }));
            if (missed) return show(interaction, { content: missed.trim() });
            throw new TournamentError("You don't have a team in this tournament.");
        }
        return show(interaction, withMissed(teamView(t, team, { pending: await pendingForTeam(team.id), viewerId: interaction.user.id })));
    }

    if (action === "transfer" || action === "transferto" || action === "transfercancel") {
        const team = await findTeamForUser(t.id, interaction.user.id);
        if (!team || team.captain_discord_id !== interaction.user.id) throw new TournamentError("Only the team's captain can hand the team over.");
        if (action === "transfer") {
            return show(interaction, {
                content: `Who should take over **${team.name}**? They'll get a request and only become captain once they accept.`,
                embeds: [],
                components: [
                    new ActionRowBuilder().addComponents(new UserSelectMenuBuilder().setCustomId(`${SIGNUP_PREFIX}:transferto:${t.id}`).setPlaceholder("New captain")),
                    new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`${SIGNUP_PREFIX}:myteam:${t.id}`).setLabel("Back").setStyle(ButtonStyle.Secondary)),
                ],
            });
        }
        if (action === "transfercancel") {
            await cancelTransfer(team, interaction.user.id);
            return show(interaction, teamView(t, team, { pending: null, viewerId: interaction.user.id }));
        }
        const user = interaction.users.first();
        if (!user || user.bot) throw new TournamentError("Pick a member (not a bot) to be the captain.");
        const transfer = await requestTransfer(t, team, interaction.user.id, user.id);
        const delivered = await sendTransferRequest(interaction.client, t, transfer, team.name);
        sendTournamentLog(interaction.client, t.guild_id, `👑 <@${interaction.user.id}> asked <@${user.id}> to take over **${team.name}** (${t.name}).`);
        return show(interaction, done(delivered === "dm"
            ? `📨 Sent <@${user.id}> a request to take over **${team.name}**. You stay captain until they accept (within 24 hours).`
            : delivered === "chat" || delivered === "thread"
                ? `📨 <@${user.id}> has DMs closed, so the request was posted for them in ${delivered === "chat" ? "the captain chat" : "a private thread in the registration channel"}. They have 24 hours to accept; you stay captain until then.`
                : `📨 Request created, but <@${user.id}> has DMs closed. They can accept it with **My team** on the sign-up message within 24 hours. You stay captain until then.`));
    }

    if (action === "edit") {
        if (!EDITABLE_STATUSES.includes(t.status)) throw new TournamentError("Rosters can't be changed any more: this tournament is over.");
        const team = await findTeamForUser(t.id, interaction.user.id);
        if (!team) throw new TournamentError("You don't have a team in this tournament.");
        if (await isApplicationBlocked(null, t.guild_id, interaction.user.id)) throw new TournamentError(BLOCKED_MESSAGE);
        const draft = { mode: "edit", teamId: team.id, teamStatus: team.status, roster: teamToRoster(team) };
        saveDraft(interaction, t.id, draft);
        return show(interaction, draftView(t, draft));
    }

    if (action === "withdraw" || action === "withdrawyes") {
        const team = await findTeamForUser(t.id, interaction.user.id);
        if (!team) throw new TournamentError("You don't have a team in this tournament.");
        if (action === "withdraw") {
            return show(interaction, {
                content: `Withdraw **${team.name}** from **${t.name}**? Your slot goes to the next team on the waitlist.`,
                embeds: [],
                components: [new ActionRowBuilder().addComponents(
                    new ButtonBuilder().setCustomId(`${SIGNUP_PREFIX}:withdrawyes:${t.id}`).setLabel("Yes, withdraw").setStyle(ButtonStyle.Danger),
                    new ButtonBuilder().setCustomId(`${SIGNUP_PREFIX}:myteam:${t.id}`).setLabel("Keep my team").setStyle(ButtonStyle.Secondary),
                )],
            });
        }
        await removeTeam(t, team.id, { status: "withdrawn", reason: "Withdrawn by the captain.", actorId: interaction.user.id });
        sendTournamentLog(interaction.client, t.guild_id, `🚪 **${team.name}** withdrew from **${t.name}** (<@${interaction.user.id}>).`);
        return show(interaction, done(`**${team.name}** has been withdrawn from **${t.name}**.`));
    }

    // Everything below works on the private draft.
    const draft = getDraft(interaction, t.id);
    if (!draft) return show(interaction, done("This draft expired. Press **Register team** or **My team** again."));
    draft.notice = null;
    const roster = draft.roster;

    if (action === "details") return interaction.showModal(detailsModal(t, roster));
    if (action === "add") {
        if (roster.players.length >= t.max_players) throw new TournamentError(`A team can have at most ${t.max_players} players.`);
        return interaction.showModal(playerModal(t, null, null));
    }
    if (action === "player") {
        const [kind, indexText] = interaction.values[0].split(":");
        if (kind === "logo") {
            roster.logoUrl = "";
            saveDraft(interaction, t.id, draft);
            return interaction.update(draftView(t, draft));
        }
        const index = Number(indexText);
        if (!roster.players[index]) return interaction.update(draftView(t, draft));
        if (kind === "edit") return interaction.showModal(playerModal(t, index, roster.players[index]));
        roster.players.splice(index, 1);
        saveDraft(interaction, t.id, draft);
        return interaction.update(draftView(t, draft));
    }
    if (action === "captain") {
        const user = interaction.users.first();
        if (user?.bot) draft.notice = "⚠️ A bot can't be the captain.";
        else if (user) roster.captainId = user.id;
        saveDraft(interaction, t.id, draft);
        return interaction.update(draftView(t, draft));
    }
    if (action === "cancel") {
        drafts.delete(draftKey(interaction, t.id));
        return interaction.update(done("Draft discarded."));
    }
    if (action === "submit") return submit(interaction, t, draft);
}

async function handleModal(interaction, t, form, extra) {
    const draft = getDraft(interaction, t.id);
    // Acknowledge straight away: downloading a logo can take a moment.
    if (interaction.isFromMessage()) await interaction.deferUpdate();
    else await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const respond = payload => interaction.editReply(payload);
    if (!draft) return respond(done("This draft expired. Press **Register team** or **My team** again."));
    const field = id => interaction.fields.getTextInputValue(id)?.trim() ?? "";
    const roster = draft.roster;

    if (form === "details") {
        roster.name = field("name");
        roster.tag = field("tag");
        try {
            const uploaded = await storeUploadedLogo(interaction);
            if (uploaded) roster.logoUrl = uploaded;
        } catch (error) {
            if (!(error instanceof TournamentError)) throw error;
            draft.notice = `⚠️ Logo not saved: ${error.message}`;
        }
    } else if (form === "player") {
        const player = { ign: field("ign"), gameId: field("gameId").replace(/\s/g, "") };
        const member = await resolveMember(interaction.guild, field("discord"));
        if (member.error) {
            draft.notice = `⚠️ ${member.error}`;
        } else {
            player.discordId = member.id;
            const index = extra === "new" ? null : Number(extra);
            if (index === null) {
                if (roster.players.length < t.max_players) roster.players.push(player);
            } else if (roster.players[index]) {
                roster.players[index] = player;
            }
        }
    }
    saveDraft(interaction, t.id, draft);
    return respond(draftView(t, draft));
}

async function submit(interaction, t, draft) {
    const fresh = await getTournament(t.id, t.guild_id);
    if (draft.mode === "register") {
        const result = await registerTeam(fresh, draft.roster, interaction.user.id);
        if (!result.ok) {
            draft.notice = `❌ **Not accepted yet — fix these and submit again:**\n${result.problems.map(p => `• ${p}`).join("\n")}`;
            saveDraft(interaction, t.id, draft);
            return interaction.update(draftView(t, draft));
        }
        drafts.delete(draftKey(interaction, t.id));
        sendTournamentLog(interaction.client, t.guild_id, `📝 **${result.team.name}** [${result.team.tag}] registered for **${t.name}** (<@${interaction.user.id}>). Awaiting verification on the panel.`);
        return interaction.update(done(`✅ **${result.team.name}** is registered for **${t.name}**!\nAn admin will verify your team (level 30+, no emulator, no bans). You'll get a DM when it's accepted. Use **My team** to check or edit it.`));
    }

    const team = await findTeamForUser(t.id, interaction.user.id);
    if (!team || team.id !== draft.teamId) throw new TournamentError("You don't have a team in this tournament.");
    const result = await submitRosterEdit(fresh, team, draft.roster, interaction.user.id);
    if (!result.ok) {
        draft.notice = `❌ **Can't save these changes:**\n${result.problems.map(p => `• ${p}`).join("\n")}`;
        saveDraft(interaction, t.id, draft);
        return interaction.update(draftView(t, draft));
    }
    drafts.delete(draftKey(interaction, t.id));
    if (result.applied) {
        sendTournamentLog(interaction.client, t.guild_id, `✏️ **${draft.roster.name}** updated its roster in **${t.name}** (<@${interaction.user.id}>).`);
        const note = team.status === "pending" ? " An admin will verify it." : "";
        return interaction.update(done(`✅ Roster for **${draft.roster.name}** updated.${note}`));
    }
    sendTournamentLog(interaction.client, t.guild_id, `✏️ **${team.name}** requested a roster change in **${t.name}**. Review it on the panel.`);
    return interaction.update(done("📨 Roster change sent to the admins. You'll get a DM once it's approved or denied; until then your current roster stands."));
}
