import { q, TournamentError } from "./db.js";
import { emit } from "./events.js";

// The prize pool, set under Settings: a headline total ("150€ + 7 x 325 UC"), the prize
// for each finishing place, extra prizes (one per line, e.g. "10€ for each map winner in
// the finals") and how prizes are paid out. Shown on the information message and in the
// winners announcement, and the winning captains are told their prize.

export const MAX_PRIZE_PLACES = 20;
const MEDALS = ["🥇", "🥈", "🥉"];

export const ordinal = n => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] ?? "th"}`;
export const medal = place => MEDALS[place - 1] ?? `**${ordinal(place)}**`;

// ["50€", "30€", "20€"] (empty places dropped from the end).
export function prizePlaces(t) {
    try {
        const list = JSON.parse(t?.prize_places ?? "[]");
        return Array.isArray(list) ? list.map(p => String(p ?? "")) : [];
    } catch {
        return [];
    }
}

export const prizeExtras = t => String(t?.prize_extras ?? "").split("\n").map(s => s.trim()).filter(Boolean);

export function hasPrizes(t) {
    return Boolean(t?.prize_total || prizePlaces(t).some(Boolean) || prizeExtras(t).length || t?.prize_note);
}

// input: { total, places: [...], extras, note }
export async function setPrizes(t, { total, places = [], extras, note }) {
    const clean = s => String(s ?? "").replace(/\r\n/g, "\n").trim();
    const fields = {
        prize_total: clean(total) || null,
        prize_extras: clean(extras) || null,
        prize_note: clean(note) || null,
    };
    if ((fields.prize_total ?? "").length > 100) throw new TournamentError("The total can be at most 100 characters.");
    if ((fields.prize_extras ?? "").length > 1000) throw new TournamentError("Extra prizes can be at most 1000 characters.");
    if ((fields.prize_note ?? "").length > 1000) throw new TournamentError("The payout note can be at most 1000 characters.");
    const list = [places].flat().map(clean);
    while (list.length && !list.at(-1)) list.pop();
    if (list.length > MAX_PRIZE_PLACES) throw new TournamentError(`Prizes can be set for at most ${MAX_PRIZE_PLACES} places.`);
    if (list.some(p => p.length > 60)) throw new TournamentError("Each place's prize can be at most 60 characters.");
    fields.prize_places = list.length ? JSON.stringify(list) : null;
    await q(null, "UPDATE tournaments SET prize_total = ?, prize_places = ?, prize_extras = ?, prize_note = ? WHERE id = ?",
        [fields.prize_total, fields.prize_places, fields.prize_extras, fields.prize_note, t.id]);
    const updated = { ...t, ...fields };
    emit("prizes", { tournament: updated });
    return updated;
}

// The prize pool as embed text, or null when none is set.
export function prizeText(t) {
    if (!hasPrizes(t)) return null;
    const lines = [];
    if (t.prize_total) lines.push(`**${t.prize_total}**`, "");
    prizePlaces(t).forEach((prize, i) => { if (prize) lines.push(`> ${medal(i + 1)} ${prize}`); });
    const extras = prizeExtras(t);
    if (extras.length) {
        if (prizePlaces(t).some(Boolean)) lines.push("> ");
        for (const extra of extras) lines.push(`> *${extra}*`);
    }
    if (t.prize_note) lines.push("", `-# ${t.prize_note.split("\n").join("\n-# ")}`);
    return lines.join("\n").trim().slice(0, 4000);
}
