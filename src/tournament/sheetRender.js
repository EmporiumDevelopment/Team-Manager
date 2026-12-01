import path from "path";
import { fileURLToPath } from "url";
import { createCanvas, GlobalFonts, loadImage } from "@napi-rs/canvas";
import { DateTime } from "luxon";

// Draws results onto a sheet template. Pure image work: callers pass the template
// (image bytes + layout) and the rows; the result is a PNG buffer.
//
// Per row: position | logo | TEAM NAME | (wins) | place | kills | total. Every slot is
// numbered even when empty, as on the club's own sheets. Optional extras from the
// layout: the date (bottom left on the example) and a caption such as "GROUP C" drawn
// onto the template's sign.

const FONT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "panel", "public", "fonts");
const FAMILY = "SheetSans";
const ZONE = process.env.PANEL_TIMEZONE || "Europe/London";
let fontsReady = false;
function registerFonts() {
    if (fontsReady) return;
    fontsReady = true;
    try {
        GlobalFonts.registerFromPath(path.join(FONT_DIR, "geist.woff2"), FAMILY);
    } catch (error) {
        console.error("[sheets] Couldn't load the sheet font, using the system default:", error.message);
    }
}

// Decoded backgrounds, by template id + last change, so repeated renders are fast.
const imageCache = new Map();
async function background(template) {
    const key = `${template.id}:${new Date(template.updated_at ?? 0).getTime()}`;
    if (!imageCache.has(key)) {
        if (imageCache.size > 8) imageCache.delete(imageCache.keys().next().value);
        imageCache.set(key, await loadImage(template.data));
    }
    return imageCache.get(key);
}

export async function imageSize(buffer) {
    const img = await loadImage(buffer);
    return { width: img.width, height: img.height };
}

const font = (size, weight = 700) => `${weight} ${size}px ${FAMILY}, sans-serif`;

// Shrinks text to fit maxWidth, then cuts it with an ellipsis if it still doesn't.
function fitText(ctx, text, maxWidth, size) {
    let s = size;
    ctx.font = font(s);
    while (ctx.measureText(text).width > maxWidth && s > size * 0.7) {
        s -= 1;
        ctx.font = font(s);
    }
    if (ctx.measureText(text).width <= maxWidth) return text;
    let cut = text;
    while (cut.length > 1 && ctx.measureText(`${cut}…`).width > maxWidth) cut = cut.slice(0, -1);
    return `${cut}…`;
}

// Draws an image inside a size x size box centred on (cx, cy), keeping its shape.
function drawContained(ctx, img, cx, cy, size) {
    const scale = Math.min(size / img.width, size / img.height);
    const w = img.width * scale, h = img.height * scale;
    ctx.drawImage(img, cx - w / 2, cy - h / 2, w, h);
}

// rows: [{ pos, name, wins?, place, kills, total, logo? (decoded image) }]
// options: { showWins, tokens: { stage, group, game }, date: Date|ms }
export async function renderSheet(template, rows, { showWins = true, tokens = {}, date = Date.now() } = {}) {
    registerFonts();
    const img = await background(template);
    const { layout } = template;
    const canvas = createCanvas(img.width, img.height);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0);
    ctx.fillStyle = layout.font.color;
    ctx.textBaseline = "middle";
    const size = layout.font.size;
    const upper = layout.font.uppercase !== false;
    const slots = layout.rows.perColumn * layout.columns.length;

    for (let i = 0; i < slots; i++) {
        const row = rows[i];
        if (!row && layout.numberEmpty === false) continue;
        const col = layout.columns[Math.floor(i / layout.rows.perColumn)];
        const y = layout.rows.top + (i % layout.rows.perColumn) * layout.rows.step + layout.rows.height / 2;
        const centred = (value, x) => {
            if (value === undefined || value === null || value === "") return;
            ctx.font = font(size);
            ctx.textAlign = "center";
            ctx.fillText(String(value), x, y);
        };
        centred(row?.pos ?? i + 1, col.pos);
        if (!row) continue;
        if (row.logo && layout.logo?.enabled !== false && col.logo) drawContained(ctx, row.logo, col.logo, y, layout.logo?.size ?? size * 1.6);
        if (showWins) centred(row.wins, col.wins);
        centred(row.place, col.place);
        centred(row.kills, col.kills);
        centred(row.total, col.total);
        ctx.textAlign = "left";
        const text = upper ? String(row.name ?? "").toUpperCase() : String(row.name ?? "");
        ctx.fillText(fitText(ctx, text, col.nameWidth, size), col.name, y);
    }

    drawExtras(ctx, layout, tokens, date);
    return canvas.encode("png");
}

