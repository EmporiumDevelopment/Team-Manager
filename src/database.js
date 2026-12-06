import mysql from "mysql2/promise";
import dotenv from "dotenv";
import { ensureTournamentSchema } from "./services/tournament/schema.js";

dotenv.config({ path: "./src/.env" });

const db = mysql.createPool({
            host: process.env.DB_HOST,
            user: process.env.DB_USER,
            password: process.env.DB_PASS,
            database: process.env.DB_NAME,
            waitForConnections: true,
            connectionLimit: 10,
            queueLimit: 0,
            connectTimeout: 10000,
            // Discord snowflakes are 64-bit ints that exceed JS's safe integer
            // range. Return BIGINT/DECIMAL columns as strings so IDs keep full
            // precision instead of being silently rounded (…475648 -> …475600).
            supportBigNumbers: true,
            bigNumberStrings: true,
});

// Network blips between the host and MySQL: worth a short retry instead of failing the caller.
const RETRYABLE_CODES = new Set(["ECONNRESET", "ETIMEDOUT", "ECONNREFUSED", "PROTOCOL_CONNECTION_LOST", "EPIPE"]);

async function executeQuery(sql, params = []) {
    let attempts = 0;
    while (attempts < 3) { 
        try {
            const [result] = await db.execute(sql, params);
            // If the result is an array, return it directly; otherwise, wrap it in an array
            // This allows for both single-row and multi-row results to be handled uniformly
            return Array.isArray(result) ? result : [result]; 
        } catch (error) {
            console.error("Database error:", error);
            if (RETRYABLE_CODES.has(error.code)) {
                attempts++;
                console.log(`Retrying database connection (Attempt ${attempts})...`);
                await new Promise(res => setTimeout(res, 1000));
            } else {
                throw error;
            }
        }
    }
    throw new Error("Database connection failed after multiple attempts.");
}

// Runs fn(conn) inside a transaction on ONE dedicated connection. Pool queries
// (executeQuery) can land on different connections, so START TRANSACTION / COMMIT
// sent through executeQuery doesn't actually group anything.
async function withTransaction(fn) {
    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();
        const result = await fn(conn);
        await conn.commit();
        return result;
    } catch (error) {
        await conn.rollback().catch(() => {});
        throw error;
    } finally {
        conn.release();
    }
}

