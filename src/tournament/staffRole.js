import { getMasterId, getStaffRoleIds, listStaff, setBotStaffRoleId } from "../services/panelAccess.js";
import { q } from "../services/tournament/db.js";
import { sendTournamentLog } from "./log.js";

// The staff role, tagged when a support ticket opens: one the master picked on the panel's
// Staff page, or "Tournament Staff", which the bot makes. The master and everyone on the
// Staff page get it. Every grant is recorded and the bot only takes the role from people it
// gave it to, so a role that has other members is safe to use.

// The role in use: the picked one, or the bot's own when none is picked (or it was deleted).
export async function findStaffRole(guild) {
    const { picked, own } = await getStaffRoleIds(guild.id);
    return guild.roles.cache.get(picked) ?? guild.roles.cache.get(own) ?? null;
}

async function syncStaffRole(guild) {
    const ids = [await getMasterId(guild.id), ...(await listStaff(guild.id)).map(s => s.user_id)].filter(Boolean);
    let role = await findStaffRole(guild);
    if (!role && ids.length) {
        role = await guild.roles.create({ name: "Tournament Staff", permissions: [], reason: "Tagged when a support ticket opens" });
        await setBotStaffRoleId(guild.id, role.id);
    }
    // One person failing (e.g. the role was moved above the bot's) doesn't stop the rest.
    let failed = null;
    const attempt = fn => fn().catch(error => { failed = error; });
    const fetchMember = id => guild.members.fetch(id).catch(error => {
        if (error?.code === 10007) return null; // left the server
        throw error;
    });

    const grants = await q(null, "SELECT * FROM panel_staff_role_grants WHERE guild_id = ?", [guild.id]);
    for (const grant of grants.filter(g => g.role_id !== role?.id || !ids.includes(g.user_id))) {
        await attempt(async () => {
            const member = guild.roles.cache.has(grant.role_id) ? await fetchMember(grant.user_id) : null;
            if (member?.roles.cache.has(grant.role_id)) await member.roles.remove(grant.role_id, "Staff list or staff role changed");
            await q(null, "DELETE FROM panel_staff_role_grants WHERE guild_id = ? AND user_id = ? AND role_id = ?", [guild.id, grant.user_id, grant.role_id]);
        });
    }
    for (const id of ids) {
        await attempt(async () => {
            const member = await fetchMember(id);
            if (!member || member.roles.cache.has(role.id)) return;
            await member.roles.add(role.id, "On the panel's staff list");
            await q(null, "INSERT IGNORE INTO panel_staff_role_grants (guild_id, user_id, role_id) VALUES (?, ?, ?)", [guild.id, id, role.id]);
        });
    }
    if (failed) throw failed;
}

export async function syncStaffRoles(client) {
    const rows = await q(null, `SELECT guild_id FROM panel_staff UNION SELECT guild_id FROM panel_staff_role_grants
        UNION SELECT guild_id FROM bot_manager_settings WHERE master_id IS NOT NULL`);
    for (const { guild_id: guildId } of rows) {
        const guild = client.guilds.cache.get(guildId);
        if (!guild) continue;
        await syncStaffRole(guild).catch(async error => {
            console.error(`[staff] Couldn't update the staff role in guild ${guildId}:`, error);
            await sendTournamentLog(client, guildId, "⚠️ Couldn't give everyone on the panel's staff list the staff role. Check that the bot has Manage Roles and that its own role is above the staff role.");
        });
    }
}
