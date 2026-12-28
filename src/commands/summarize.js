const { SlashCommandBuilder, PermissionFlagsBits } = require('discord.js');

module.exports = {
  cooldownSeconds: 60,
  data: new SlashCommandBuilder()
    .setName('summarize')
    .setDescription('Summarize recent messages in this channel')
    .toJSON(),
  async execute(interaction, services) {
    // The bot can read history the caller may not be allowed to, so check the caller's own permissions.
    const canRead = interaction.memberPermissions?.has([
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.ReadMessageHistory,
    ]);
    if (!canRead) {
      await interaction.reply({
        content: '❌ You need permission to read this channel\'s message history to summarize it.',
        ephemeral: true,
      });
      return;
    }

    await interaction.deferReply({ ephemeral: true });
    try {
      const messages = await interaction.channel.messages.fetch({ limit: 100 });
      const formattedMessages = messages
        .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
        .map((msg) => `${msg.member?.displayName || msg.author.username}: ${msg.content}`)
        .join('\n');

      const summary = await services.summarizationService.summarizeMessages(formattedMessages, interaction.guildId);
      const chunks = summary.match(/[\s\S]{1,1900}/g) || ['No summary available.'];

      for (const chunk of chunks) {
        await interaction.user.send(chunk);
      }

      await interaction.editReply({ content: '✅ Summary sent to your DMs!' });
    } catch (err) {
      console.error('summarize command error:', err?.message || err);
      await interaction.editReply({ content: '❌ Failed to summarize messages.' });
    }
  },
};
