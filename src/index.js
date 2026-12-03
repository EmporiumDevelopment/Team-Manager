import { Client, Events, GatewayIntentBits, REST, Routes } from 'discord.js';
import dotenv from 'dotenv';
import { isScrimButton, handleScrimButton } from "./utils/scrimAvailability.js";
import CommandHandler from './handlers/commandHandler.js';
import { handleMemberLeave } from './handlers/roster/playerHandler.js';
import { scheduleScrims } from './utils/scrimScheduler.js';
import { startTikTokWatcher } from './utils/tiktok/tiktokNotifier.js';
import { isPageButton, handlePageButton } from './utils/pagination.js';
import { announcePendingUpdate } from './utils/updateNotice.js';
import { sendLogEmbed } from './utils/logger.js';
import { executeQuery, databaseReady } from './database.js';
import "./utils/schedule/scheduleTasks.js"
import { isScheduleButton, handleScheduleButton } from './utils/schedule/scheduleAvailability.js';
import { isProfileInteraction, handleProfileInteraction } from './utils/profileEditor.js';
import { isAnnouncementInteraction, handleAnnouncementInteraction } from './utils/announcementComposer.js';
import { safeReply } from './utils/interactionReply.js';
import { isTournamentInteraction, handleTournamentInteraction } from './tournament/registration.js';
import { attachTournamentDiscord } from './tournament/discord.js';
import { startTournamentScheduler } from './tournament/scheduler.js';
import { attachCheckIn, isCheckInInteraction, handleCheckInInteraction } from './tournament/checkin.js';
import { isCaptainTransferInteraction, handleCaptainTransferInteraction } from './tournament/captainTransfer.js';
import { isVipInteraction, handleVipInteraction } from './tournament/vipTickets.js';
import { isSupportInteraction, handleSupportInteraction } from './tournament/supportTickets.js';
import { attachPicks, isPickInteraction, handlePickInteraction } from './tournament/picks.js';
import { isGroupListInteraction, handleGroupListInteraction } from './tournament/groupSpaces.js';
import { startPanel } from './panel/server.js';
import { revokeUserSessions } from './panel/auth.js';
import { getManagerRoleId } from './services/botManager.js';
import { startBackups } from './services/backups.js';
import { startErrorAlerts } from './utils/errorAlerts.js';

dotenv.config({ path: './src/.env' });

const rest = new REST({ version: '10' }).setToken(process.env.TOKEN);
const testServerId = process.env.TEST_SERVER_ID;
const testGuildIds = process.env.TEST_GUILD_IDS ? process.env.TEST_GUILD_IDS.split(',').map(s => s.trim()).filter(Boolean) : (testServerId ? [testServerId] : []);

const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMembers,
        // Needed for MessageDelete (roster embed deletion detection). Message
        // content is never read, so the privileged MessageContent intent isn't requested.
        GatewayIntentBits.GuildMessages,
    ]
});

startErrorAlerts(client);

client.announcementTypeCache = new Map();
client.announcementProgressCache = new Map();

const commandHandler = new CommandHandler(client);

// Availability uses buttons, which carry their message with the interaction, so
// there's no need to pre-fetch scrim/schedule messages into the cache on startup.
client.once(Events.ClientReady, () => {
    console.log(`Bot is online!`);
    scheduleScrims(client);
    startTikTokWatcher(client);
    announcePendingUpdate(client).catch(error => console.error("[updater] Update notice failed:", error));
    attachTournamentDiscord(client);
    attachCheckIn(client);
    attachPicks(client);
    startTournamentScheduler(client);
    startBackups();
    try {
        startPanel(client);
    } catch (error) {
        console.error("[panel] Failed to start:", error);
    }
});

// Losing the bot manager role ends that person's web panel sessions straight away.
client.on(Events.GuildMemberUpdate, async (oldMember, newMember) => {
    try {
        const roleId = await getManagerRoleId(newMember.guild.id);
        if (roleId && oldMember.roles.cache.has(roleId) && !newMember.roles.cache.has(roleId)) {
            await revokeUserSessions(newMember.id);
        }
    } catch (error) {
        console.error("Error checking bot manager role change:", error);
    }
});

// Default settings rows for a newly joined guild. Each insert is independent so one
// failure doesn't stop the rest.
const DEFAULT_SETTINGS_TABLES = [
    "roster_settings",
    "mixed_scrim_settings",
    "female_scrim_settings",
    "clan_scrim_settings",
    "log_settings",
    "announcement_settings",
    "tournament_settings",
];

