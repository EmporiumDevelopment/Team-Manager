import { runScheduledRegistration, STATUS_LABELS } from "../services/tournament/tournaments.js";
import { sendTournamentLog } from "./log.js";
import { announceRegistration } from "./discord.js";

// Runs timed tournament actions: registration opening / closing at their set times
// (and check-in deadlines, see checkin.js). Every timed action clears itself once it
// runs, and the manual buttons on the panel always still work.

const INTERVAL_MS = 30 * 1000;
const jobs = [];
let running = false;

// Other modules add work here: job(client, now) => Promise.
export function addScheduledJob(job) {
    jobs.push(job);
}

async function tick(client) {
    if (running) return; // a slow tick never overlaps the next one
    running = true;
    const now = Date.now();
    try {
        for (const job of jobs) {
            try {
                await job(client, now);
            } catch (error) {
                console.error("[tournament] Scheduled job failed:", error);
            }
        }
    } finally {
        running = false;
    }
}

addScheduledJob(async (client, now) => {
    for (const { tournament, action } of await runScheduledRegistration(now)) {
        await announceRegistration(client, tournament, action).catch(error => console.error("[tournament] Registration announcement failed:", error.message));
        await sendTournamentLog(client, tournament.guild_id,
            `⏰ Registration for **${tournament.name}** ${action === "open" ? "opened" : "closed"} on schedule. Now: ${STATUS_LABELS[tournament.status]}.`);
    }
});

export function startTournamentScheduler(client) {
    setInterval(() => tick(client), INTERVAL_MS).unref();
    setTimeout(() => tick(client), 5000).unref(); // catch up shortly after start-up
}
