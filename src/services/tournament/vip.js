import crypto from "crypto";
import { q, TournamentError, withTransaction } from "./db.js";
import { emit } from "./events.js";
import { planStages } from "./stages.js";

// VIP slots, sold per stage through tickets (see tournament/vipTickets.js).
//
// Each stage has a price and a number of VIP places. Stage 1's places are the
// tournament's VIP tickets: a VIP team skips the registration waitlist. A VIP place in
// a later stage is direct entry: the team is drawn straight into that stage, on top
// of the qualifiers, spread evenly over its lobbies.
//
// Only the next stage to be drawn is on sale, first come first served: an open ticket
// holds a place until it's paid or closed, and no ticket opens once the places are
// taken. Stage numbers are tournament_stages.stage_order (1 = the first stage).

const ACTIVE_TEAM = ["pending", "accepted", "waitlisted"];

async function lockTournament(conn, id) {
    const [t] = await q(conn, "SELECT * FROM tournaments WHERE id = ? FOR UPDATE", [id]);
    if (!t) throw new TournamentError("This tournament no longer exists.");
    return t;
}

// The stages, drawn or (before the draw) as planned from the settings.
async function stageList(conn, t) {
    const drawn = await q(conn, "SELECT stage_order, name, status FROM tournament_stages WHERE tournament_id = ? ORDER BY stage_order", [t.id]);
    if (drawn.length) return drawn.map(s => ({ order: s.stage_order, name: s.name, status: s.status }));
    return planStages(Number(t.max_teams), Number(t.teams_per_group), Number(t.games_per_stage))
        .map((s, i) => ({ order: i + 1, name: s.name, status: "pending" }));
}

// The stage whose VIP places are on sale, or null.
function saleOrder(t, stages) {
    if (["registration", "closed"].includes(t.status) && !stages.some(s => s.status !== "pending")) return 1;
    if (t.status !== "in_progress") return null;
    return stages.find(s => s.status === "pending")?.order ?? null;
}

async function counts(conn, t, order) {
    const [{ sold }] = order === 1
        ? await q(conn, "SELECT COUNT(*) AS sold FROM tournament_teams WHERE tournament_id = ? AND vip = 1 AND vip_by_admin = 0 AND status IN ('pending', 'accepted', 'waitlisted')", [t.id])
        : await q(conn, "SELECT COUNT(*) AS sold FROM tournament_teams WHERE tournament_id = ? AND vip_stage = ? AND status = 'accepted'", [t.id, order]);
    const [{ open }] = await q(conn, "SELECT COUNT(*) AS open FROM tournament_vip_tickets WHERE tournament_id = ? AND stage_order = ? AND status = 'open'", [t.id, order]);
    return { sold: Number(sold), open: Number(open) };
}

// [{ order, name, status, price, places, sold, open, left, onSale }]
export async function getVipStages(t, conn = null) {
    const stages = await stageList(conn, t);
    const saved = new Map((await q(conn, "SELECT * FROM tournament_vip_stages WHERE tournament_id = ?", [t.id])).map(r => [r.stage_order, r]));
    const sale = saleOrder(t, stages);
    const out = [];
    for (const s of stages) {
        const places = s.order === 1 ? Number(t.vip_tickets) : Number(saved.get(s.order)?.places ?? 0);
        const { sold, open } = await counts(conn, t, s.order);
        out.push({ ...s, price: saved.get(s.order)?.price ?? "", places, sold, open, left: Math.max(0, places - sold - open), onSale: s.order === sale });
    }
    return out;
}

export async function onSale(t) {
    return (await getVipStages(t)).find(s => s.onSale) ?? null;
}