client.on("guildCreate", async (guild) => {

    console.log(`Joined new guild: ${guild.id} - ${guild.name}, setting up default data in database...`);

    for (const table of DEFAULT_SETTINGS_TABLES) {
        try {
            await executeQuery(`INSERT INTO ${table} (guild_id) VALUES (?) ON DUPLICATE KEY UPDATE guild_id = guild_id;`, [guild.id]);
        } catch (error) {
            console.error(`Error initializing ${table} for guild ${guild.id}:`, error);
        }
    }

    console.log(`Default settings applied for guild: ${guild.id}`);
});

client.on(Events.MessageDelete, async (message) => {
    try {
        if (!message.guild) return; // ignore DM deletions

        // Roster channel + tracked message live in roster_settings, not a
        // separate "channels" table (which doesn't exist).
        const rosterSettings = await executeQuery(`
            SELECT channel_id, message_id FROM roster_settings WHERE guild_id = ?
        `, [message.guild.id]);

        const settings = rosterSettings[0];
        if (!settings?.channel_id || message.channelId !== settings.channel_id) return;

        // The tracked roster embed was deleted — clear the stored ID and notify.
        if (settings.message_id && settings.message_id === message.id) {
            await executeQuery(`
                UPDATE roster_settings SET message_id = NULL WHERE guild_id = ?
            `, [message.guild.id]);
            sendLogEmbed(message.guild.id, `Roster embed deleted. Use /roster fix to restore it.`);
        }
    } catch (error) {
        console.error("Error handling roster message deletion:", error);
    }
});

client.on(Events.InteractionCreate, async interaction => {

    // Handle slash commands
    if (interaction.isChatInputCommand()) {
        return commandHandler.handleInteraction(interaction);
    }

    // Slash command option suggestions (e.g. picking a tournament)
    if (interaction.isAutocomplete()) {
        const command = commandHandler.commands.get(interaction.commandName);
        try {
            if (command?.autocomplete) await command.autocomplete(interaction);
        } catch (error) {
            console.error(`Autocomplete failed for /${interaction.commandName}:`, error);
            await interaction.respond([]).catch(() => {});
        }
        return;
    }

    // Tournament check-in button in a group's announcements channel
    if (interaction.isButton() && isCheckInInteraction(interaction.customId)) {
        try {
            return await handleCheckInInteraction(interaction);
        } catch (error) {
            console.error("Error handling check-in:", error);
            return safeReply(interaction, "Something went wrong checking in. The error has been logged.");
        }
    }

    // The groups announcement: page through the groups (privately, starting on your own)
    if (interaction.isButton() && isGroupListInteraction(interaction.customId)) {
        try {
            return await handleGroupListInteraction(interaction);
        } catch (error) {
            console.error("Error showing the groups:", error);
            return safeReply(interaction, "Something went wrong showing the groups. The error has been logged.");
        }
    }

    // Day picks: a captain presses a group (day) their team can play
    if (interaction.isButton() && isPickInteraction(interaction.customId)) {
        try {
            return await handlePickInteraction(interaction);
        } catch (error) {
            console.error("Error handling a day pick:", error);
            return safeReply(interaction, "Something went wrong saving your pick. The error has been logged.");
        }
    }

    // Captains sending a game result (button in the group's results channel, then its form)
    // Captains used to send in results from a "Submit result" message in their group's
    // results channel. Staff enter results now: an old message's button says so and the
    // message goes.
    if ((interaction.isButton() || interaction.isModalSubmit()) && /^tresultm?:/.test(interaction.customId)) {
        await safeReply(interaction, "Results are entered by the staff now, so you don't need to send them in.");
        if (interaction.message?.author?.id === client.user.id) await interaction.message.delete().catch(() => {});
        return;
    }

    // Contact staff: its button, form and the ticket's Close button
    if ((interaction.isButton() || interaction.isModalSubmit()) && isSupportInteraction(interaction.customId)) {
        try {
            return await handleSupportInteraction(interaction);
        } catch (error) {
            console.error("Error handling a support ticket:", error);
            return safeReply(interaction, "Something went wrong contacting the staff. The error has been logged.");
        }
    }

    // VIP slot sales: Buy VIP slot, and Mark paid / Close in the ticket channel
    if (interaction.isButton() && isVipInteraction(interaction.customId)) {
        try {
            return await handleVipInteraction(interaction);
        } catch (error) {
            console.error("Error handling VIP ticket:", error);
            return safeReply(interaction, "Something went wrong with the VIP ticket. The error has been logged.");
        }
    }

    // Captain transfer request: Accept / Decline (in DMs or under My team)
    if (interaction.isButton() && isCaptainTransferInteraction(interaction.customId)) {
        try {
            return await handleCaptainTransferInteraction(interaction);
        } catch (error) {
            console.error("Error handling captain transfer:", error);
            return safeReply(interaction, "Something went wrong with that captain request. The error has been logged.");
        }
    }

    // Tournament sign-up message and the captain's registration / roster wizard
    if ((interaction.isMessageComponent() || interaction.isModalSubmit())
        && isTournamentInteraction(interaction.customId)) {
        try {
            return await handleTournamentInteraction(interaction);
        } catch (error) {
            console.error("Error handling tournament interaction:", error);
            return safeReply(interaction, "Something went wrong with the tournament sign-up. The error has been logged.");
        }
    }

    // Handle availability button clicks (scrims + schedule events)
    if (interaction.isButton()) {
        try {
            if (isScrimButton(interaction.customId)) return await handleScrimButton(interaction);
            if (isScheduleButton(interaction.customId)) return await handleScheduleButton(interaction);
            if (isPageButton(interaction.customId)) return await handlePageButton(interaction);
        } catch (error) {
            console.error("Error handling button interaction:", error);
        }
    }

    // Profile editor: its buttons, rank menu and pop-up forms
    if ((interaction.isButton() || interaction.isStringSelectMenu() || interaction.isModalSubmit())
        && isProfileInteraction(interaction.customId)) {
        try {
            return await handleProfileInteraction(interaction);
        } catch (error) {
            console.error("Error handling profile editor interaction:", error);
            return safeReply(interaction, "Something went wrong while editing this profile.");
        }
    }

    // Announcement composer: its buttons, channel/role/colour menus and pop-up forms
    if ((interaction.isMessageComponent() || interaction.isModalSubmit())
        && isAnnouncementInteraction(interaction.customId)) {
        try {
            return await handleAnnouncementInteraction(interaction);
        } catch (error) {
            console.error("Error handling announcement composer interaction:", error);
            return safeReply(interaction, "Something went wrong in the announcement composer.");
        }
    }
});

