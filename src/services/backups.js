import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { escape, escapeId } from "mysql2";
import { db } from "../database.js";

// A copy of the whole database every night (04:00 UTC, or at the next start if the bot
// was off), kept for two weeks in backups/ next to src. They're ordinary .sql.gz files:
// import one with phpMyAdmin or the mysql command to restore it, which REPLACES the
// tables. They hold player data and account tokens, so keep them private.

export const BACKUP_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../backups");
const KEEP = 14;
const HOUR_UTC = 4;
const CHECK_EVERY_MS = 30 * 60 * 1000;
const BACKUP_NAME = /^backup-\d{4}-\d{2}-\d{2}\.sql\.gz$/;

async function* dump(conn) {
    yield "SET NAMES utf8mb4;\nSET time_zone = '+00:00';\nSET FOREIGN_KEY_CHECKS = 0;\nSET sql_mode = 'NO_AUTO_VALUE_ON_ZERO';\n";
    const [tables] = await conn.query({ sql: "SHOW FULL TABLES WHERE Table_type = 'BASE TABLE'", rowsAsArray: true });
    for (const [table] of tables) {
        const name = escapeId(table, true);
        const [[[, create]]] = await conn.query({ sql: `SHOW CREATE TABLE ${name}`, rowsAsArray: true });
        yield `\nDROP TABLE IF EXISTS ${name};\n${create};\n`;

        const [columns] = await conn.query(`SHOW COLUMNS FROM ${name}`);
        const binary = new Set(columns.filter(c => /blob|binary|^bit/i.test(c.Type)).map(c => c.Field));
        // Values as MySQL sends them: no rounding of IDs, no time zone changes. Read row
        // by row, as the image tables are too big to hold in memory.
        const rows = conn.connection.query({
            sql: `SELECT * FROM ${name}`,
            rowsAsArray: true,
            typeCast: field => (binary.has(field.name) ? field.buffer() : field.string("utf8")),
        }).stream();
        for await (const row of rows) yield `INSERT INTO ${name} VALUES (${row.map(value => escape(value)).join(", ")});\n`;
    }
    yield "\nSET FOREIGN_KEY_CHECKS = 1;\n";
}

// Writes a backup to file. It only gets its final name once it's complete.
export async function writeBackup(file) {
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    const partial = `${file}.partial`;
    const conn = await db.getConnection();
    try {
        await conn.query("SET time_zone = '+00:00'");
        await conn.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
        await conn.query("START TRANSACTION WITH CONSISTENT SNAPSHOT"); // every table as it was at this moment
        await pipeline(Readable.from(dump(conn)), zlib.createGzip(), fs.createWriteStream(partial, { mode: 0o600 }));
        await fs.promises.rename(partial, file);
    } catch (error) {
        await fs.promises.rm(partial, { force: true });
        throw error;
    } finally {
        conn.destroy(); // its time zone was changed, so it doesn't go back in the pool
    }
}

let running = false;

export async function backupIfDue(now = Date.now(), dir = BACKUP_DIR) {
    if (running) return null;
    running = true;
    try {
        const day = new Date(now - HOUR_UTC * 60 * 60 * 1000).toISOString().slice(0, 10);
        const file = path.join(dir, `backup-${day}.sql.gz`);
        if (fs.existsSync(file)) return null;
        await writeBackup(file);
        const { size } = await fs.promises.stat(file);
        console.log(`[backup] Saved ${path.basename(file)} (${(size / 1024 / 1024).toFixed(1)} MB)`);
        const saved = (await fs.promises.readdir(dir)).filter(name => BACKUP_NAME.test(name)).sort();
        for (const old of saved.slice(0, -KEEP)) await fs.promises.rm(path.join(dir, old));
        return file;
    } finally {
        running = false;
    }
}

export function startBackups() {
    const check = () => backupIfDue().catch(error => console.error("[backup] Database backup failed:", error));
    check();
    setInterval(check, CHECK_EVERY_MS).unref();
}