// rows: [{ order, price, places }]
export async function setVipStages(t, rows) {
    for (const row of rows) {
        const order = Number(row.order);
        const places = Number(row.places);
        const price = String(row.price ?? "").trim();
        if (!Number.isInteger(order) || order < 1 || order > 20) continue;
        if (!Number.isInteger(places) || places < 0 || places > 64) throw new TournamentError("VIP places must be a whole number from 0 to 64.");
        if (price.length > 40) throw new TournamentError("A price can be at most 40 characters.");
        if (order === 1) await q(null, "UPDATE tournaments SET vip_tickets = ? WHERE id = ?", [places, t.id]);
        await q(null, `
            INSERT INTO tournament_vip_stages (tournament_id, stage_order, price, places) VALUES (?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE price = VALUES(price), places = VALUES(places)
        `, [t.id, order, price, places]);
    }
    emit("vip", { tournament: t });
}

export async function setVipOptions(t, { categoryId, roleId, note }) {
    const text = String(note ?? "").trim();
    if (text.length > 1000) throw new TournamentError("The payment note can be at most 1000 characters.");
    await q(null, "UPDATE tournaments SET vip_category_id = ?, vip_role_id = ?, vip_note = ? WHERE id = ?", [categoryId || null, roleId || null, text || null, t.id]);
    emit("vip", { tournament: t });
}

export async function setVipMessage(t, channelId, messageId) {
    await q(null, "UPDATE tournaments SET vip_channel_id = ?, vip_message_id = ? WHERE id = ?", [channelId ?? null, messageId ?? null, t.id]);
}

// ---------- tickets ----------

// Support tickets (see tournament/supportTickets.js) share the VIP tickets' table and
// transcripts. They belong to no stage: stage_order 0.

export async function openTicketFor(t, userId) {
    const [row] = await q(null, "SELECT * FROM tournament_vip_tickets WHERE tournament_id = ? AND user_id = ? AND status = 'open' AND stage_order > 0 ORDER BY id DESC LIMIT 1", [t.id, userId]);
    return row ?? null;
}

// Opens a ticket for userId's team for the stage on sale. Returns { ticket, stage }.
export async function openTicket(tournament, userId, team) {
    const outcome = await withTransaction(async conn => {
        const t = await lockTournament(conn, tournament.id);
        const stage = (await getVipStages(t, conn)).find(s => s.onSale);
        if (!stage || stage.places <= 0) throw new TournamentError("No VIP slots are on sale right now.");
        if (stage.left <= 0) throw new TournamentError(`VIP slots for ${stage.name} are sold out.`);
        const [existing] = await q(conn, "SELECT id FROM tournament_vip_tickets WHERE tournament_id = ? AND user_id = ? AND status = 'open' AND stage_order > 0", [t.id, userId]);
        if (existing) throw new TournamentError("You already have an open VIP ticket.");
        if (!team || !ACTIVE_TEAM.includes(team.status)) throw new TournamentError("Register your team first: a VIP slot belongs to a registered team.");
        if (stage.order === 1 && team.vip) throw new TournamentError(`**${team.name}** is already VIP.`);
        if (stage.order > 1 && Number(team.vip_stage) === stage.order) throw new TournamentError(`**${team.name}** already has a VIP slot in ${stage.name}.`);
        const result = await q(conn, `
            INSERT INTO tournament_vip_tickets (tournament_id, guild_id, user_id, team_id, stage_order, created_at) VALUES (?, ?, ?, ?, ?, ?)
        `, [t.id, t.guild_id, userId, team.id, stage.order, Date.now()]);
        return { ticketId: result.insertId, stage };
    });
    emit("vip", { tournament });
    return { ticket: await getTicket(outcome.ticketId), stage: outcome.stage };
}