client.on(Events.GuildMemberRemove, async (member) => {
    return handleMemberLeave(member);
});

async function setup() {

    const commands = [...commandHandler.commands.values()]
    .filter(cmd => cmd.data && cmd.data.name)
    .map(cmd => ({
        data: cmd.data.toJSON(),
        development: cmd.development || false
    }));

    try {
        console.log('Registering global commands...');

        const globalCommands = commands
            .filter(cmd => !cmd.development)
            .map(cmd => cmd.data);

        if(globalCommands.length > 0) {
            await rest.put(
                Routes.applicationCommands(process.env.CLIENT_ID),
                { body: globalCommands }
            );
        }

        const guildCommands = commands
            .filter(cmd => cmd.development)
            .map(cmd => cmd.data);

        if (guildCommands.length > 0) {
            if (testGuildIds.length === 0) {
                console.log('No test guild IDs provided; skipping guild command registration.');
            } else {
                console.log(`Registering guild commands to ${testGuildIds.length} test guild(s)...`);
                for (const gid of testGuildIds) {
                    try {
                        await rest.put(
                            Routes.applicationGuildCommands(process.env.CLIENT_ID, gid),
                            { body: guildCommands }
                        );
                        console.log(`Registered guild commands to ${gid}`);
                    } catch (err) {
                        console.error(`Failed to register guild commands to ${gid}:`, err);
                    }
                }
            }
        }
    } catch (error) {
        console.error('Command Registration Failed:', error);
    }

    await databaseReady;
    await client.login(process.env.TOKEN);
}

// loadCommands() imports every command file asynchronously; registering before it
// finished is why commands used to go missing without a startup delay. Not awaited
// at top level: command modules import this file, and a top-level await here would
// deadlock that import cycle.
commandHandler.loadCommands()
    .then(setup)
    .catch(error => console.error("Startup failed:", error));

export default client;
