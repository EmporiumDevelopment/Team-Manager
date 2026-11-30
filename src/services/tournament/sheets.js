import { q, TournamentError } from "./db.js";
import { imageType } from "./logos.js";
import { getGroupDetail } from "./results.js";
import { placementPoints, scoringFor } from "./scoring.js";

// Results sheets: a background image per tournament section (group stage, semi-finals,
// finals, ...) with rows filled in by the bot. Each template stores where its rows and
// columns are (layout); the default layout matches the 18-slot 1920x1080 example sheet:
// two columns of nine rows with POS, TEAM NAME, WWCD, PLACE, KILLS, TOTAL headings.
//
// Two kinds of sheet per group:
//   game:    position | team | placement points | kills | total   (WWCD left empty)
//   overall: position | team | wins | placement points | kills | total

export const MAX_TEMPLATE_BYTES = 10 * 1024 * 1024;

export const DEFAULT_LAYOUT = {
    rows: { top: 333, height: 61, step: 70.625, perColumn: 9 },
    columns: [
        { pos: 114, logo: 155, name: 190, wins: 564, place: 611, kills: 662, total: 714, nameWidth: 340 },
        { pos: 801, logo: 848, name: 883, wins: 1251, place: 1298, kills: 1349, total: 1401, nameWidth: 335 },
    ],
    font: { size: 28, color: "#12306b", uppercase: true },
    logo: { enabled: true, size: 44 },
    numberEmpty: true,
    date: { enabled: true, x: 80, y: 1012, size: 30 },
    caption: { enabled: false, text: "{group}", x: 1720, y: 420, size: 64, rotation: 4, color: "#12306b" },
};

const FIELDS = ["pos", "logo", "name", "wins", "place", "kills", "total", "nameWidth"];

// Validates a layout from the panel's form (or JSON); throws a TournamentError on bad input.
export function parseLayout(input, { width = 4000, height = 4000 } = {}) {
    const bool = value => value === true || value === "1" || value === "on" || value === 1;
    const num = (value, label, min, max) => {
        const n = Number(value);
        if (!Number.isFinite(n) || n < min || n > max) throw new TournamentError(`${label} must be a number from ${min} to ${max}.`);
        return Math.round(n * 1000) / 1000;
    };
    const layout = {
        rows: {
            top: num(input.rows?.top, "First row top", 0, height),
            height: num(input.rows?.height, "Row height", 8, 400),
            step: num(input.rows?.step, "Row spacing", 8, 600),
            perColumn: num(input.rows?.perColumn, "Rows per column", 1, 40),
        },
        columns: (input.columns ?? []).slice(0, 4).map((c, i) => Object.fromEntries(FIELDS.map(f => [f, num(c?.[f], `Column ${i + 1} ${f}`, 0, width)]))),
        font: {
            size: num(input.font?.size, "Font size", 8, 120),
            color: /^#[0-9a-f]{6}$/i.test(input.font?.color ?? "") ? input.font.color : DEFAULT_LAYOUT.font.color,
            uppercase: bool(input.font?.uppercase),
        },
        logo: { enabled: bool(input.logo?.enabled), size: num(input.logo?.size ?? 44, "Logo size", 8, 300) },
        numberEmpty: bool(input.numberEmpty),
        date: {
            enabled: bool(input.date?.enabled),
            x: num(input.date?.x ?? 0, "Date x", 0, width), y: num(input.date?.y ?? 0, "Date y", 0, height), size: num(input.date?.size ?? 30, "Date size", 8, 200),
        },
        caption: {
            enabled: bool(input.caption?.enabled),
            text: String(input.caption?.text ?? "").slice(0, 120),
            x: num(input.caption?.x ?? 0, "Caption x", 0, width), y: num(input.caption?.y ?? 0, "Caption y", 0, height),
            size: num(input.caption?.size ?? 64, "Caption size", 8, 400), rotation: num(input.caption?.rotation ?? 0, "Caption tilt", -45, 45),
            color: /^#[0-9a-f]{6}$/i.test(input.caption?.color ?? "") ? input.caption.color : DEFAULT_LAYOUT.font.color,
        },
    };
    if (!layout.columns.length) throw new TournamentError("A layout needs at least one column of rows.");
    layout.rows.perColumn = Math.round(layout.rows.perColumn);
    return layout;
}

export function slotsIn(layout) {
    return layout.rows.perColumn * layout.columns.length;
}

// ---------- templates ----------

export async function listTemplates(guildId) {
    return q(null, "SELECT id, name, width, height, updated_at FROM tournament_sheet_templates WHERE guild_id = ? ORDER BY name", [guildId]);
}

export async function getTemplate(guildId, id) {
    const rows = await q(null, "SELECT * FROM tournament_sheet_templates WHERE id = ? AND guild_id = ?", [Number(id) || 0, guildId]);
    if (!rows[0]) return null;
    return { ...rows[0], layout: JSON.parse(rows[0].layout) };
}

