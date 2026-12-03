import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import { createAuth, purgeExpiredSessions } from "./auth.js";
import { guildRouter } from "./routes.js";
import * as views from "./views.js";
import { getLogo } from "../services/tournament/logos.js";

// The web panel runs inside the bot process (the host only runs one start command) and
// listens on PANEL_PORT, or on SERVER_PORT, the port Pterodactyl-style hosts allocate.
//
// Needed in src/.env:
//   PANEL_URL      public address of the panel, no trailing slash (https://panel.example.com)
//   CLIENT_SECRET  OAuth2 client secret from the Discord developer portal (same app as the bot)
//   PANEL_PORT     optional; defaults to SERVER_PORT
// and in the developer portal, OAuth2 redirect: <PANEL_URL>/auth/callback
//
// Anything failing in here is logged and never takes the bot down.

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "public");

export function startPanel(client) {
    const panelUrl = process.env.PANEL_URL?.replace(/\/+$/, "");
    const port = Number(process.env.PANEL_PORT || process.env.SERVER_PORT);
    const missing = [!panelUrl && "PANEL_URL", !process.env.CLIENT_SECRET && "CLIENT_SECRET", !port && "PANEL_PORT (or SERVER_PORT)"].filter(Boolean);
    if (missing.length) {
        console.log(`[panel] Web panel off: set ${missing.join(", ")} in src/.env to turn it on.`);
        return null;
    }

    const auth = createAuth({ client, panelUrl, clientId: process.env.CLIENT_ID, clientSecret: process.env.CLIENT_SECRET });
    const app = express();
    app.disable("x-powered-by");
    if (process.env.PANEL_TRUST_PROXY === "true") app.set("trust proxy", 1);

    app.use((req, res, next) => {
        res.setHeader("Content-Security-Policy", "default-src 'self'; img-src 'self' https: data:; style-src 'self'; script-src 'self'; form-action 'self' https://discord.com; frame-ancestors 'none'; base-uri 'none'");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Referrer-Policy", "same-origin");
        next();
    });
    app.use("/static", express.static(PUBLIC_DIR, { maxAge: "1h" }));
    app.use(express.urlencoded({ extended: false, limit: "200kb", parameterLimit: 2000 }));
    app.use(auth.sameOrigin);

    // Team logos are public (Discord embeds load them). IDs are random and never reused.
    app.get("/logos/:id", async (req, res, next) => {
        try {
            const logo = await getLogo(req.params.id);
            if (!logo) return res.status(404).end();
            res.setHeader("Content-Type", logo.mime);
            res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
            res.send(logo.data);
        } catch (error) {
            next(error);
        }
    });

    const message = (res, status, title, text) => res.status(status).send(views.messagePage(title, text));
    app.get("/login", (req, res) => res.send(views.loginPage({ removed: req.query.removed === "1" })));
    app.get("/auth/discord", auth.loginStart);
    app.get("/auth/callback", (req, res, next) => auth.callback(req, res, message, views.loginLoadingPage).catch(next));
    app.post("/auth/finish", (req, res, next) => auth.finish(req, res).catch(next));
    app.post("/logout", (req, res, next) => auth.logout(req, res).catch(next));

    app.use(auth.requireLogin);
    app.get("/", (req, res) => {
        if (req.guilds.length === 1) return res.redirect(`/g/${req.guilds[0].id}`);
        res.send(views.guildsPage({ user: req.user, guilds: req.guilds, flash: {} }));
    });
    app.use("/g/:guildId", guildRouter(client));

    app.use((req, res) => message(res, 404, "Not found", "That page doesn't exist."));
    // eslint-disable-next-line no-unused-vars
    app.use((error, req, res, next) => {
        console.error("[panel] Request failed:", error);
        // Sent in the background by panel.js: the message shows on the page, which keeps what was typed.
        if (req.get("X-Panel-Fetch") === "1") return res.status(500).json({ err: "Something went wrong, so this may not have been saved. The error has been logged. Check before trying again." });
        message(res, 500, "Something went wrong", "The error has been logged. Try again.");
    });

    const server = app.listen(port, "0.0.0.0", () => console.log(`[panel] Web panel listening on port ${port} (${panelUrl})`));
    server.on("error", error => console.error(`[panel] Couldn't start on port ${port}:`, error.message));

    purgeExpiredSessions().catch(() => {});
    setInterval(() => purgeExpiredSessions().catch(() => {}), 60 * 60 * 1000).unref();
    return server;
}
