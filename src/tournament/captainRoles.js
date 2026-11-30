import { q } from "../services/tournament/db.js";
import { getTournament } from "../services/tournament/tournaments.js";
import { getTeam, listTeams } from "../services/tournament/teams.js";
import { sendTournamentLog } from "./log.js";

// Captain role: given to an accepted team's captain, removed when the team leaves
// the tournament, when the captain changes, and from everyone when the tournament
// completes or is cancelled.
//
// Every grant is recorded (tournament_captain_grants) and the bot only removes the
// role from people it gave it to, so a role that has other members is safe to use.
// A member keeps the role while they still hold a grant for it from another tournament.

const RUNNING = ["registration", "closed", "in_progress"];

// Why the bot can't hand out this role, or null if it can.
export function roleProblem(guild, role) {
    if (!role) return "That role doesn't exist any more.";
    if (role.id === guild.id) return "@everyone can't be the captain role.";
    if (role.managed) return `@${role.name} belongs to an integration and can't be given to people.`;
    if (!guild.members.me?.permissions.has("ManageRoles")) return "The bot needs the Manage Roles permission.";
    if (!role.editable) return `@${role.name} is above the bot's own role. Move the bot's role above it in Server Settings → Roles.`;
    return null;
}

async function grantFor(tournamentId, teamId) {
    const rows = await q(null, "SELECT * FROM tournament_captain_grants WHERE tournament_id = ? AND team_id = ?", [tournamentId, teamId]);
    return rows[0] ?? null;
}

async function removeGrant(client, t, grant, reason) {
    await q(null, "DELETE FROM tournament_captain_grants WHERE tournament_id = ? AND team_id = ?", [grant.tournament_id, grant.team_id]);
    const others = await q(null, "SELECT 1 FROM tournament_captain_grants WHERE discord_id = ? AND role_id = ?", [grant.discord_id, grant.role_id]);
    if (others.length) return; // still a captain in another tournament with this role
    const guild = client.guilds.cache.get(t.guild_id);
    const member = await guild?.members.fetch(grant.discord_id).catch(() => null);
    if (member?.roles.cache.has(grant.role_id)) {
        await member.roles.remove(grant.role_id, reason).catch(error => {
            sendTournamentLog(client, t.guild_id, `⚠️ Couldn't remove the captain role from <@${grant.discord_id}>: ${error.message}`);
        });
    }
}

// Makes one team's role state match its status and captain.
export async function syncTeamCaptainRole(client, tournamentId, guildId, teamId) {
    const t = await getTournament(tournamentId, guildId);
    if (!t) return;
    const team = await getTeam(t.id, teamId);
    const grant = await grantFor(t.id, teamId);
    const shouldHave = Boolean(t.captain_role_id && team?.status === "accepted" && !team.is_bot && RUNNING.includes(t.status));

    if (grant && (!shouldHave || grant.discord_id !== team.captain_discord_id || grant.role_id !== t.captain_role_id)) {
        await removeGrant(client, t, grant, `Tournament "${t.name}": no longer captain of an accepted team`);
    }
    if (!shouldHave || (grant && grant.discord_id === team.captain_discord_id && grant.role_id === t.captain_role_id)) return;

    const guild = client.guilds.cache.get(t.guild_id);
    const role = guild?.roles.cache.get(t.captain_role_id);
    const problem = guild ? roleProblem(guild, role) : "The bot isn't in this server.";
    if (problem) {
        await sendTournamentLog(client, t.guild_id, `⚠️ Couldn't give the captain role to <@${team.captain_discord_id}> (**${team.name}**): ${problem}`);
        return;
    }
    const member = await guild.members.fetch(team.captain_discord_id).catch(() => null);
    if (!member) {
        await sendTournamentLog(client, t.guild_id, `⚠️ Couldn't give the captain role for **${team.name}**: <@${team.captain_discord_id}> isn't in the server.`);
        return;
    }
    try {
        await member.roles.add(role, `Tournament "${t.name}": captain of ${team.name}`);
        await q(null, `
            INSERT INTO tournament_captain_grants (tournament_id, team_id, discord_id, role_id) VALUES (?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE discord_id = VALUES(discord_id), role_id = VALUES(role_id), granted_at = NOW()
        `, [t.id, team.id, member.id, role.id]);
        await sendTournamentLog(client, t.guild_id, `🎖️ <@${member.id}> got <@&${role.id}> as captain of **${team.name}** (${t.name}).`);
    } catch (error) {
        await sendTournamentLog(client, t.guild_id, `⚠️ Couldn't give the captain role to <@${member.id}> (**${team.name}**): ${error.message}`);
    }
}

// Whole tournament: after the role setting changes, or when it completes / is cancelled.
// Takes the captain role back from everyone the bot gave it to for this tournament.
export async function clearCaptainRoles(client, tournamentId, guildId) {
    const t = await getTournament(tournamentId, guildId);
    if (!t) return;
    const grants = await q(null, "SELECT * FROM tournament_captain_grants WHERE tournament_id = ?", [t.id]);
    for (const grant of grants) await removeGrant(client, t, grant, `Tournament "${t.name}" deleted`);
}

export async function syncAllCaptainRoles(client, tournamentId, guildId) {
    const t = await getTournament(tournamentId, guildId);
    if (!t) return;
    const grants = await q(null, "SELECT team_id FROM tournament_captain_grants WHERE tournament_id = ?", [t.id]);
    const teams = RUNNING.includes(t.status) && t.captain_role_id ? (await listTeams(t.id)).filter(team => team.status === "accepted") : [];
    const teamIds = new Set([...grants.map(g => g.team_id), ...teams.map(team => team.id)]);
    for (const teamId of teamIds) {
        await syncTeamCaptainRole(client, t.id, t.guild_id, teamId);
    }
}
