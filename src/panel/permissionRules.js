import { can } from "../services/panelAccess.js";

// Which permission each panel action (POST) needs, by its path inside a server
// (/g/<guildId>...). The guild router refuses actions a person isn't allowed, and the
// page layout hides the forms for them, both from this one table. Anything not listed
// needs full access, so a new action is safe until it's added here.
//
//   "any"     every panel user (e.g. claiming your own schedule slot)
//   "master"  the server's master or the developer (managing staff)
//   a key of PERMISSIONS in services/panelAccess.js

const RULES = [
    [/^\/staff(\/|$)/, "master"],
    [/^\/settings\/logs$/, "server"],
    [/^\/tournaments$/, "tournaments"],
    [/^\/(blocks|bans)(\/|$)/, "registrations"],
    [/^\/sheets(\/|$)/, "server"],
    [/^\/t\/\d+\/(teams\/(bulk-accept|new)|teams\/\d+\/(review|vip|block|unblock|priority|captain)|requests\/\d+)$/, "registrations"],
    [/^\/t\/\d+\/teams\/\d+\/delete$/, "delete"],
    [/^\/t\/\d+\/calendar\/slots\/\d+\/(claim|release)$/, "any"], // taking someone else off a slot is checked in the route
    [/^\/t\/\d+\/calendar(\/|$)/, "schedule"],
    [/^\/t\/\d+\/support\/\d+\/close$/, "any"], // like the Close button in the ticket
    [/^\/t\/\d+\/(messages\/[a-z]+|signup|announcements)$/, "messages"],
    [/^\/t\/\d+\/delete$/, "delete"],
    [/^\/t\/\d+\/status$/, body => (body?.action === "cancel" ? "delete" : "tournaments")],
    [/^\/t\/\d+\/(settings|channels|visibility|checkin-settings|schedule|captain-role|results-channel|sheet-template|teamlist-template|stages\/\d+\/sheet-template)$/, "tournaments"],
    [/^\/t\/\d+\/(draw|stages\/\d+\/(advance|revert|games|spaces|draw))$/, "stages"],
    [/^\/t\/\d+\/picks(\/\d+\/(close|open|remind|repost))?$/, "stages"],
    [/^\/t\/\d+\/(groups\/\d+\/penalties|penalties\/\d+\/delete)$/, "results"],
    [/^\/t\/\d+\/(prizes|matchday-settings|finish\/(announce|archive|reinstate))$/, "tournaments"],
    [/^\/t\/\d+\/finish\/delete-channels$/, "delete"],
    [/^\/t\/\d+\/(stages\/\d+\/(visibility|teamlist\/post)|groups\/\d+\/sheets\/post)$/, "publish"],
    [/^\/t\/\d+\/stages\/\d+\/(room|checkin)(\/|$)/, "matchday"],
    [/^\/t\/\d+\/groups\/\d+\/results$/, "results"],
    [/^\/t\/\d+\/test(\/|$)/, "tournaments"],
    [/^\/t\/\d+\/vip(\/|$)/, "registrations"],
];

export function permissionFor(path, body) {
    for (const [pattern, permission] of RULES) {
        if (pattern.test(path)) return typeof permission === "function" ? permission(body) : permission;
    }
    return "full";
}

export const isMasterLevel = access => access?.level === "master" || access?.level === "developer";

export function allowed(access, path, body) {
    const permission = permissionFor(path, body);
    if (permission === "any") return Boolean(access);
    if (permission === "master") return isMasterLevel(access);
    if (permission === "full") return Boolean(access?.full);
    return can(access, permission);
}

// Removes the forms (and Staff links) a person can't use from a rendered page, so
// staff only see the buttons they're allowed to press.
export function hideForbidden(html, access) {
    if (!access || isMasterLevel(access)) return html;
    const inServer = url => url.replace(/^\/g\/\d+/, "");
    return html
        .replace(/<form\b[^>]*\baction="(\/g\/\d+[^"]*)"[^>]*>[\s\S]*?<\/form>/g, (form, action) => {
            const hidden = form.match(/name="action" value="([a-z]+)"/);
            return allowed(access, inServer(action.split("?")[0]), { action: hidden?.[1] }) ? form : "";
        })
        .replace(/<a\b[^>]*\bhref="\/g\/\d+\/staff"[^>]*>[\s\S]*?<\/a>/g, "");
}
