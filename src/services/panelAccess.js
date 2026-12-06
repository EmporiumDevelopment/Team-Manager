import { q } from "./tournament/db.js";

// Who can use the web panel, and what they may do there.
//
//   developer  the bot's developer (below): every server, every permission, and can't
//              be removed or changed from Discord or the panel.
//   master     one per server, set with /botmanager master (by the server owner, the
//              developer or the current master). Every permission, and manages staff.
//   staff      added by the master on the panel's Staff page, each with their own
//              permissions (none ticked = view only), or as an admin with all of them.
//   manager    a server with no master yet works as before: members with the bot
//              manager role (/botmanager role) get every permission. Once a master is
//              set, only the master, the developer and listed staff get in.

export const DEVELOPER_IDS = ["361984317930471426"];
export const isDeveloper = userId => DEVELOPER_IDS.includes(String(userId));

export const PERMISSIONS = {
    registrations: "Verify registrations (accept, deny, VIP, roster changes, bans and blocks)",
    results: "Enter results",
    publish: "Publish results (visibility, results sheets, team lists)",
    matchday: "Run match days (check-in, room info)",
    schedule: "Change the schedule (stages, dates, match days and staff slots)",
    stages: "Draw groups and finish stages (games, group channels)",
    messages: "Discord messages (sign-up, rules, information, announcements)",
    tournaments: "Create tournaments, change settings, open and close registration",
    delete: "Cancel and delete tournaments, delete applications",
    server: "Server tools (results sheet templates, log channel)",
};
export const ALL_PERMISSIONS = Object.keys(PERMISSIONS);
const ADMIN = "admin"; // stored instead of the list, so admins also get permissions added later

// Bumped on every access change so cached panel logins re-check straight away.
let version = 0;
export const accessVersion = () => version;
const bump = () => { version++; };

export async function getMasterId(guildId) {
    const [row] = await q(null, "SELECT master_id FROM bot_manager_settings WHERE guild_id = ?", [guildId]);
    return row?.master_id ?? null;
}

export async function setMasterId(guildId, userId) {
    await q(null, `
        INSERT INTO bot_manager_settings (guild_id, master_id) VALUES (?, ?)
        ON DUPLICATE KEY UPDATE master_id = VALUES(master_id)
    `, [guildId, userId]);
    // The master doesn't also need a staff entry.
    await q(null, "DELETE FROM panel_staff WHERE guild_id = ? AND user_id = ?", [guildId, userId]);
    bump();
}

// Who may set the master: the server owner, the developer, or the current master.
export async function canSetMaster(guild, userId) {
    if (isDeveloper(userId) || guild.ownerId === userId) return true;
    return (await getMasterId(guild.id)) === userId;
}

function parsePerms(text) {
    const perms = String(text ?? "").split(",");
    return perms.includes(ADMIN) ? ALL_PERMISSIONS : perms.filter(p => PERMISSIONS[p]);
}

export async function listStaff(guildId) {
    const rows = await q(null, "SELECT * FROM panel_staff WHERE guild_id = ? ORDER BY added_at", [guildId]);
    return rows.map(r => {
        const permissions = parsePerms(r.permissions);
        return { ...r, permissions, admin: permissions.length === ALL_PERMISSIONS.length };
    });
}

export async function saveStaff(guildId, userId, permissions, addedBy) {
    const perms = [...new Set(permissions)].filter(p => PERMISSIONS[p]);
    await q(null, `
        INSERT INTO panel_staff (guild_id, user_id, permissions, added_by, added_at) VALUES (?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE permissions = VALUES(permissions)
    `, [guildId, userId, perms.length === ALL_PERMISSIONS.length ? ADMIN : perms.join(","), addedBy, Date.now()]);
    bump();
}

export async function removeStaff(guildId, userId) {
    await q(null, "DELETE FROM panel_staff WHERE guild_id = ? AND user_id = ?", [guildId, userId]);
    bump();
}

// The Discord role staff get (see tournament/staffRole.js): the one the master picked (or
// null), and the one the bot made.
export async function getStaffRoleIds(guildId) {
    const [row] = await q(null, "SELECT staff_role_id, bot_staff_role_id FROM bot_manager_settings WHERE guild_id = ?", [guildId]);
    return { picked: row?.staff_role_id ?? null, own: row?.bot_staff_role_id ?? null };
}

export async function setStaffRoleId(guildId, roleId) {
    await q(null, `
        INSERT INTO bot_manager_settings (guild_id, staff_role_id) VALUES (?, ?)
        ON DUPLICATE KEY UPDATE staff_role_id = VALUES(staff_role_id)
    `, [guildId, roleId]);
    bump(); // moves the role over, see staffReminders.js
}

export async function setBotStaffRoleId(guildId, roleId) {
    await q(null, `
        INSERT INTO bot_manager_settings (guild_id, bot_staff_role_id) VALUES (?, ?)
        ON DUPLICATE KEY UPDATE bot_staff_role_id = VALUES(bot_staff_role_id)
    `, [guildId, roleId]);
}

const full = level => ({ level, permissions: ALL_PERMISSIONS, full: true });

// Panel access for userId in each server they can use: [{ id, name, icon, access }],
// access = { level, permissions, full }. Looks members up fresh so leaving a server or
// losing the role takes effect.
export async function panelGuildsFor(client, userId) {
    const settings = new Map((await q(null, "SELECT guild_id, role_id, master_id FROM bot_manager_settings")).map(r => [r.guild_id, r]));
    const staff = new Map((await q(null, "SELECT guild_id, permissions FROM panel_staff WHERE user_id = ?", [userId])).map(r => [r.guild_id, r]));
    const developer = isDeveloper(userId);
    const candidates = developer
        ? [...client.guilds.cache.keys()]
        : [...new Set([...settings.keys(), ...staff.keys()])];
    const guilds = [];
    for (const guildId of candidates) {
        const guild = client.guilds.cache.get(guildId);
        if (!guild) continue;
        let access = null;
        if (developer) {
            access = full("developer");
        } else {
            const member = await guild.members.fetch({ user: userId, force: true }).catch(() => null);
            if (!member) continue;
            const s = settings.get(guildId);
            if (s?.master_id === userId) access = full("master");
            else if (staff.has(guildId)) access = { level: "staff", permissions: parsePerms(staff.get(guildId).permissions), full: false };
            else if (!s?.master_id && s?.role_id && member.roles.cache.has(s.role_id)) access = full("manager");
        }
        if (access) guilds.push({ id: guild.id, name: guild.name, icon: guild.iconURL({ size: 64 }), access });
    }
    return guilds;
}

// For Discord buttons: may this server member use a panel permission?
export async function memberCan(member, permission) {
    if (!member?.guild) return false;
    if (isDeveloper(member.id)) return true;
    const [settings] = await q(null, "SELECT role_id, master_id FROM bot_manager_settings WHERE guild_id = ?", [member.guild.id]);
    if (settings?.master_id === member.id) return true;
    const [staff] = await q(null, "SELECT permissions FROM panel_staff WHERE guild_id = ? AND user_id = ?", [member.guild.id, member.id]);
    if (staff) return parsePerms(staff.permissions).includes(permission);
    return Boolean(!settings?.master_id && settings?.role_id && member.roles?.cache?.has(settings.role_id));
}

export function can(access, permission) {
    return Boolean(access?.full || access?.permissions?.includes(permission));
}