// Team list: a tile per team, logo centred in its square and the name in the strip below.
// teams: [{ name, logo? (decoded image) }]; tiles fill left to right, then down.
export async function renderTeamList(template, teams, { tokens = {}, date = Date.now() } = {}) {
    registerFonts();
    const img = await background(template);
    const { layout } = template;
    const g = layout.grid;
    const canvas = createCanvas(img.width, img.height);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0);
    ctx.fillStyle = layout.font.color;
    ctx.textBaseline = "middle";
    ctx.textAlign = "center";
    const upper = layout.font.uppercase !== false;
    teams.slice(0, g.columns * g.rowTops.length).forEach((team, i) => {
        const cx = g.left + (i % g.columns) * g.colStep + g.tileWidth / 2;
        const top = g.rowTops[Math.floor(i / g.columns)];
        if (team.logo && layout.logo?.enabled !== false) drawContained(ctx, team.logo, cx, top + g.tileHeight / 2, Math.min(layout.logo.size, g.tileWidth, g.tileHeight));
        const text = upper ? String(team.name ?? "").toUpperCase() : String(team.name ?? "");
        ctx.fillText(fitText(ctx, text, g.nameWidth, layout.font.size), cx, top + g.stripOffset);
    });
    drawExtras(ctx, layout, tokens, date);
    return canvas.encode("png");
}

// The optional date and caption (both sheet kinds).
function drawExtras(ctx, layout, tokens, date) {
    ctx.fillStyle = layout.font.color;
    if (layout.date?.enabled) {
        ctx.font = font(layout.date.size, 600);
        ctx.textAlign = "left";
        ctx.fillText(DateTime.fromMillis(Number(date), { zone: ZONE }).toFormat("dd / MM / yyyy"), layout.date.x, layout.date.y);
    }

    if (layout.caption?.enabled && layout.caption.text) {
        const lines = layout.caption.text
            .replace(/\{stage\}/gi, tokens.stage ?? "")
            .replace(/\{group\}/gi, tokens.group ?? "")
            .replace(/\{game\}/gi, tokens.game ?? "")
            .split(/\\n|\n/)
            .map(line => line.trim().toUpperCase())
            .filter(Boolean);
        ctx.save();
        ctx.translate(layout.caption.x, layout.caption.y);
        ctx.rotate(((layout.caption.rotation ?? 0) * Math.PI) / 180);
        ctx.fillStyle = layout.caption.color || layout.font.color;
        ctx.textAlign = "center";
        const lineHeight = layout.caption.size * 1.05;
        lines.forEach((line, i) => {
            ctx.font = font(layout.caption.size, 800);
            ctx.fillText(line, 0, (i - (lines.length - 1) / 2) * lineHeight);
        });
        ctx.restore();
    }
}

// Logos for the rows: image bytes by team logo URL, decoded once per render.
export async function decodeLogos(urls, fetchLogoBytes) {
    const decoded = new Map();
    for (const url of new Set(urls.filter(Boolean))) {
        try {
            const bytes = await fetchLogoBytes(url);
            if (bytes) decoded.set(url, await loadImage(bytes));
        } catch {
            // a missing or broken logo just isn't drawn
        }
    }
    return decoded;
}