// Opens a support ticket for userId's team, whatever happened to it: a denied or removed
// team may have the most to ask. Returns { ticket, team }.
export async function openSupportTicket(tournament, userId) {
    const { ticketId, team } = await withTransaction(async conn => {
        const t = await lockTournament(conn, tournament.id);
        const [existing] = await q(conn, "SELECT channel_id FROM tournament_vip_tickets WHERE tournament_id = ? AND user_id = ? AND status = 'open' AND stage_order = 0", [t.id, userId]);
        if (existing) throw new TournamentError(`You already have an open ticket${existing.channel_id ? `: <#${existing.channel_id}>` : "."}`);
        const [found] = await q(conn, `
            SELECT id, name, tag FROM tournament_teams WHERE tournament_id = ? AND (captain_discord_id = ? OR registered_by = ?)
            ORDER BY status IN ('pending', 'accepted', 'waitlisted') DESC, id DESC LIMIT 1
        `, [t.id, userId, userId]);
        if (!found) throw new TournamentError("Only captains with a team in this tournament can contact the staff here.");
        const result = await q(conn, `
            INSERT INTO tournament_vip_tickets (tournament_id, guild_id, user_id, team_id, stage_order, created_at) VALUES (?, ?, ?, ?, 0, ?)
        `, [t.id, t.guild_id, userId, found.id, Date.now()]);
        return { ticketId: result.insertId, team: found };
    });
    return { ticket: await getTicket(ticketId), team };
}

// Every support ticket that has a channel, in all tournaments.
export async function supportTicketsWithChannels() {
    return q(null, "SELECT * FROM tournament_vip_tickets WHERE stage_order = 0 AND status = 'open' AND channel_id IS NOT NULL");
}

export async function getTicket(id) {
    const [row] = await q(null, "SELECT * FROM tournament_vip_tickets WHERE id = ?", [Number(id) || 0]);
    return row ?? null;
}

export async function setTicketChannel(ticketId, channelId) {
    await q(null, "UPDATE tournament_vip_tickets SET channel_id = ? WHERE id = ?", [channelId, ticketId]);
}

export async function listTickets(t, { support = false } = {}) {
    return q(null, `
        SELECT vt.*, tt.name AS team_name FROM tournament_vip_tickets vt LEFT JOIN tournament_teams tt ON tt.id = vt.team_id
        WHERE vt.tournament_id = ? AND vt.stage_order ${support ? "= 0" : "> 0"} ORDER BY vt.status = 'open' DESC, vt.id DESC LIMIT 100
    `, [t.id]);
}

// Staff confirmed the payment: the team gets its VIP place. Returns { ticket, team, stageName }.
export async function markPaid(tournament, ticketId) {
    const outcome = await withTransaction(async conn => {
        const t = await lockTournament(conn, tournament.id);
        const [ticket] = await q(conn, "SELECT * FROM tournament_vip_tickets WHERE id = ? AND tournament_id = ? FOR UPDATE", [Number(ticketId) || 0, t.id]);
        if (!ticket) throw new TournamentError("Ticket not found.");
        if (ticket.status !== "open") throw new TournamentError(`This ticket is already ${ticket.status}.`);
        const [team] = await q(conn, "SELECT * FROM tournament_teams WHERE id = ? FOR UPDATE", [ticket.team_id]);
        if (!team || !ACTIVE_TEAM.includes(team.status)) throw new TournamentError("The buyer's team isn't in the tournament any more.");
        const stages = await stageList(conn, t);
        const stage = stages.find(s => s.order === ticket.stage_order);
        if (!stage || stage.status !== "pending" || (ticket.stage_order === 1 && stages.some(s => s.status !== "pending"))) {
            throw new TournamentError(`${stage?.name ?? "That stage"} has already been drawn, so the VIP place can't be given any more. Close the ticket and refund the team.`);
        }
        if (ticket.stage_order === 1) {
            await q(conn, "UPDATE tournament_teams SET vip = 1 WHERE id = ?", [team.id]);
        } else {
            if (team.status !== "accepted") throw new TournamentError("Only an accepted team can get a place in a later stage.");
            await q(conn, "UPDATE tournament_teams SET vip_stage = ? WHERE id = ?", [ticket.stage_order, team.id]);
        }
        await q(conn, "UPDATE tournament_vip_tickets SET status = 'paid', closed_at = ? WHERE id = ?", [Date.now(), ticket.id]);
        return { ticket, team, stageName: stage.name };
    });
    emit("vip", { tournament });
    emit("changed", { tournament });
    return outcome;
}

// Closes an open ticket (frees its place). Paid tickets just stay paid.
export async function closeTicket(tournament, ticketId) {
    const ticket = await getTicket(ticketId);
    if (!ticket || ticket.tournament_id !== tournament.id) throw new TournamentError("Ticket not found.");
    if (ticket.status === "open") await q(null, "UPDATE tournament_vip_tickets SET status = 'closed', closed_at = ? WHERE id = ?", [Date.now(), ticket.id]);
    emit("vip", { tournament });
    return ticket;
}

// ---------- ticket transcripts ----------

// Tickets whose channel still exists (not yet saved and deleted).
export async function ticketsWithChannels(t, { support = false } = {}) {
    return q(null, `SELECT * FROM tournament_vip_tickets WHERE tournament_id = ? AND channel_id IS NOT NULL AND stage_order ${support ? "= 0" : "> 0"}`, [t.id]);
}

// The channel was deleted (after its transcript was saved, or it was already gone).
export async function forgetTicketChannel(ticketId) {
    await q(null, "UPDATE tournament_vip_tickets SET channel_id = NULL WHERE id = ?", [ticketId]);
}

// messages: [{ authorId, authorName, isBot, content, sentAt, files: [{ name, mime, size, data|null }] }],
// oldest first. Saved once per ticket; a second call does nothing.
export async function saveTicketTranscript(ticket, messages) {
    await withTransaction(async conn => {
        const [row] = await q(conn, "SELECT archived_at FROM tournament_vip_tickets WHERE id = ? FOR UPDATE", [ticket.id]);
        if (!row || row.archived_at) return;
        for (const m of messages) {
            const result = await q(conn, `INSERT INTO tournament_vip_ticket_messages (ticket_id, tournament_id, author_id, author_name, is_bot, content, sent_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)`, [ticket.id, ticket.tournament_id, m.authorId, String(m.authorName).slice(0, 100), m.isBot ? 1 : 0, m.content || null, m.sentAt]);
            for (const file of m.files ?? []) {
                await q(conn, `INSERT INTO tournament_vip_ticket_files (id, ticket_id, tournament_id, message_id, name, mime, size, data)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [crypto.randomBytes(16).toString("hex"), ticket.id, ticket.tournament_id, result.insertId,
                    String(file.name).slice(0, 200), String(file.mime || "application/octet-stream").slice(0, 100), file.size, file.data ?? null]);
            }
        }
        await q(conn, "UPDATE tournament_vip_tickets SET archived_at = ? WHERE id = ?", [Date.now(), ticket.id]);
    });
}

// One ticket of this tournament with its saved messages and files (no file data).
export async function getTicketTranscript(t, ticketId) {
    const [ticket] = await q(null, `SELECT vt.*, tt.name AS team_name, tt.tag AS team_tag FROM tournament_vip_tickets vt
        LEFT JOIN tournament_teams tt ON tt.id = vt.team_id WHERE vt.id = ? AND vt.tournament_id = ?`, [Number(ticketId) || 0, t.id]);
    if (!ticket) throw new TournamentError("Ticket not found.");
    const messages = await q(null, "SELECT * FROM tournament_vip_ticket_messages WHERE ticket_id = ? ORDER BY sent_at, id", [ticket.id]);
    const files = await q(null, "SELECT id, message_id, name, mime, size, data IS NOT NULL AS kept FROM tournament_vip_ticket_files WHERE ticket_id = ?", [ticket.id]);
    for (const f of files) f.kept = Number(f.kept) === 1; // MySQL may hand the flag back as a string
    for (const m of messages) m.files = files.filter(f => f.message_id === m.id);
    return { ticket, messages };
}

// A saved file of this tournament: { name, mime, data }, or null.
export async function getTicketFile(t, fileId) {
    const [file] = await q(null, "SELECT name, mime, data FROM tournament_vip_ticket_files WHERE id = ? AND tournament_id = ? AND data IS NOT NULL",
        [String(fileId).slice(0, 32), t.id]);
    return file ?? null;
}