// size: { width, height } read from the image by the caller (the renderer decodes it).
export async function createTemplate(guildId, name, buffer, size) {
    const clean = String(name ?? "").trim();
    if (!clean || clean.length > 80) throw new TournamentError("Give the template a name (up to 80 characters).");
    if (!buffer?.length) throw new TournamentError("Choose an image to upload.");
    if (buffer.length > MAX_TEMPLATE_BYTES) throw new TournamentError("The image must be 10 MB or smaller.");
    const mime = imageType(buffer);
    if (!mime || mime === "image/gif") throw new TournamentError("The template must be a PNG, JPG or WebP image.");
    // Scale the default layout to the image so a different size starts roughly right.
    const sx = size.width / 1920, sy = size.height / 1080;
    const d = DEFAULT_LAYOUT;
    const layout = {
        ...d,
        rows: { top: d.rows.top * sy, height: d.rows.height * sy, step: d.rows.step * sy, perColumn: 9 },
        columns: d.columns.map(c => Object.fromEntries(FIELDS.map(f => [f, Math.round(c[f] * sx)]))),
        font: { ...d.font, size: Math.round(d.font.size * sy) },
        logo: { ...d.logo, size: Math.round(d.logo.size * sy) },
        date: { ...d.date, x: Math.round(d.date.x * sx), y: Math.round(d.date.y * sy), size: Math.round(d.date.size * sy) },
        caption: { ...d.caption, x: Math.round(d.caption.x * sx), y: Math.round(d.caption.y * sy), size: Math.round(d.caption.size * sy) },
    };
    const result = await q(null, `
        INSERT INTO tournament_sheet_templates (guild_id, name, mime, data, width, height, layout) VALUES (?, ?, ?, ?, ?, ?, ?)
    `, [guildId, clean, mime, buffer, size.width, size.height, JSON.stringify(layout)]);
    return result.insertId;
}

export async function updateTemplate(guildId, id, { name, layout }) {
    const template = await getTemplate(guildId, id);
    if (!template) throw new TournamentError("Template not found.");
    const clean = String(name ?? template.name).trim().slice(0, 80) || template.name;
    const parsed = parseLayout(layout, template);
    await q(null, "UPDATE tournament_sheet_templates SET name = ?, layout = ? WHERE id = ?", [clean, JSON.stringify(parsed), template.id]);
    return { ...template, name: clean, layout: parsed };
}

export async function deleteTemplate(guildId, id) {
    await q(null, "UPDATE tournaments SET sheet_template_id = NULL WHERE guild_id = ? AND sheet_template_id = ?", [guildId, Number(id) || 0]);
    await q(null, `
        UPDATE tournament_stages s JOIN tournaments t ON t.id = s.tournament_id
        SET s.sheet_template_id = NULL WHERE t.guild_id = ? AND s.sheet_template_id = ?
    `, [guildId, Number(id) || 0]);
    await q(null, "DELETE FROM tournament_sheet_templates WHERE id = ? AND guild_id = ?", [Number(id) || 0, guildId]);
}

export async function setTournamentTemplate(t, templateId) {
    if (templateId && !(await getTemplate(t.guild_id, templateId))) throw new TournamentError("Template not found.");
    await q(null, "UPDATE tournaments SET sheet_template_id = ? WHERE id = ?", [templateId || null, t.id]);
}

export async function setStageTemplate(t, stageId, templateId) {
    if (templateId && !(await getTemplate(t.guild_id, templateId))) throw new TournamentError("Template not found.");
    const result = await q(null, "UPDATE tournament_stages SET sheet_template_id = ? WHERE id = ? AND tournament_id = ?", [templateId || null, Number(stageId) || 0, t.id]);
    if (!result.affectedRows) throw new TournamentError("Stage not found.");
}

// The stage's template, else the tournament's default, else null.
export async function templateForStage(t, stage) {
    const id = stage.sheet_template_id || t.sheet_template_id;
    return id ? getTemplate(t.guild_id, id) : null;
}

// ---------- rows ----------

// Sheet rows for a group: kind "overall" or "game" (with gameNumber).
export async function sheetRows(t, groupId, kind, gameNumber) {
    const detail = await getGroupDetail(t, groupId);
    if (kind === "overall") {
        return {
            detail,
            rows: detail.standings.map(row => ({
                pos: row.rank, name: row.team?.name ?? "?", logoUrl: row.team?.logo_url ?? null, wins: row.wins, place: row.placementPoints, kills: row.kills, total: row.total,
            })),
        };
    }
    const game = Number(gameNumber);
    if (!Number.isInteger(game) || game < 1 || game > detail.stage.games) throw new TournamentError(`Game must be 1-${detail.stage.games}.`);
    const scoring = scoringFor(t);
    const teams = new Map(detail.teams.map(team => [team.id, team]));
    const rows = detail.results
        .filter(r => r.game_number === game)
        .map(r => {
            const place = placementPoints(r.placement, scoring);
            const team = teams.get(r.team_id);
            return { placement: r.placement, name: team?.name ?? "?", logoUrl: team?.logo_url ?? null, place, kills: r.kills, total: place + r.kills * scoring.kill };
        })
        .sort((a, b) => b.total - a.total || a.placement - b.placement)
        .map((row, i) => ({ ...row, pos: i + 1 }));
    return { detail, rows };
}
