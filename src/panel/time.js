import { DateTime } from "luxon";

// Times are stored as unix ms (UTC) and shown / entered in the panel's time zone,
// PANEL_TIMEZONE in src/.env (default UK time).
export const PANEL_ZONE = process.env.PANEL_TIMEZONE || "Europe/London";

// Value for <input type="datetime-local">.
export function toInput(ms) {
    return ms ? DateTime.fromMillis(Number(ms), { zone: PANEL_ZONE }).toFormat("yyyy-MM-dd'T'HH:mm") : "";
}

// From <input type="datetime-local">; "" -> null. Throws on nonsense.
export function fromInput(value) {
    const text = String(value ?? "").trim();
    if (!text) return null;
    const dt = DateTime.fromISO(text, { zone: PANEL_ZONE });
    if (!dt.isValid) throw new Error(`"${text}" isn't a valid date and time.`);
    return dt.toMillis();
}

export function formatTime(ms) {
    if (!ms) return "";
    return DateTime.fromMillis(Number(ms), { zone: PANEL_ZONE }).toFormat("ccc d LLL, HH:mm");
}

export function zoneLabel() {
    return DateTime.now().setZone(PANEL_ZONE).toFormat("ZZZZ");
}
