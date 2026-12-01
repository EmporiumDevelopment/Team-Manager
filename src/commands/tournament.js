import { AttachmentBuilder, ChannelType, EmbedBuilder, MessageFlags, SlashCommandBuilder } from "discord.js";
import path from 'path';
import { fileURLToPath } from "url";
import { isBotManager } from "../services/botManager.js";
import { createTournamentChannels, describeChannels } from "../tournament/tournamentChannels.js";
import {
    createTournament, listTournaments, requireTournament, setStatus, setTournamentLogChannel, STATUS_LABELS,
} from "../services/tournament/tournaments.js";
import { TournamentError } from "../services/tournament/db.js";
import { PostError, postSignupMessage, refreshSignupMessage } from "../tournament/discord.js";
import { sendTournamentLog } from "../tournament/log.js";

export default {
    data: new SlashCommandBuilder()
        .setName("tournament")
        .setDescription("Manage tournament information and settings.")
        // Set roles for each team
        .addSubcommand(subcommand =>
            subcommand
                .setName("information")
                .setDescription("Send the information Embed.")
        )
        .addSubcommand(sub => sub
            .setName("create")
            .setDescription("Create a tournament (more settings on the web panel)")
            .addStringOption(o => o.setName("name").setDescription("Tournament name").setRequired(true).setMaxLength(100))
            .addIntegerOption(o => o.setName("max_teams").setDescription("Slots before teams go on the waitlist (default 64)").setMinValue(2).setMaxValue(512))
            .addIntegerOption(o => o.setName("min_teams").setDescription("Teams needed to draw groups (default 16)").setMinValue(2).setMaxValue(512))
            .addIntegerOption(o => o.setName("vip_tickets").setDescription("VIP tickets available (default 0)").setMinValue(0).setMaxValue(512)))
        .addSubcommand(sub => sub
            .setName("post")
            .setDescription("Post the sign-up message with the Register button")
            .addIntegerOption(o => o.setName("tournament").setDescription("Tournament").setRequired(true).setAutocomplete(true))
            .addChannelOption(o => o.setName("channel").setDescription("Where to post it (default: this channel)").addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)))
        .addSubcommand(sub => sub
            .setName("open")
            .setDescription("Open registration: teams can sign up and edit rosters")
            .addIntegerOption(o => o.setName("tournament").setDescription("Tournament").setRequired(true).setAutocomplete(true)))
        .addSubcommand(sub => sub
            .setName("close")
            .setDescription("Close registration: no new teams or roster edits")
            .addIntegerOption(o => o.setName("tournament").setDescription("Tournament").setRequired(true).setAutocomplete(true)))
        .addSubcommand(sub => sub
            .setName("list")
            .setDescription("List this server's tournaments"))
        .addSubcommand(sub => sub
            .setName("logchannel")
            .setDescription("Set the channel for tournament logs (leave empty to use the general bot logs)")
            .addChannelOption(o => o.setName("channel").setDescription("Tournament logs channel").addChannelTypes(ChannelType.GuildText))),

        async execute(interaction) {

            // Check if the interaction is in a guild
            if (!interaction.guild) {
                return interaction.reply({ content: "This command can only be used in a server!", flags: MessageFlags.Ephemeral });
            }

            // Bot managers and anyone with Manage Server can run tournament commands.
            if (!interaction.member.permissions.has("ManageGuild") && !(await isBotManager(interaction.member))) {
                return interaction.reply({ content: "You need the bot manager role or **Manage Server** permission to use this command!", flags: MessageFlags.Ephemeral });
            }

            const subcommand = interaction.options.getSubcommand();

            // handle subcommands
            if(subcommand === "information") {
                return this.sendInformation(interaction);
            }

            try {
                if (subcommand === "create") return await this.create(interaction);
                if (subcommand === "list") return await this.list(interaction);
                if (subcommand === "logchannel") return await this.logChannel(interaction);

                const t = await requireTournament(interaction.options.getInteger("tournament"), interaction.guild.id);
                if (subcommand === "post") return await this.post(interaction, t);
                if (subcommand === "open" || subcommand === "close") {
                    const updated = await setStatus(t, subcommand);
                    await refreshSignupMessage(interaction.client, t.id, t.guild_id).catch(() => {});
                    sendTournamentLog(interaction.client, t.guild_id, `🏆 Registration for **${t.name}** ${subcommand === "open" ? "opened" : "closed"} by <@${interaction.user.id}>.`);
                    return interaction.reply({ content: `**${t.name}** is now: ${STATUS_LABELS[updated.status]}.`, flags: MessageFlags.Ephemeral });
                }
            } catch (error) {
                if (error instanceof TournamentError || error instanceof PostError) {
                    return interaction.reply({ content: `⚠️ ${error.message}`, flags: MessageFlags.Ephemeral });
                }
                throw error;
            }
        },

        async logChannel(interaction) {
            const channel = interaction.options.getChannel("channel");
            if (channel) {
                const perms = channel.permissionsFor(interaction.guild.members.me);
                if (!perms?.has(["ViewChannel", "SendMessages", "EmbedLinks"])) {
                    return interaction.reply({ content: `⚠️ I can't post in <#${channel.id}> (need View Channel, Send Messages, Embed Links).`, flags: MessageFlags.Ephemeral });
                }
            }
            await setTournamentLogChannel(interaction.guild.id, channel?.id ?? null);
            if (channel) sendTournamentLog(interaction.client, interaction.guild.id, `📋 Tournament logs will be posted here (set by <@${interaction.user.id}>).`);
            return interaction.reply({
                content: channel ? `✅ Tournament logs now go to <#${channel.id}>.` : "Tournament logs now go to the general bot logs channel.",
                flags: MessageFlags.Ephemeral,
            });
        },

        async autocomplete(interaction) {
            if (!interaction.guild) return interaction.respond([]);
            const typed = String(interaction.options.getFocused() ?? "").toLowerCase();
            const tournaments = await listTournaments(interaction.guild.id, { activeOnly: true });
            return interaction.respond(tournaments
                .filter(t => t.name.toLowerCase().includes(typed))
                .slice(0, 25)
                .map(t => ({ name: `${t.name} (${STATUS_LABELS[t.status]})`.slice(0, 100), value: t.id })));
        },

        async create(interaction) {
            const t = await createTournament(interaction.guild.id, {
                name: interaction.options.getString("name"),
                max_teams: interaction.options.getInteger("max_teams") ?? undefined,
                min_teams: interaction.options.getInteger("min_teams") ?? undefined,
                vip_tickets: interaction.options.getInteger("vip_tickets") ?? undefined,
            }, interaction.user.id);
            sendTournamentLog(interaction.client, t.guild_id, `🏆 Tournament **${t.name}** created by <@${interaction.user.id}>.`);
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            const channels = describeChannels(await createTournamentChannels(interaction.client, t).catch(error => ({ created: 0, problem: error.message })));
            const panel = process.env.PANEL_URL ? `\nManage it on the panel: ${process.env.PANEL_URL}/g/${t.guild_id}/t/${t.id}` : "";
            return interaction.editReply({
                content: `✅ Created **${t.name}** (draft). ${channels} Next: \`/tournament post\` to put up the sign-up message, then \`/tournament open\` to start registration.${panel}`,
            });
        },

        async list(interaction) {
            const tournaments = await listTournaments(interaction.guild.id);
            if (!tournaments.length) return interaction.reply({ content: "No tournaments yet. Create one with `/tournament create`.", flags: MessageFlags.Ephemeral });
            const lines = tournaments.slice(0, 20).map(t => `**${t.name}** · ${STATUS_LABELS[t.status]} · ${t.accepted_count}/${t.max_teams} teams`);
            return interaction.reply({ content: lines.join("\n"), flags: MessageFlags.Ephemeral });
        },

        async post(interaction, t) {
            const channel = interaction.options.getChannel("channel") ?? interaction.channel;
            await postSignupMessage(interaction.client, t, channel.id);
            sendTournamentLog(interaction.client, t.guild_id, `🏆 Sign-up message for **${t.name}** posted in <#${channel.id}> by <@${interaction.user.id}>.`);
            const hint = t.status === "draft" ? " Registration isn't open yet: use `/tournament open` when you're ready." : "";
            return interaction.reply({ content: `✅ Sign-up message posted in <#${channel.id}>.${hint}`, flags: MessageFlags.Ephemeral });
        },

        async sendInformation(interaction) {

            const __filename = fileURLToPath(import.meta.url);
            const __dirname = path.dirname(__filename);

            const imagePath = path.join(__dirname, '..', '..', 'src', 'assets', 'tournament', '6pm_blue.png');
            const thumbPath = path.join(__dirname, '..', '..', 'src', 'assets', 'tournament', 'point_system.png');
            const informationPath = path.join(__dirname, '..', '..', 'src', 'assets', 'tournament', 'tournament_informations.png');

            const imageAttachment = new AttachmentBuilder(imagePath);
            const thumbnailAttachment = new AttachmentBuilder(thumbPath);

            // generate general embed
            const generalInfoEmbed = await this.generalEmbed();

            // generate roster application embed
            const rosterApplicationInfoEmbed = await this.rosterApplicationEmbed();

            // generate prize pool embed
            const prizePoolInfoEmbed = await this.prizepoolEmbed();

            // generate VIP embed
            const vipInfoEmbed = await this.vipEmbed();

            // send embeds
            await interaction.reply({
                embeds: [generalInfoEmbed, rosterApplicationInfoEmbed, prizePoolInfoEmbed, vipInfoEmbed],
                files: [imageAttachment, thumbnailAttachment, informationPath],
            });

            // send all embeds

            return interaction.followUp({ content: "Tournament information has been sent!", flags: MessageFlags.Ephemeral });
        },

        async generalEmbed() {

            let description = "## GENERAL\n> <:FloraPurpleArrow:1306819764387053691> *Server: EU\n> <:FloraPurpleArrow:1306819764387053691> Mode: TPP Squad\n> <:FloraPurpleArrow:1306819764387053691> 126 Teams\n> <:FloraPurpleArrow:1306819764387053691> 1.1x Zone \n> <:FloraPurpleArrow:1306819764387053691> 2x Loot\n> <:FloraPurpleArrow:1306819764387053691> No sound visualisation*";

            const embed = new EmbedBuilder()
                .setColor("#9d00ff")
                .setThumbnail('attachment://6pm_blue.png')
                .setImage('attachment://point_system.png')
                .setTitle("GOLDEN SUMMER x 6PM ESPORTS")
                .setDescription(description);

            return embed;
        },

        async rosterApplicationEmbed() {

            let description = "## ROSTER APPLICATION\n25.08, 12:00CEST\nin <#1405509095493996615>\n> <:FloraPurpleArrow:1306819764387053691> 3 Players need to be tagged!\n```Format:\nTeam Name:\nTeam Tag:\nTeam Manager: @manager\n\nP1: IGN | ID | @discord tag\nP2: IGN | ID | @discord tag\nP3: IGN | ID | @discord tag\nP4: IGN | ID\nP5: IGN | ID\nP6: IGN | ID\n\n+LOGO PNG```\n\n## REGISTRATION\nEach game day at 12:00CEST\nin <#1405508747089940580> ```Format:\n %register\nTeam Name\nTeam Tag\n@Team Manager```\n> <:FloraPurpleArrow:1306819764387053691> First 16 Teams will receive slot\n> <:FloraPurpleArrow:1306819764387053691> Waitlist will open at 18:30CEST\nTeams are permitted to play more than one group stage, as long as they didn't qualify to a further stage yet.\n\n## CONFIRMATION\n13:00 – 18:00CEST\nin slot-channel\n> <:FloraPurpleArrow:1306819764387053691> If you fail to confirm until 18:00CEST, your slot will be removed";

            const embed = new EmbedBuilder()
                .setColor("#9d00ff")
                .setDescription(description)
                .setImage('attachment://tournament_informations.png');

                return embed;
        },

        async prizepoolEmbed() {

            let description = "## PRIZE POOL\nCashprize: 150€\nAdditional: 7 x 325 UC \n\n> <a:6pmfirst:1408180821071892561> 50€\n> <a:6pmsecond:1408180862796824587> 30€\n> <a:6pmthird:1408180952223580282> 20€\n> \n> *10€ for each map-winner in finals!*\n> *325 UC for overall MVP in each qualifier!*\n\n*Any and all cashprizes will be payed out __via PayPal only__ to the manager within two weeks of winning!*\n-# *Any prizes will cease to exist if you don't claim them within two weeks of winning. This includes cases like not providing us with a valid PayPal-Account, not contacting us, and other errors from the clients side. Errors from the organisers are excluded.*";

            const embed = new EmbedBuilder()
                .setColor("#9d00ff")
                .setDescription(description);

            return embed;
        },

        async vipEmbed() {

            let description = "## VIP-SLOTS\nGet a secured slot! No roster needed!\n\n> Groupstage: 1.5€\n> Quarterfinal: 3€\n> Semifinal: 6€\n> Final: 9€\n\n*Open ticket in https://discord.com/channels/1248582433104724020/1248596212979077191 if you are interested!*\n-# *Payment will only be taken via PayPal!*";

            const embed = new EmbedBuilder()
                .setColor("#9d00ff")
                .setDescription(description)
                .setFooter({ text: "by Festina x 6pm Esports" });

            return embed;
        },

    development: false
}