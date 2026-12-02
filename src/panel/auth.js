import crypto from "crypto";
import { q } from "../services/tournament/db.js";
import { accessVersion, panelGuildsFor } from "../services/panelAccess.js";

// Discord login for the web panel. Who gets in, and with what permissions, is decided
// in services/panelAccess.js (developer, server master, staff, bot manager role).
//
// Sessions: a random token in an HttpOnly cookie; the database keeps only its SHA-256.
// Access is re-checked against Discord every RECHECK_MS, so removing someone's role
// locks them out within minutes (or at once: see revokeUserSessions).

const SESSION_COOKIE = "tm_session";
const STATE_COOKIE = "tm_oauth_state";
const SESSION_TTL_HOURS = 12;
const RECHECK_MS = 5 * 60 * 1000;
const guildCache = new Map(); // token hash -> { guilds, checkedAt, version }

const sha256 = text => crypto.createHash("sha256").update(text).digest("hex");

export function parseCookies(header = "") {
    const out = {};
    for (const part of header.split(";")) {
        const i = part.indexOf("=");
        if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    }
    return out;
}

function cookie(name, value, { maxAge, secure }) {
    return [
        `${name}=${encodeURIComponent(value)}`, "Path=/", "HttpOnly", "SameSite=Lax",
        `Max-Age=${maxAge}`, secure ? "Secure" : null,
    ].filter(Boolean).join("; ");
}

