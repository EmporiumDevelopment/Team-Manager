import { DEVELOPER_IDS } from "../services/panelAccess.js";

// Sends errors to the bot's developer as Discord messages. Every part of the bot
// reports problems with console.error, so that's what is watched: errors from the same
// half minute arrive as one message, and the same error is sent at most once an hour.
// Nothing is sent while the bot is offline; errors from start-up follow once it's online.

const SEND_AFTER_MS = 30 * 1000;
const REPEAT_AFTER_MS = 60 * 60 * 1000;
const MAX_WAITING = 50;
const MAX_LISTED = 5;

const lastSent = new Map(); // error with its numbers removed -> when it was last queued
let waiting = [];
let timer = null;

// Passwords and tokens from the settings never leave the server.
function hideSecrets(text) {
    for (const [key, value] of Object.entries(process.env)) {
        if (/TOKEN|PASS|SECRET|KEY/i.test(key) && value?.length >= 6) text = text.replaceAll(value, "[hidden]");
    }
    return text;
}

function describe(args) {
    const text = args.map(arg => {
        if (!(arg instanceof Error)) return typeof arg === "string" ? arg : "";
        const where = arg.stack?.split("\n").find(line => line.includes("/src/"))?.match(/\/src\/([^)]+)/)?.[1];
        return `${arg.name}: ${arg.message}${where ? `\n  at ${where}` : ""}`;
    }).filter(Boolean).join(" ");
    return hideSecrets(text).replaceAll("`", "'").slice(0, 350);
}

function queue(args) {
    // Something a person did wrong (they were told), not a bug.
    if (args.some(arg => arg?.constructor?.name === "TournamentError")) return;
    const text = describe(args);
    if (!text) return;
    const key = text.replace(/\d+/g, "#");
    const now = Date.now();
    if (now - (lastSent.get(key) ?? 0) < REPEAT_AFTER_MS) return;
    for (const [old, at] of lastSent) if (now - at >= REPEAT_AFTER_MS) lastSent.delete(old);
    lastSent.set(key, now);
    if (waiting.length < MAX_WAITING) waiting.push(text);
}

async function send(client) {
    if (!waiting.length || !client.isReady()) return;
    const errors = waiting;
    waiting = [];
    const more = errors.length - MAX_LISTED;
    const content = [
        "⚠️ **Team Manager ran into a problem**",
        ...errors.slice(0, MAX_LISTED).map(text => `\`\`\`\n${text}\n\`\`\``),
        more > 0 ? `…and ${more} more in the console.` : "",
    ].join("\n").slice(0, 2000);
    for (const id of DEVELOPER_IDS) {
        // console.warn: an alert about a failed alert would go round in circles.
        await client.users.send(id, { content, allowedMentions: { parse: [] } })
            .catch(error => console.warn(`[alerts] Couldn't message ${id}: ${error.message}`));
    }
}

export function startErrorAlerts(client) {
    const original = console.error;
    console.error = (...args) => {
        original(...args);
        try {
            queue(args);
            if (waiting.length && !timer) {
                timer = setTimeout(() => { timer = null; send(client); }, SEND_AFTER_MS);
                timer.unref();
            }
        } catch (error) {
            console.warn("[alerts] Couldn't queue an alert:", error.message);
        }
    };

    client.once("clientReady", () => send(client));
    client.on("error", error => console.error("Discord connection error:", error));
    // One forgotten await shouldn't take the bot down in the middle of a tournament.
    process.on("unhandledRejection", reason => console.error("Unhandled error:", reason instanceof Error ? reason : String(reason)));
    // After this the bot can't be trusted to carry on: send the alert, then stop so the host restarts it.
    process.on("uncaughtException", async error => {
        console.error("The bot crashed:", error);
        await Promise.race([send(client), new Promise(resolve => setTimeout(resolve, 5000))]).catch(() => {});
        process.exit(1);
    });
}
