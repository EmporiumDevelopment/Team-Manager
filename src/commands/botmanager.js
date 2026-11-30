import { EmbedBuilder, MessageFlags, PermissionFlagsBits, SlashCommandBuilder } from "discord.js";
import { getManagerRoleId, setManagerRoleId } from "../services/botManager.js";
import { sendLogEmbed } from "../utils/logger.js";

// /botmanager: sets the role whose members can log in to the web panel and manage
// tournaments. Only server administrators can change it.
export default {
    data: new SlashCommandBuilder()
        .setName("botmanager")
        .setDescription("Set who can manage the bot and log in to the web panel.")
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
        .addSubcommand(sub => sub
            .setName("role")
            .setDescription("Set the bot manager role")
            .addRoleOption(option => option.setName("role").setDescription("Members with this role can use the web panel").setRequired(true)))
        .addSubcommand(sub => sub
            .setName("clear")
            .setDescription("Remove the bot manager role (nobody can log in to the panel)"))
        .addSubcommand(sub => sub
            .setName("info")
            .setDescription("Show the bot manager role and the web panel link")),

    async execute(interaction) {
        if (!interaction.guild) {
            return interaction.reply({ content: "This command can only be used in a server!", flags: MessageFlags.Ephemeral });
        }
        if (!interaction.member.permissions.has(PermissionFlagsBits.Administrator)) {
            return interaction.reply({ content: "You need the **Administrator** permission to manage this.", flags: MessageFlags.Ephemeral });
        }

        const sub = interaction.options.getSubcommand();
        const guildId = interaction.guild.id;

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
        const panelUrl = process.env.PANEL_URL;
        const embed = new EmbedBuilder()
            .setTitle("Bot manager")
            .setColor(0x5865F2)
            .addFields(
                { name: "Role", value: roleId ? `<@&${roleId}>` : "Not set — use `/botmanager role`" },
                { name: "Web panel", value: panelUrl || "Not configured (PANEL_URL isn't set)" },
            );
        return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
    },

    development: false,
};