export function createAuth({ client, panelUrl, clientId, clientSecret }) {
    const secure = panelUrl.startsWith("https://");
    const redirectUri = `${panelUrl}/auth/callback`;
    const origin = new URL(panelUrl).origin;

    async function loginStart(req, res) {
        const state = crypto.randomBytes(16).toString("hex");
        res.setHeader("Set-Cookie", cookie(STATE_COOKIE, state, { maxAge: 600, secure }));
        const params = new URLSearchParams({
            client_id: clientId, redirect_uri: redirectUri, response_type: "code", scope: "identify", state, prompt: "none",
        });
        res.redirect(`https://discord.com/oauth2/authorize?${params}`);
    }

    // Returns { user } or { error }.
    async function exchange(code) {
        const tokenResponse = await fetch("https://discord.com/api/v10/oauth2/token", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
                grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id: clientId, client_secret: clientSecret,
            }),
            signal: AbortSignal.timeout(10000),
        });
        if (!tokenResponse.ok) {
            // Discord's answer here is an error code like invalid_client / invalid_grant, never a secret.
            const detail = (await tokenResponse.text().catch(() => "")).slice(0, 300);
            console.error(`[panel] Discord token exchange failed (${tokenResponse.status}) for redirect ${redirectUri}: ${detail}`);
            return { error: `Discord rejected the login (${tokenResponse.status}): ${detail || "no details"}` };
        }
        const { access_token: accessToken } = await tokenResponse.json();
        const userResponse = await fetch("https://discord.com/api/v10/users/@me", {
            headers: { Authorization: `Bearer ${accessToken}` },
            signal: AbortSignal.timeout(10000),
        });
        if (!userResponse.ok) {
            console.error(`[panel] Reading the Discord user failed (${userResponse.status}).`);
            return { error: `Couldn't read your Discord account (${userResponse.status}).` };
        }
        return { user: await userResponse.json() };
    }

    // Discord sends the browser back here. Answer at once with a "Logging you in" page
    // (renderLoading); its script posts the code to /auth/finish, which does the slow part.
    async function callback(req, res, renderMessage, renderLoading) {
        const { code, state, error } = req.query;
        if (error) {
            res.append("Set-Cookie", cookie(STATE_COOKIE, "", { maxAge: 0, secure }));
            return renderMessage(res, 400, "Login cancelled", "You cancelled the Discord login.");
        }
        // Checked here too (cheap) so a stale or forged link never gets the loading page.
        if (!code || !state || state !== parseCookies(req.headers.cookie)[STATE_COOKIE]) {
            return renderMessage(res, 400, "Login expired", "That login link expired. Please try again.");
        }
        res.setHeader("Cache-Control", "no-store");
        res.send(renderLoading());
    }

    // Returns JSON: { redirect } once logged in, else { title, text } to show.
    async function finish(req, res) {
        const cookies = parseCookies(req.headers.cookie);
        const { code, state } = req.body ?? {};
        res.append("Set-Cookie", cookie(STATE_COOKIE, "", { maxAge: 0, secure }));
        const fail = (status, title, text) => res.status(status).json({ title, text });
        if (!code || !state || state !== cookies[STATE_COOKIE]) return fail(400, "Login expired", "That login link expired. Please try again.");

        const result = await exchange(String(code));
        // Not 502: Cloudflare replaces 502 pages with its own and hides this message.
        if (result.error) return fail(400, "Login failed", result.error);
        const { user } = result;

        const guilds = await panelGuildsFor(client, user.id);
        if (!guilds.length) {
            return fail(403, "No access", "Your Discord account doesn't have panel access in any server. Ask the server's panel master to add you as staff (or an admin to give you the bot manager role).");
        }

        const token = crypto.randomBytes(32).toString("hex");
        const hash = sha256(token);
        await q(null, `
            INSERT INTO panel_sessions (token_hash, user_id, username, avatar, expires_at)
            VALUES (?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL ${SESSION_TTL_HOURS} HOUR))
        `, [hash, user.id, (user.global_name || user.username).slice(0, 100), user.avatar]);
        guildCache.set(hash, { guilds, checkedAt: Date.now(), version: accessVersion() });
        res.append("Set-Cookie", cookie(SESSION_COOKIE, token, { maxAge: SESSION_TTL_HOURS * 3600, secure }));
        res.json({ redirect: "/" });
    }

    async function logout(req, res) {
        const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
        if (token) {
            const hash = sha256(token);
            guildCache.delete(hash);
            await q(null, "DELETE FROM panel_sessions WHERE token_hash = ?", [hash]);
        }
        res.setHeader("Set-Cookie", cookie(SESSION_COOKIE, "", { maxAge: 0, secure }));
        res.redirect("/login");
    }

    // Loads req.user and req.guilds, or sends the visitor to the login page.
    async function requireLogin(req, res, next) {
        try {
            const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
            if (!token) return res.redirect("/login");
            const hash = sha256(token);
            const [session] = await q(null, "SELECT * FROM panel_sessions WHERE token_hash = ? AND expires_at > NOW()", [hash]);
            if (!session) return res.redirect("/login");

            let cached = guildCache.get(hash);
            if (!cached || Date.now() - cached.checkedAt > RECHECK_MS || cached.version !== accessVersion()) {
                const guilds = await panelGuildsFor(client, session.user_id);
                if (!guilds.length) {
                    await q(null, "DELETE FROM panel_sessions WHERE token_hash = ?", [hash]);
                    guildCache.delete(hash);
                    return res.redirect("/login?removed=1");
                }
                cached = { guilds, checkedAt: Date.now(), version: accessVersion() };
                guildCache.set(hash, cached);
            }
            req.user = { id: session.user_id, name: session.username, avatar: session.avatar };
            req.guilds = cached.guilds;
            next();
        } catch (error) {
            next(error);
        }
    }

    // Forms only count if they were posted from the panel itself (blocks cross-site forms).
    function sameOrigin(req, res, next) {
        if (req.method !== "POST") return next();
        const source = req.headers.origin || req.headers.referer || "";
        if (source === origin || source.startsWith(`${origin}/`)) return next();
        res.status(403).send("Cross-site request blocked.");
    }

    return { loginStart, callback, finish, logout, requireLogin, sameOrigin };
}

// Ends every panel session of a user (e.g. when their manager role is removed).
export async function revokeUserSessions(userId) {
    const rows = await q(null, "SELECT token_hash FROM panel_sessions WHERE user_id = ?", [userId]);
    for (const row of rows) guildCache.delete(row.token_hash);
    await q(null, "DELETE FROM panel_sessions WHERE user_id = ?", [userId]);
}

export async function purgeExpiredSessions() {
    await q(null, "DELETE FROM panel_sessions WHERE expires_at < NOW()");
}