async function initializeDatabase() {
    try {
        console.log("Database connected successfully!");

        // Create `roster` table
        await db.execute(`
            CREATE TABLE IF NOT EXISTS roster (
                id INT AUTO_INCREMENT PRIMARY KEY,
                guild_id VARCHAR(255) NOT NULL,
                discord_id VARCHAR(30) DEFAULT NULL,
                player_name VARCHAR(255) DEFAULT NULL,
                member_level ENUM('owner', 'leader', 'elite', 'member') DEFAULT 'member',
                flag_emoji VARCHAR(50) DEFAULT '',
                UNIQUE KEY unique_roster_entry (discord_id, guild_id)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
        `);

        // Create `roster_settings` table
        await db.execute(`
            CREATE TABLE IF NOT EXISTS roster_settings (
                guild_id VARCHAR(255) PRIMARY KEY,
                channel_id VARCHAR(255) DEFAULT NULL,
                message_id VARCHAR(255) DEFAULT NULL,
                owner_emoji VARCHAR(50) DEFAULT '',
                leader_emoji VARCHAR(50) DEFAULT '',
                elite_emoji VARCHAR(50) DEFAULT '',
                member_emoji VARCHAR(50) DEFAULT '',
                owner_role_id VARCHAR(255) DEFAULT NULL,
                leader_role_id VARCHAR(255) DEFAULT NULL,
                elite_role_id VARCHAR(255) DEFAULT NULL,
                member_role_id VARCHAR(255) DEFAULT NULL,
                embed_title VARCHAR(255) DEFAULT 'Team Roster'
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
        `);

        // Create `scrim_settings` table
        await db.execute(`
            CREATE TABLE IF NOT EXISTS mixed_scrim_settings (
                guild_id VARCHAR(255) PRIMARY KEY,
                role_id VARCHAR(255) DEFAULT NULL,
                embed_title VARCHAR(255) DEFAULT 'Scrim Availability',
                channel_id VARCHAR(255) DEFAULT NULL,
                message_id VARCHAR(255) DEFAULT NULL,
                is_enabled BOOLEAN DEFAULT FALSE
            );
        `);

        await db.execute(`
            CREATE TABLE IF NOT EXISTS female_scrim_settings (
                guild_id VARCHAR(255) PRIMARY KEY,
                role_id VARCHAR(255) DEFAULT NULL,
                embed_title VARCHAR(255) DEFAULT 'Scrim Availability',
                channel_id VARCHAR(255) DEFAULT NULL,
                message_id VARCHAR(255) DEFAULT NULL,
                is_enabled BOOLEAN DEFAULT FALSE
            )    
        `);

        await db.execute(`
            CREATE TABLE IF NOT EXISTS clan_scrim_settings (
                guild_id VARCHAR(255) PRIMARY KEY,
                role_id VARCHAR(255) DEFAULT NULL,
                embed_title VARCHAR(255) DEFAULT 'Scrim Availability',
                channel_id VARCHAR(255) DEFAULT NULL,
                message_id VARCHAR(255) DEFAULT NULL,
                is_enabled BOOLEAN DEFAULT FALSE
            )
        `);

        // Tracks who clicked which scrim availability button. One row per
        // (message, slot, user); the embed is rebuilt from this table so state
        // is authoritative instead of being parsed out of the embed text.
        await db.execute(`
            CREATE TABLE IF NOT EXISTS scrim_availability (
                guild_id VARCHAR(255) NOT NULL,
                message_id VARCHAR(255) NOT NULL,
                slot VARCHAR(10) NOT NULL,
                user_id VARCHAR(30) NOT NULL,
                display_name VARCHAR(255) DEFAULT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (message_id, slot, user_id)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
        `);

        // Create `log_settings` table
        await db.execute(`
            CREATE TABLE IF NOT EXISTS log_settings (
                guild_id VARCHAR(255) PRIMARY KEY,
                channel_id VARCHAR(255) DEFAULT NULL,
                embed_title VARCHAR(255) DEFAULT 'Team Manager Logs'
            );
        `);

        // Create announcement_settings table
        await db.execute(`
            CREATE TABLE IF NOT EXISTS announcement_settings (
                guild_id VARCHAR(255) PRIMARY KEY,
                public_channel_id VARCHAR(255) DEFAULT NULL,
                team_channel_id VARCHAR(255) DEFAULT NULL,
                clan_channel_id VARCHAR(255) DEFAULT NULL,
                public_channel_role_id VARCHAR(255) DEFAULT NULL,
                team_channel_role_id VARCHAR(255) DEFAULT NULL,
                clan_channel_role_id VARCHAR(255) DEFAULT NULL
            );
        `);

        // Create tournament_settings table
        await db.execute(`
            CREATE TABLE IF NOT EXISTS tournament_settings (
                guild_id VARCHAR(255) PRIMARY KEY,
                female_role_id VARCHAR(255) DEFAULT NULL,
                female_message_id VARCHAR(255) DEFAULT NULL,
                mixed_role_id VARCHAR(255) DEFAULT NULL,
                mixed_message_id VARCHAR(255) DEFAULT NULL
            );
        `);

        // Create schedule tables
        await db.execute(`
            CREATE TABLE IF NOT EXISTS mixed_schedule_settings (
                guild_id VARCHAR(255) PRIMARY KEY,
                schedule_channel_id VARCHAR(255) DEFAULT NULL,
                schedule_message_id VARCHAR(255) DEFAULT NULL,
                announcements_channel_id VARCHAR(255) DEFAULT NULL,
                role_id VARCHAR(255) DEFAULT NULL,
                embed_title VARCHAR(255) DEFAULT 'Team Schedule',
                confirmation_emoji VARCHAR(50) DEFAULT '✅',
                decline_emoji VARCHAR(50) DEFAULT '❌'
            );
        `);

        await db.execute(`
            CREATE TABLE IF NOT EXISTS female_schedule (
                id INT AUTO_INCREMENT PRIMARY KEY,
                guild_id VARCHAR(255) NOT NULL,
                event_name VARCHAR(255) NULL,
                event_date DATE NULL,
                event_time TIME NULL,
                announcement_message_id VARCHAR(255) NULL,
                participants TEXT DEFAULT NULL,
                created_by VARCHAR(30) NULL,
                status ENUM('active', 'completed', 'cancelled') DEFAULT 'active'
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
        `);

        await db.execute(`
            CREATE TABLE IF NOT EXISTS female_schedule_settings (
                guild_id VARCHAR(255) PRIMARY KEY,
                schedule_channel_id VARCHAR(255) DEFAULT NULL,
                schedule_message_id VARCHAR(255) DEFAULT NULL,
                announcements_channel_id VARCHAR(255) DEFAULT NULL,
                role_id VARCHAR(255) DEFAULT NULL,
                embed_title VARCHAR(255) DEFAULT 'Team Schedule',
                confirmation_emoji VARCHAR(50) DEFAULT '✅',
                decline_emoji VARCHAR(50) DEFAULT '❌'
            );
        `);

        await db.execute(`
            CREATE TABLE IF NOT EXISTS clan_schedule_settings (
                guild_id VARCHAR(255) PRIMARY KEY,
                schedule_channel_id VARCHAR(255) DEFAULT NULL,
                schedule_message_id VARCHAR(255) DEFAULT NULL,
                announcements_channel_id VARCHAR(255) DEFAULT NULL,
                role_id VARCHAR(255) DEFAULT NULL,
                embed_title VARCHAR(255) DEFAULT 'Team Schedule',
                confirmation_emoji VARCHAR(50) DEFAULT '✅',
                decline_emoji VARCHAR(50) DEFAULT '❌'
            );
        `);

        await db.execute(`
            CREATE TABLE IF NOT EXISTS clan_schedule (
                id INT AUTO_INCREMENT PRIMARY KEY,
                guild_id VARCHAR(255) NOT NULL,
                event_name VARCHAR(255) NULL,
                event_date DATE NULL,
                event_time TIME NULL,
                announcement_message_id VARCHAR(255) NULL,
                participants TEXT DEFAULT NULL,
                created_by VARCHAR(30) NULL,
                status ENUM('active', 'completed', 'cancelled') DEFAULT 'active'
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
        `);

        await db.execute(`
            CREATE TABLE IF NOT EXISTS mixed_schedule (
                id INT AUTO_INCREMENT PRIMARY KEY,
                guild_id VARCHAR(255) NOT NULL,
                event_name VARCHAR(255) NULL,
                event_date DATE NULL,
                event_time TIME NULL,
                announcement_message_id VARCHAR(255) NULL,
                participants TEXT DEFAULT NULL,
                created_by VARCHAR(30) NULL,
                status ENUM('active', 'completed', 'cancelled') DEFAULT 'active'
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
        `);

        // NOTE: the key is (guild_id, user_id) — with guild_id alone as the PK, every
        // player in a guild collided onto one row via ON DUPLICATE KEY UPDATE, so the
        // leaderboard could only ever hold a single player. Existing databases need a
        // one-time migration (see README) since CREATE TABLE IF NOT EXISTS won't alter
        // a table that already exists.
        await db.execute(`
            CREATE TABLE IF NOT EXISTS player_activity (
                guild_id VARCHAR(255) NOT NULL,
                user_id VARCHAR(30) NOT NULL,
                games_played INT DEFAULT 0,
                wins INT DEFAULT 0,
                total_points INT DEFAULT 0,
                last_updated TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (guild_id, user_id)
            );
        `);

        await db.execute(`
            CREATE TABLE IF NOT EXISTS player_activity_settings (
                guild_id VARCHAR(255) PRIMARY KEY,
                channel_id VARCHAR(255) DEFAULT NULL,
                message_id VARCHAR(255) DEFAULT NULL,
                title VARCHAR(255) DEFAULT 'Player Activity'
            );
        `);

        await db.execute(`
            CREATE TABLE IF NOT EXISTS social_media_settings (
                guild_id VARCHAR(255) PRIMARY KEY,
                channel_id VARCHAR(255) DEFAULT NULL,
                message_id VARCHAR(255) DEFAULT NULL,
                embed_title VARCHAR(255) DEFAULT 'Social Media'
            );
        `);

        await db.execute(`
            CREATE TABLE IF NOT EXISTS social_media (
                guild_id VARCHAR(255) PRIMARY KEY,
                youtube_link VARCHAR(255) DEFAULT NULL,
                youtube_prefix VARCHAR(50) DEFAULT NULL,
                youtube_emoji VARCHAR(50) DEFAULT NULL,
                tiktok_link VARCHAR(255) DEFAULT NULL,
                tiktok_prefix VARCHAR(50) DEFAULT NULL,
                tiktok_emoji VARCHAR(50) DEFAULT NULL,
                instagram_link VARCHAR(255) DEFAULT NULL,
                instagram_prefix VARCHAR(50) DEFAULT NULL,
                instagram_emoji VARCHAR(50) DEFAULT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);

        await db.execute(`
            CREATE TABLE IF NOT EXISTS earnings_settings (
                guild_id VARCHAR(255) PRIMARY KEY,
                channel_id VARCHAR(255) DEFAULT NULL,
                message_id VARCHAR(255) DEFAULT NULL,
                embed_title VARCHAR(255) DEFAULT 'Team Earnings'
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
        `);

        await db.execute(`
            CREATE TABLE IF NOT EXISTS earnings (
                id INT AUTO_INCREMENT PRIMARY KEY,
                guild_id VARCHAR(255) NOT NULL,
                amount DECIMAL(10, 2) NOT NULL,
                event_name VARCHAR(255) NOT NULL,
                result VARCHAR(50) DEFAULT NULL,
                paid_out BOOLEAN DEFAULT FALSE,
                slot_cost DECIMAL(10, 2) DEFAULT 0,
                date DATE DEFAULT CURRENT_DATE
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
        `);

        await db.execute(`
            CREATE TABLE IF NOT EXISTS earnings_players (
                earning_id INT NOT NULL,
                guild_id VARCHAR(255) NOT NULL,
                player_id VARCHAR(255) NOT NULL
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
        `);

        await db.execute(`
            CREATE TABLE IF NOT EXISTS earnings_payouts (
                id INT AUTO_INCREMENT PRIMARY KEY,
                guild_id VARCHAR(255) NOT NULL,
                earning_id INT NOT NULL,
                total_amount DECIMAL(10, 2) NOT NULL,
                authorizer_id VARCHAR(30) NOT NULL,
                player_id VARCHAR(30) NOT NULL,
                player_split_amount DECIMAL(10, 2) NOT NULL,
                date DATE DEFAULT CURRENT_DATE
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
        `);


        // Activity seasons: /activity reset archives the leaderboard here before
        // clearing player_activity.
        await db.execute(`
            CREATE TABLE IF NOT EXISTS player_activity_seasons (
                id INT AUTO_INCREMENT PRIMARY KEY,
                guild_id VARCHAR(255) NOT NULL,
                name VARCHAR(100) NOT NULL,
                started_at DATETIME DEFAULT NULL,
                ended_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                ended_by VARCHAR(30) DEFAULT NULL,
                INDEX idx_seasons_guild (guild_id)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
        `);

        await db.execute(`
            CREATE TABLE IF NOT EXISTS player_activity_archive (
                season_id INT NOT NULL,
                guild_id VARCHAR(255) NOT NULL,
                user_id VARCHAR(30) NOT NULL,
                games_played INT DEFAULT 0,
                wins INT DEFAULT 0,
                total_points INT DEFAULT 0,
                PRIMARY KEY (season_id, user_id)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
        `);

        // TikTok upload notifications (one connected TikTok account per guild).
        // *_expires_at / last_checked_at are JS millisecond timestamps;
        // last_video_time is the TikTok create_time (unix seconds) of the newest
        // video already announced.
        await db.execute(`
            CREATE TABLE IF NOT EXISTS tiktok_settings (
                guild_id VARCHAR(255) PRIMARY KEY,
                channel_id VARCHAR(255) DEFAULT NULL,
                role_id VARCHAR(255) DEFAULT NULL,
                is_enabled BOOLEAN DEFAULT FALSE,
                announcement_message VARCHAR(1000) DEFAULT NULL,
                open_id VARCHAR(255) DEFAULT NULL,
                display_name VARCHAR(255) DEFAULT NULL,
                access_token TEXT DEFAULT NULL,
                access_expires_at BIGINT DEFAULT NULL,
                refresh_token TEXT DEFAULT NULL,
                refresh_expires_at BIGINT DEFAULT NULL,
                needs_reconnect BOOLEAN DEFAULT FALSE,
                oauth_state VARCHAR(64) DEFAULT NULL,
                oauth_state_expires_at BIGINT DEFAULT NULL,
                last_video_time BIGINT DEFAULT 0,
                last_checked_at BIGINT DEFAULT NULL
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
        `);

        // Player profiles: created by /roster add and kept (status 'former') when a
        // player leaves the roster, so their history survives. Stats are not stored
        // here; they are computed from player_activity, the season archive, earnings
        // and player_event_history (see src/utils/playerProfiles.js).
        await db.execute(`
            CREATE TABLE IF NOT EXISTS player_profiles (
                guild_id VARCHAR(255) NOT NULL,
                discord_id VARCHAR(30) NOT NULL,
                player_name VARCHAR(255) DEFAULT NULL,
                flag_emoji VARCHAR(50) DEFAULT '',
                member_level ENUM('owner', 'leader', 'elite', 'member') DEFAULT 'member',
                status ENUM('active', 'former') DEFAULT 'active',
                joined_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                left_at DATETIME DEFAULT NULL,
                PRIMARY KEY (guild_id, discord_id)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
        `);

        // Schedule events are deleted once completed or past, so confirmed players
        // are copied here first. One row per (event, player).
        await db.execute(`
            CREATE TABLE IF NOT EXISTS player_event_history (
                guild_id VARCHAR(255) NOT NULL,
                team ENUM('mixed', 'female', 'clan') NOT NULL,
                event_id INT NOT NULL,
                user_id VARCHAR(30) NOT NULL,
                event_name VARCHAR(255) DEFAULT NULL,
                event_date DATE DEFAULT NULL,
                recorded_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (guild_id, team, event_id, user_id),
                INDEX idx_event_history_user (guild_id, user_id)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
        `);

        // Tournament system, bot manager role and web panel sessions.
        await ensureTournamentSchema(db);

        // Backfill: every current roster player gets a profile (no-op once done).
        await db.execute(`
            INSERT IGNORE INTO player_profiles (guild_id, discord_id, player_name, flag_emoji, member_level)
            SELECT guild_id, discord_id, player_name, flag_emoji, member_level
            FROM roster WHERE discord_id IS NOT NULL;
        `);

    } catch (error) {
        console.error("Database connection failed:", error);
        process.exit(1);
    }
}

// Resolves once every table and column exists. The bot waits for it before logging in,
// so no interaction can hit a table while a new column is still being added.
const databaseReady = initializeDatabase();

export { db, executeQuery, withTransaction, databaseReady };