import crypto from "crypto";
import { q, TournamentError } from "./db.js";

// Team logo images uploaded in the registration form. Discord attachment links expire,
// so the image itself is stored and the panel serves it at <PANEL_URL>/logos/<id>.

export const MAX_LOGO_BYTES = 1024 * 1024;

// Recognises the image by its first bytes (never trusts the file name or the sender).
export function imageType(buffer) {
    if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]))) return "image/png";
    if (buffer.length >= 3 && buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF) return "image/jpeg";
    if (buffer.length >= 12 && buffer.subarray(0, 4).toString("latin1") === "RIFF" && buffer.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
    if (buffer.length >= 6 && ["GIF87a", "GIF89a"].includes(buffer.subarray(0, 6).toString("latin1"))) return "image/gif";
    return null;
}

export async function saveLogo(guildId, userId, buffer) {
    if (!buffer?.length) throw new TournamentError("That logo file is empty.");
    if (buffer.length > MAX_LOGO_BYTES) throw new TournamentError("The logo must be 1 MB or smaller.");
    const mime = imageType(buffer);
    if (!mime) throw new TournamentError("The logo must be a PNG, JPG, WebP or GIF image.");
    const id = crypto.randomBytes(16).toString("hex");
    await q(null, "INSERT INTO tournament_logos (id, guild_id, uploaded_by, mime, data) VALUES (?, ?, ?, ?, ?)", [id, guildId, userId, mime, buffer]);
    return id;
}

export async function getLogo(id) {
    if (!/^[0-9a-f]{32}$/.test(String(id))) return null;
    const rows = await q(null, "SELECT mime, data FROM tournament_logos WHERE id = ?", [id]);
    return rows[0] ?? null;
}

export function logoUrl(id) {
    const base = process.env.PANEL_URL?.replace(/\/+$/, "");
    return base ? `${base}/logos/${id}` : null;
}
