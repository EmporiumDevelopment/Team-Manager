// Tables for the tournament system, the bot manager role and web panel sessions.
// Called from initializeDatabase() in database.js. Everything here is additive
// (CREATE TABLE IF NOT EXISTS), so it's safe to run on every start.

const TABLES = [
    // Who may log in to the web panel / manage tournaments: one role per server.
    `CREATE TABLE IF NOT EXISTS bot_manager_settings (
        guild_id VARCHAR(30) PRIMARY KEY,
        role_id VARCHAR(30) DEFAULT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    // Panel staff added by a server's master, with their permissions (see panelAccess.js).
    `CREATE TABLE IF NOT EXISTS panel_staff (
        guild_id VARCHAR(30) NOT NULL,
        user_id VARCHAR(30) NOT NULL,
        permissions VARCHAR(500) NOT NULL DEFAULT '',
        added_by VARCHAR(30) DEFAULT NULL,
        added_at BIGINT NOT NULL,
        PRIMARY KEY (guild_id, user_id),
        INDEX idx_panel_staff_user (user_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    // Who the bot gave the staff role to (see tournament/staffRole.js).
    `CREATE TABLE IF NOT EXISTS panel_staff_role_grants (
        guild_id VARCHAR(30) NOT NULL,
        user_id VARCHAR(30) NOT NULL,
        role_id VARCHAR(30) NOT NULL,
        PRIMARY KEY (guild_id, user_id, role_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    // Web panel logins. Only a SHA-256 of the session token is stored.
    `CREATE TABLE IF NOT EXISTS panel_sessions (
        token_hash CHAR(64) PRIMARY KEY,
        user_id VARCHAR(30) NOT NULL,
        username VARCHAR(100) DEFAULT NULL,
        avatar VARCHAR(100) DEFAULT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        checked_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        expires_at DATETIME NOT NULL,
        INDEX idx_panel_sessions_user (user_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    // status: draft -> registration -> closed -> in_progress -> completed (or cancelled)
    `CREATE TABLE IF NOT EXISTS tournaments (
        id INT AUTO_INCREMENT PRIMARY KEY,
        guild_id VARCHAR(30) NOT NULL,
        name VARCHAR(100) NOT NULL,
        status ENUM('draft', 'registration', 'closed', 'in_progress', 'completed', 'cancelled') NOT NULL DEFAULT 'draft',
        max_teams INT NOT NULL DEFAULT 64,
        min_teams INT NOT NULL DEFAULT 16,
        teams_per_group INT NOT NULL DEFAULT 16,
        games_per_stage INT NOT NULL DEFAULT 4,
        min_players INT NOT NULL DEFAULT 4,
        max_players INT NOT NULL DEFAULT 6,
        min_tagged_players INT NOT NULL DEFAULT 3,
        vip_tickets INT NOT NULL DEFAULT 0,
        signup_channel_id VARCHAR(30) DEFAULT NULL,
        signup_message_id VARCHAR(30) DEFAULT NULL,
        results_channel_id VARCHAR(30) DEFAULT NULL,
        created_by VARCHAR(30) DEFAULT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_tournaments_guild (guild_id, status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    // status: pending (passed automatic checks, waiting for an admin to verify level /
    // emulator / in-game ban), accepted, waitlisted, denied, withdrawn.
    `CREATE TABLE IF NOT EXISTS tournament_teams (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tournament_id INT NOT NULL,
        name VARCHAR(50) NOT NULL,
        tag VARCHAR(12) NOT NULL,
        logo_url VARCHAR(500) DEFAULT NULL,
        captain_discord_id VARCHAR(30) NOT NULL,
        registered_by VARCHAR(30) NOT NULL,
        status ENUM('pending', 'accepted', 'waitlisted', 'denied', 'withdrawn') NOT NULL DEFAULT 'pending',
        status_reason VARCHAR(500) DEFAULT NULL,
        vip BOOLEAN NOT NULL DEFAULT FALSE,
        check_level BOOLEAN NOT NULL DEFAULT FALSE,
        check_emulator BOOLEAN NOT NULL DEFAULT FALSE,
        check_ingame_ban BOOLEAN NOT NULL DEFAULT FALSE,
        registered_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        queued_at DATETIME DEFAULT NULL,
        reviewed_by VARCHAR(30) DEFAULT NULL,
        reviewed_at DATETIME DEFAULT NULL,
        INDEX idx_teams_tournament (tournament_id, status),
        INDEX idx_teams_captain (tournament_id, captain_discord_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    // Players 1-4 are the starters, 5-6 the subs (slot order).
    `CREATE TABLE IF NOT EXISTS tournament_players (
        id INT AUTO_INCREMENT PRIMARY KEY,
        team_id INT NOT NULL,
        tournament_id INT NOT NULL,
        slot TINYINT NOT NULL,
        ign VARCHAR(50) NOT NULL,
        game_id VARCHAR(20) NOT NULL,
        discord_id VARCHAR(30) DEFAULT NULL,
        INDEX idx_players_team (team_id),
        INDEX idx_players_tournament (tournament_id, game_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    // A captain's roster edit, applied only once an admin approves it.
    // payload = JSON { name, tag, logoUrl, captainId, players: [{ ign, gameId, discordId }] }
    `CREATE TABLE IF NOT EXISTS tournament_roster_requests (
        id INT AUTO_INCREMENT PRIMARY KEY,
        team_id INT NOT NULL,
        tournament_id INT NOT NULL,
        requested_by VARCHAR(30) NOT NULL,
        payload TEXT NOT NULL,
        status ENUM('pending', 'approved', 'denied', 'superseded') NOT NULL DEFAULT 'pending',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        reviewed_by VARCHAR(30) DEFAULT NULL,
        reviewed_at DATETIME DEFAULT NULL,
        INDEX idx_requests_tournament (tournament_id, status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    // Banned from this server's tournaments, by PUBG ID and/or Discord account.
    `CREATE TABLE IF NOT EXISTS tournament_bans (
        id INT AUTO_INCREMENT PRIMARY KEY,
        guild_id VARCHAR(30) NOT NULL,
        game_id VARCHAR(20) DEFAULT NULL,
        discord_id VARCHAR(30) DEFAULT NULL,
        reason VARCHAR(500) DEFAULT NULL,
        created_by VARCHAR(30) DEFAULT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_bans_guild (guild_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    // Users an admin has stopped from sending applications / roster edits (e.g. spam).
    // Unlike a ban they can still be listed as a player on someone else's team.
    `CREATE TABLE IF NOT EXISTS tournament_application_blocks (
        guild_id VARCHAR(30) NOT NULL,
        discord_id VARCHAR(30) NOT NULL,
        reason VARCHAR(500) DEFAULT NULL,
        created_by VARCHAR(30) DEFAULT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (guild_id, discord_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    // One row per team that has to check in for a stage. deadline is the team's own
    // (replacement teams get a later one); checked_in_at stays NULL until they do.
    `CREATE TABLE IF NOT EXISTS tournament_checkins (
        stage_id INT NOT NULL,
        team_id INT NOT NULL,
        group_id INT NOT NULL,
        deadline BIGINT NOT NULL,
        checked_in_at BIGINT DEFAULT NULL,
        checked_in_by VARCHAR(30) DEFAULT NULL,
        is_replacement TINYINT NOT NULL DEFAULT 0,
        PRIMARY KEY (stage_id, team_id),
        INDEX idx_checkins_due (stage_id, checked_in_at, deadline)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    // Team logos uploaded by captains (served publicly by the panel at /logos/<id>).
    `CREATE TABLE IF NOT EXISTS tournament_logos (
        id CHAR(32) PRIMARY KEY,
        guild_id VARCHAR(30) NOT NULL,
        uploaded_by VARCHAR(30) NOT NULL,
        mime VARCHAR(20) NOT NULL,
        data MEDIUMBLOB NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    // Results sheet backgrounds (one per tournament section) and where the rows go on them.
    // layout = JSON, see services/tournament/sheets.js.
    `CREATE TABLE IF NOT EXISTS tournament_sheet_templates (
        id INT AUTO_INCREMENT PRIMARY KEY,
        guild_id VARCHAR(30) NOT NULL,
        name VARCHAR(80) NOT NULL,
        mime VARCHAR(20) NOT NULL,
        data MEDIUMBLOB NOT NULL,
        width INT NOT NULL,
        height INT NOT NULL,
        layout TEXT NOT NULL,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_sheet_templates_guild (guild_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    // Captain hand-overs waiting for the new captain to accept (see captainTransfer.js).
    `CREATE TABLE IF NOT EXISTS tournament_captain_transfers (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tournament_id INT NOT NULL,
        guild_id VARCHAR(30) NOT NULL,
        team_id INT NOT NULL,
        from_id VARCHAR(30) NOT NULL,
        to_id VARCHAR(30) NOT NULL,
        status ENUM('pending', 'accepted', 'declined', 'cancelled', 'expired') NOT NULL DEFAULT 'pending',
        created_at BIGINT NOT NULL,
        responded_at BIGINT DEFAULT NULL,
        INDEX idx_captain_transfers_team (team_id),
        INDEX idx_captain_transfers_to (tournament_id, to_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    // The private thread in the registration channel each person with closed DMs gets
    // their tournament messages in (one per person per tournament, reused).
    `CREATE TABLE IF NOT EXISTS tournament_dm_threads (
        tournament_id INT NOT NULL,
        user_id VARCHAR(30) NOT NULL,
        thread_id VARCHAR(30) NOT NULL,
        PRIMARY KEY (tournament_id, user_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    // Messages waiting for someone whose DMs are closed (see notices.js).
    `CREATE TABLE IF NOT EXISTS tournament_notices (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tournament_id INT NOT NULL,
        user_id VARCHAR(30) NOT NULL,
        text TEXT NOT NULL,
        created_at BIGINT NOT NULL,
        INDEX idx_notices_user (tournament_id, user_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    // VIP slots per stage (see vip.js): price and number of places, and the tickets.
    `CREATE TABLE IF NOT EXISTS tournament_vip_stages (
        tournament_id INT NOT NULL,
        stage_order INT NOT NULL,
        price VARCHAR(40) NOT NULL DEFAULT '',
        places INT NOT NULL DEFAULT 0,
        PRIMARY KEY (tournament_id, stage_order)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS tournament_vip_tickets (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tournament_id INT NOT NULL,
        guild_id VARCHAR(30) NOT NULL,
        user_id VARCHAR(30) NOT NULL,
        team_id INT NOT NULL,
        stage_order INT NOT NULL,
        channel_id VARCHAR(30) DEFAULT NULL,
        status ENUM('open', 'paid', 'closed') NOT NULL DEFAULT 'open',
        created_at BIGINT NOT NULL,
        closed_at BIGINT DEFAULT NULL,
        INDEX idx_vip_tickets_tournament (tournament_id, status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    // VIP ticket transcripts: what was said in a ticket channel and its files (payment
    // receipts), saved before the channel is deleted so the panel keeps them.
    `CREATE TABLE IF NOT EXISTS tournament_vip_ticket_messages (
        id INT AUTO_INCREMENT PRIMARY KEY,
        ticket_id INT NOT NULL,
        tournament_id INT NOT NULL,
        author_id VARCHAR(30) NOT NULL,
        author_name VARCHAR(100) NOT NULL,
        is_bot BOOLEAN NOT NULL DEFAULT FALSE,
        content TEXT,
        sent_at BIGINT NOT NULL,
        INDEX idx_vip_messages_ticket (ticket_id, sent_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS tournament_vip_ticket_files (
        id CHAR(32) PRIMARY KEY,
        ticket_id INT NOT NULL,
        tournament_id INT NOT NULL,
        message_id INT NOT NULL,
        name VARCHAR(200) NOT NULL,
        mime VARCHAR(100) NOT NULL,
        size INT NOT NULL,
        data MEDIUMBLOB,
        INDEX idx_vip_files_ticket (ticket_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    // The tournament schedule (see schedule.js): sections, match days, staff slots.
    `CREATE TABLE IF NOT EXISTS tournament_schedule_sections (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tournament_id INT NOT NULL,
        position INT NOT NULL DEFAULT 0,
        name VARCHAR(60) NOT NULL,
        info_lines TEXT,
        live TINYINT NOT NULL DEFAULT 0,
        INDEX idx_schedule_sections_tournament (tournament_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS tournament_schedule_days (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tournament_id INT NOT NULL,
        section_id INT NOT NULL,
        position INT NOT NULL DEFAULT 0,
        starts_at BIGINT DEFAULT NULL,
        label VARCHAR(100) DEFAULT NULL,
        INDEX idx_schedule_days_tournament (tournament_id),
        INDEX idx_schedule_days_section (section_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS tournament_schedule_slots (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tournament_id INT NOT NULL,
        day_id INT NOT NULL,
        role VARCHAR(20) NOT NULL,
        user_id VARCHAR(30) DEFAULT NULL,
        claimed_at BIGINT DEFAULT NULL,
        INDEX idx_schedule_slots_tournament (tournament_id),
        INDEX idx_schedule_slots_day (day_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    // Server-wide tournament settings.
    `CREATE TABLE IF NOT EXISTS tournament_guild_settings (
        guild_id VARCHAR(30) PRIMARY KEY,
        log_channel_id VARCHAR(30) DEFAULT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    // Who the bot gave a tournament's captain role to, so it only ever removes the
    // role from people it gave it to (the role may have other members too).
    `CREATE TABLE IF NOT EXISTS tournament_captain_grants (
        tournament_id INT NOT NULL,
        team_id INT NOT NULL,
        discord_id VARCHAR(30) NOT NULL,
        role_id VARCHAR(30) NOT NULL,
        granted_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (tournament_id, team_id),
        INDEX idx_grants_member (discord_id, role_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    // Stages are planned when groups are drawn: e.g. Group stage -> Semi-finals -> Finals.
    // The top advance_per_group of each group go through, plus `wildcards` best of the rest.
    `CREATE TABLE IF NOT EXISTS tournament_stages (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tournament_id INT NOT NULL,
        stage_order INT NOT NULL,
        name VARCHAR(50) NOT NULL,
        group_count INT NOT NULL,
        advance_per_group INT NOT NULL DEFAULT 0,
        wildcards INT NOT NULL DEFAULT 0,
        games INT NOT NULL DEFAULT 4,
        status ENUM('pending', 'active', 'completed') NOT NULL DEFAULT 'pending',
        results_visibility ENUM('private', 'pending', 'public') NOT NULL DEFAULT 'private',
        UNIQUE KEY unique_stage (tournament_id, stage_order)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS tournament_groups (
        id INT AUTO_INCREMENT PRIMARY KEY,
        stage_id INT NOT NULL,
        tournament_id INT NOT NULL,
        group_number INT NOT NULL,
        results_message_id VARCHAR(30) DEFAULT NULL,
        UNIQUE KEY unique_group (stage_id, group_number)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS tournament_group_teams (
        group_id INT NOT NULL,
        team_id INT NOT NULL,
        PRIMARY KEY (group_id, team_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS tournament_results (
        group_id INT NOT NULL,
        team_id INT NOT NULL,
        game_number INT NOT NULL,
        placement INT NOT NULL,
        kills INT NOT NULL DEFAULT 0,
        PRIMARY KEY (group_id, team_id, game_number)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    // Penalties in a group (see penalties.js): kind "points" takes `points` off the total,
    // "game" scores no points for game_number, "dq" disqualifies (last, never qualifies).
    `CREATE TABLE IF NOT EXISTS tournament_penalties (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tournament_id INT NOT NULL,
        stage_id INT NOT NULL,
        group_id INT NOT NULL,
        team_id INT NOT NULL,
        kind VARCHAR(10) NOT NULL,
        points INT NOT NULL DEFAULT 0,
        game_number INT DEFAULT NULL,
        reason VARCHAR(200) NOT NULL,
        created_by VARCHAR(30) DEFAULT NULL,
        created_at BIGINT NOT NULL,
        INDEX idx_penalties_group (group_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    // A captain's result for one game with a screenshot, waiting for staff to approve it
    // (see submissions.js). status: pending, approved, denied, superseded.
    `CREATE TABLE IF NOT EXISTS tournament_result_submissions (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tournament_id INT NOT NULL,
        stage_id INT NOT NULL,
        group_id INT NOT NULL,
        team_id INT NOT NULL,
        game_number INT NOT NULL,
        placement INT NOT NULL,
        kills INT NOT NULL DEFAULT 0,
        submitted_by VARCHAR(30) NOT NULL,
        image MEDIUMBLOB,
        image_mime VARCHAR(30) DEFAULT NULL,
        status VARCHAR(12) NOT NULL DEFAULT 'pending',
        reason VARCHAR(300) DEFAULT NULL,
        reviewed_by VARCHAR(30) DEFAULT NULL,
        created_at BIGINT NOT NULL,
        reviewed_at BIGINT DEFAULT NULL,
        INDEX idx_submissions_tournament (tournament_id, status),
        INDEX idx_submissions_group (group_id, status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    // What staff did on the panel (see panelActivity.js), newest first on the Activity page.
    `CREATE TABLE IF NOT EXISTS panel_activity (
        id INT AUTO_INCREMENT PRIMARY KEY,
        guild_id VARCHAR(30) NOT NULL,
        tournament_id INT DEFAULT NULL,
        user_id VARCHAR(30) NOT NULL,
        user_name VARCHAR(100) DEFAULT NULL,
        path VARCHAR(200) NOT NULL,
        text VARCHAR(600) NOT NULL,
        created_at BIGINT NOT NULL,
        INDEX idx_activity_guild (guild_id, id),
        INDEX idx_activity_tournament (tournament_id, id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    // Day picks (see picks.js): before a stage with more than one group is drawn,
    // captains press every group (day) they can play. One round per stage.
    `CREATE TABLE IF NOT EXISTS tournament_pick_rounds (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tournament_id INT NOT NULL,
        stage_order INT NOT NULL,
        stage_name VARCHAR(60) NOT NULL,
        group_count INT NOT NULL,
        status ENUM('open', 'closed', 'drawn', 'cancelled') NOT NULL DEFAULT 'open',
        channel_id VARCHAR(30) DEFAULT NULL,
        message_id VARCHAR(30) DEFAULT NULL,
        opened_at BIGINT NOT NULL,
        closed_at BIGINT DEFAULT NULL,
        reminded_at BIGINT DEFAULT NULL,
        UNIQUE KEY uq_pick_round (tournament_id, stage_order)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    // When a team first picked in a round (first come, first served) and its last change.
    `CREATE TABLE IF NOT EXISTS tournament_pick_teams (
        round_id INT NOT NULL,
        team_id INT NOT NULL,
        first_picked_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL,
        PRIMARY KEY (round_id, team_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS tournament_picks (
        round_id INT NOT NULL,
        team_id INT NOT NULL,
        group_number INT NOT NULL,
        PRIMARY KEY (round_id, team_id, group_number)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
];

// Columns added after a table first shipped. CREATE TABLE IF NOT EXISTS doesn't touch
// existing tables, so these are added when missing (works on MySQL and MariaDB).
const COLUMNS = [
    ["tournaments", "captain_role_id", "VARCHAR(30) DEFAULT NULL"],
    // Rules and information embeds: admin-written text and where each is posted.
    ["tournaments", "rules_text", "TEXT DEFAULT NULL"],
    ["tournaments", "rules_channel_id", "VARCHAR(30) DEFAULT NULL"],
    ["tournaments", "rules_message_id", "VARCHAR(30) DEFAULT NULL"],
    ["tournaments", "info_text", "TEXT DEFAULT NULL"],
    ["tournaments", "info_channel_id", "VARCHAR(30) DEFAULT NULL"],
    ["tournaments", "info_message_id", "VARCHAR(30) DEFAULT NULL"],
    // Scoring: placement points for 1st, 2nd, ... and points per kill.
    ["tournaments", "placement_points", "VARCHAR(120) NOT NULL DEFAULT '10,6,5,4,3,2,1,1'"],
    ["tournaments", "kill_points", "INT NOT NULL DEFAULT 1"],
    // Timed registration (unix ms, cleared once it fires so admins can override).
    ["tournaments", "registration_opens_at", "BIGINT DEFAULT NULL"],
    ["tournaments", "registration_closes_at", "BIGINT DEFAULT NULL"],
    // Per-group Discord space, created by the bot when a stage's groups are drawn.
    ["tournament_stages", "category_id", "VARCHAR(30) DEFAULT NULL"],
    ["tournament_groups", "role_id", "VARCHAR(30) DEFAULT NULL"],
    ["tournament_groups", "announce_channel_id", "VARCHAR(30) DEFAULT NULL"],
    ["tournament_groups", "chat_channel_id", "VARCHAR(30) DEFAULT NULL"],
    // Check-in per stage: none -> open -> closed. Times are unix ms.
    ["tournament_stages", "checkin_status", "VARCHAR(12) NOT NULL DEFAULT 'none'"],
    ["tournament_stages", "checkin_text", "TEXT DEFAULT NULL"],
    ["tournament_stages", "checkin_deadline", "BIGINT DEFAULT NULL"],
    ["tournament_stages", "checkin_replacement_minutes", "INT NOT NULL DEFAULT 30"],
    ["tournament_stages", "checkin_auto", "TINYINT NOT NULL DEFAULT 1"],
    ["tournament_groups", "checkin_message_id", "VARCHAR(30) DEFAULT NULL"],
    // Check-in runs per group: when it opened (or is due to, for a scheduled first
    // check-in), its deadline, the group's first game and its own message text.
    ["tournament_groups", "checkin_opened_at", "BIGINT DEFAULT NULL"],
    ["tournament_groups", "checkin_send_at", "BIGINT DEFAULT NULL"],
    ["tournament_groups", "checkin_deadline", "BIGINT DEFAULT NULL"],
    ["tournament_groups", "checkin_game_at", "BIGINT DEFAULT NULL"],
    ["tournament_groups", "checkin_text", "TEXT DEFAULT NULL"],
    // Automatic check-in after the first one: opens this long before a group's first
    // game, lasts this long, and replacements get this many minutes.
    ["tournaments", "auto_checkin", "TINYINT NOT NULL DEFAULT 1"],
    ["tournaments", "checkin_open_hours", "INT NOT NULL DEFAULT 24"],
    ["tournaments", "checkin_window_hours", "INT NOT NULL DEFAULT 18"],
    ["tournaments", "checkin_replace_minutes", "INT NOT NULL DEFAULT 60"],
    // Admin put this waitlisted team at the front of the replacement queue (when).
    ["tournament_teams", "queue_priority_at", "BIGINT DEFAULT NULL"],
    // Test mode: real people register, the rest are generated bot teams.
    ["tournaments", "test_mode", "TINYINT NOT NULL DEFAULT 0"],
    ["tournament_teams", "is_bot", "TINYINT NOT NULL DEFAULT 0"],
    // Test mode: share of bot teams that check in by themselves (0-100).
    ["tournaments", "bot_checkin_percent", "INT NOT NULL DEFAULT 80"],
    // Where scheduled registration opening / closing is announced, and who is pinged.
    ["tournaments", "announce_channel_id", "VARCHAR(30) DEFAULT NULL"],
    ["tournaments", "announce_role_id", "VARCHAR(30) DEFAULT NULL"],
    // Games in the finals (0 = same as the other stages).
    ["tournaments", "finals_games", "INT NOT NULL DEFAULT 0"],
    // Which results sheet background to use: per stage, else the tournament default.
    ["tournaments", "sheet_template_id", "INT DEFAULT NULL"],
    ["tournament_stages", "sheet_template_id", "INT DEFAULT NULL"],
    // "results" (standings sheets) or "teamlist" (logo + name tiles, e.g. the finalists).
    ["tournament_sheet_templates", "kind", "VARCHAR(20) NOT NULL DEFAULT 'results'"],
    ["tournaments", "teamlist_template_id", "INT DEFAULT NULL"],
    // Schedule: a note under it (e.g. "Games start at 20:00 CET every day") and whether
    // the staff who claimed each day are listed on the public schedule.
    ["tournaments", "schedule_note", "VARCHAR(200) DEFAULT NULL"],
    // VIP tickets: when the channel's transcript was saved (then the channel is deleted).
    ["tournament_vip_tickets", "archived_at", "BIGINT DEFAULT NULL"],
    // The server's panel master (see panelAccess.js).
    ["bot_manager_settings", "master_id", "VARCHAR(30) DEFAULT NULL"],
    // The role the panel's staff get on Discord: picked by the master, or the bot's own (see tournament/staffRole.js).
    ["bot_manager_settings", "staff_role_id", "VARCHAR(30) DEFAULT NULL"],
    ["bot_manager_settings", "bot_staff_role_id", "VARCHAR(30) DEFAULT NULL"],
    // VIP: a paid place in a later stage (stage_order), and the sales embed / tickets setup.
    ["tournament_teams", "vip_stage", "INT DEFAULT NULL"],
    // VIP given by an admin (the organisers' own, e.g. a collab team): not one of the slots on sale.
    ["tournament_teams", "vip_by_admin", "TINYINT NOT NULL DEFAULT 0"],
    ["tournaments", "vip_channel_id", "VARCHAR(30) DEFAULT NULL"],
    ["tournaments", "vip_message_id", "VARCHAR(30) DEFAULT NULL"],
    ["tournaments", "vip_category_id", "VARCHAR(30) DEFAULT NULL"],
    ["tournaments", "vip_role_id", "VARCHAR(30) DEFAULT NULL"],
    ["tournaments", "vip_note", "TEXT DEFAULT NULL"],
    ["tournaments", "schedule_show_staff", "TINYINT NOT NULL DEFAULT 0"],
    // The schedule's own message in a schedule channel, with an optional banner and footer.
    ["tournaments", "schedule_channel_id", "VARCHAR(30) DEFAULT NULL"],
    // The tournament's own category of channels, and its captain-only chat.
    ["tournaments", "discord_category_id", "VARCHAR(30) DEFAULT NULL"],
    ["tournaments", "captain_chat_channel_id", "VARCHAR(30) DEFAULT NULL"],
    // Whether the public channels are shown (private = bot manager role only), and in
    // test mode who "public" means: a role and/or members instead of everyone.
    ["tournaments", "channels_public", "TINYINT NOT NULL DEFAULT 0"],
    ["tournaments", "test_viewer_role_id", "VARCHAR(30) DEFAULT NULL"],
    ["tournaments", "test_viewer_ids", "VARCHAR(600) DEFAULT NULL"],
    // Each match day is one group playing its games back to back from the day's time.
    ["tournament_schedule_sections", "games", "INT NOT NULL DEFAULT 4"],
    ["tournament_schedule_sections", "game_minutes", "INT NOT NULL DEFAULT 40"],
    // The planned stage a section came from ("Quarter finals"), so it can be renamed and
    // still follow the settings. NULL for stages added by hand.
    ["tournament_schedule_sections", "plan_name", "VARCHAR(60) DEFAULT NULL"],
    // Where a live streamed stage is shown (Twitch, YouTube, ...).
    ["tournament_schedule_sections", "stream_url", "VARCHAR(300) DEFAULT NULL"],
    ["tournaments", "schedule_message_id", "VARCHAR(30) DEFAULT NULL"],
    ["tournaments", "schedule_image_url", "VARCHAR(500) DEFAULT NULL"],
    ["tournaments", "schedule_footer", "VARCHAR(100) DEFAULT NULL"],
    // Styled group spaces: results + room-id channels and "-----" divider channels.
    ["tournament_groups", "results_channel_id", "VARCHAR(30) DEFAULT NULL"],
    ["tournament_groups", "room_channel_id", "VARCHAR(30) DEFAULT NULL"],
    ["tournament_groups", "divider_channel_id", "VARCHAR(30) DEFAULT NULL"],
    ["tournament_stages", "end_divider_id", "VARCHAR(30) DEFAULT NULL"],
    // Prize pool (shown on the information message and the winners announcement):
    // a headline total, the prize per place (JSON list of text), extra prizes (one per
    // line) and how prizes are paid out.
    ["tournaments", "prize_total", "VARCHAR(100) DEFAULT NULL"],
    ["tournaments", "prize_places", "TEXT DEFAULT NULL"],
    ["tournaments", "prize_extras", "TEXT DEFAULT NULL"],
    ["tournaments", "prize_note", "TEXT DEFAULT NULL"],
    // Maps for game 1, 2, ... (comma list; repeats when a stage plays more games).
    ["tournaments", "map_rotation", "VARCHAR(300) DEFAULT NULL"],
    // Each group is pinged this many minutes before its first game (0 = off).
    ["tournaments", "reminder_minutes", "INT NOT NULL DEFAULT 30"],
    ["tournament_groups", "reminder_sent_at", "BIGINT DEFAULT NULL"],
    // The "Submit result" message in each group's results channel.
    ["tournament_groups", "submit_message_id", "VARCHAR(30) DEFAULT NULL"],
    // Wrapping up: when the winners were announced (and the message), and when the
    // tournament's channels were archived (read-only).
    ["tournaments", "winners_announced_at", "BIGINT DEFAULT NULL"],
    ["tournaments", "winners_message_id", "VARCHAR(30) DEFAULT NULL"],
    ["tournaments", "archived_at", "BIGINT DEFAULT NULL"],
    // Put on the waitlist by a day-picks draw (no room on its days, or no picks), so a
    // redraw puts it back in the running.
    ["tournament_teams", "draw_bumped", "TINYINT NOT NULL DEFAULT 0"],
    // Staff reminders: the start time each was last sent for, so a moved match day gets new ones.
    ["tournaments", "staff_chat_channel_id", "VARCHAR(30) DEFAULT NULL"],
    ["tournaments", "support_channel_id", "VARCHAR(30) DEFAULT NULL"],
    ["tournaments", "support_message_id", "VARCHAR(30) DEFAULT NULL"],
    ["tournaments", "support_category_id", "VARCHAR(30) DEFAULT NULL"],
    ["tournament_schedule_days", "gaps_warned_for", "BIGINT DEFAULT NULL"],
    ["tournament_schedule_days", "staff_reminded_for", "BIGINT DEFAULT NULL"],
];

async function ensureColumn(db, table, column, definition) {
    const [rows] = await db.execute(`
        SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?
    `, [table, column]);
    if (!rows.length) await db.execute(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

export async function ensureTournamentSchema(db) {
    for (const sql of TABLES) {
        await db.execute(sql);
    }
    for (const [table, column, definition] of COLUMNS) {
        await ensureColumn(db, table, column, definition);
    }
}
