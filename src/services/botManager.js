import { q } from "./tournament/db.js";

// The bot manager role: members with it can log in to the web panel and run the
// tournament admin commands. Set per server with /botmanager role.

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
    const roleId = await getManagerRoleId(member.guild.id);
    return Boolean(roleId && member.roles.cache.has(roleId));
}

// For the panel: looks the user up fresh (force) so a removed role takes effect.
// Returns the guilds (id, name, icon) where the user currently holds the manager role.
export async function managedGuildsFor(client, userId) {
    const rows = await q(null, "SELECT guild_id, role_id FROM bot_manager_settings WHERE role_id IS NOT NULL");
    const guilds = [];
    for (const { guild_id: guildId, role_id: roleId } of rows) {
        const guild = client.guilds.cache.get(guildId);
        if (!guild) continue;
        const member = await guild.members.fetch({ user: userId, force: true }).catch(() => null);
        if (member?.roles.cache.has(roleId)) {
            guilds.push({ id: guild.id, name: guild.name, icon: guild.iconURL({ size: 64 }) });
        }
    }
    return guilds;
}
