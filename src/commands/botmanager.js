import { EmbedBuilder, MessageFlags, PermissionFlagsBits, SlashCommandBuilder } from "discord.js";
import { getManagerRoleId, setManagerRoleId } from "../services/botManager.js";
import { canSetMaster, getMasterId, isDeveloper, setMasterId } from "../services/panelAccess.js";
import { sendLogEmbed } from "../utils/logger.js";

// /botmanager: the bot manager role (full panel access while a server has no master)
// and the panel master, who decides on the panel's Staff page who else gets in and
// what they may do. The role needs Administrator; the master is set by the server
// owner, the current master or the bot's developer.
export default {
    data: new SlashCommandBuilder()
        .setName("botmanager")
        .setDescription("Set who can manage the bot and log in to the web panel.")
        .addSubcommand(sub => sub
            .setName("role")
            .setDescription("Set the bot manager role")
            .addRoleOption(option => option.setName("role").setDescription("Members with this role can use the web panel").setRequired(true)))
        .addSubcommand(sub => sub
            .setName("clear")
            .setDescription("Remove the bot manager role (nobody can log in to the panel)"))
        .addSubcommand(sub => sub
            .setName("master")
            .setDescription("Set (or hand over) the web panel master for this server")
            .addUserOption(option => option.setName("user").setDescription("The new master: full access, manages panel staff").setRequired(true)))
        .addSubcommand(sub => sub
            .setName("info")
            .setDescription("Show the bot manager role and the web panel link")),

    async execute(interaction) {
        if (!interaction.guild) {
            return interaction.reply({ content: "This command can only be used in a server!", flags: MessageFlags.Ephemeral });
        }
        const sub = interaction.options.getSubcommand();
        const guildId = interaction.guild.id;

        if (sub === "master") {
            if (!(await canSetMaster(interaction.guild, interaction.user.id))) {
                return interaction.reply({ content: "Only the server owner or the current panel master can set the master.", flags: MessageFlags.Ephemeral });
            }
            const user = interaction.options.getUser("user");
            if (user.bot) return interaction.reply({ content: "A bot can't be the panel master.", flags: MessageFlags.Ephemeral });
            const member = await interaction.guild.members.fetch(user.id).catch(() => null);
            if (!member) return interaction.reply({ content: "That person isn't in this server.", flags: MessageFlags.Ephemeral });
            const previous = await getMasterId(guildId);
            await setMasterId(guildId, user.id);
            sendLogEmbed(guildId, `👑 Panel master set to <@${user.id}>${previous ? ` (was <@${previous}>)` : ""} by <@${interaction.user.id}>.`);
            const first = previous ? "" : "\nFrom now on only the master and the staff they add on the panel's **Staff** page can use the panel; the bot manager role alone no longer gives access.";
            return interaction.reply({ content: `✅ <@${user.id}> is now the panel master for this server.${first}`, flags: MessageFlags.Ephemeral });
        }

        const admin = interaction.member.permissions.has(PermissionFlagsBits.Administrator) || isDeveloper(interaction.user.id);
        if (sub !== "info" && !admin) {
            return interaction.reply({ content: "You need the **Administrator** permission to manage this.", flags: MessageFlags.Ephemeral });
        }

        if (sub === "role") {
            const role = interaction.options.getRole("role");
            if (role.id === guildId) {
                return interaction.reply({ content: "Pick a specific role, not @everyone.", flags: MessageFlags.Ephemeral });
            }
            if (role.managed) {
                return interaction.reply({ content: "That role belongs to an integration and can't be given to people. Pick another.", flags: MessageFlags.Ephemeral });
            }
            await setManagerRoleId(guildId, role.id);
            sendLogEmbed(guildId, `🛡️ Bot manager role set to <@&${role.id}> by <@${interaction.user.id}>.`);
            return interaction.reply({ content: `✅ Members with <@&${role.id}> can now log in to the web panel and manage tournaments.`, flags: MessageFlags.Ephemeral });
        }

        if (sub === "clear") {
            await setManagerRoleId(guildId, null);
            sendLogEmbed(guildId, `🛡️ Bot manager role cleared by <@${interaction.user.id}>.`);
            return interaction.reply({ content: "Bot manager role removed. Nobody can log in to the web panel for this server until a role is set.", flags: MessageFlags.Ephemeral });
        }

        const roleId = await getManagerRoleId(guildId);
        const masterId = await getMasterId(guildId);
        const panelUrl = process.env.PANEL_URL;
        const embed = new EmbedBuilder()
            .setTitle("Bot manager")
            .setColor(0x5865F2)
            .addFields(
                { name: "Panel master", value: masterId ? `<@${masterId}>` : "Not set (the server owner sets one with `/botmanager master`)" },
                { name: "Role", value: roleId ? `<@&${roleId}>${masterId ? " (no panel access on its own while a master is set)" : ""}` : "Not set — use `/botmanager role`" },
                { name: "Web panel", value: panelUrl || "Not configured (PANEL_URL isn't set)" },
            );
        return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
    },

    development: false,
};
