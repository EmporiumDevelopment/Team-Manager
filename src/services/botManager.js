import { q } from "./tournament/db.js";
import { isDeveloper } from "./panelAccess.js";

// The bot manager role, set per server with /botmanager role. Until a server has a
// master (see panelAccess.js) its members get full panel access; tournament admin
// commands are open to anyone with panel access to the server.

export async function getManagerRoleId(guildId) {
    const rows = await q(null, "SELECT role_id FROM bot_manager_settings WHERE guild_id = ?", [guildId]);
    return rows[0]?.role_id ?? null;
}

export async function setManagerRoleId(guildId, roleId) {
    await q(null, `
        INSERT INTO bot_manager_settings (guild_id, role_id) VALUES (?, ?)
        ON DUPLICATE KEY UPDATE role_id = VALUES(role_id)
    `, [guildId, roleId]);
}

// For slash commands: `member` is the interaction's GuildMember.
export async function isBotManager(member) {
    if (!member?.guild) return false;
    if (isDeveloper(member.id)) return true;
    const [settings] = await q(null, "SELECT role_id, master_id FROM bot_manager_settings WHERE guild_id = ?", [member.guild.id]);
    if (settings?.master_id === member.id) return true;
    const [staff] = await q(null, "SELECT 1 AS yes FROM panel_staff WHERE guild_id = ? AND user_id = ?", [member.guild.id, member.id]);
    if (staff) return true;
    return Boolean(!settings?.master_id && settings?.role_id && member.roles.cache.has(settings.role_id));
}
