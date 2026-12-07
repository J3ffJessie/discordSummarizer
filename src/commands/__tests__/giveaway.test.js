const giveawayCmd = require('../giveaway');

function makeInteraction({ sub = 'start', title = 'My Giveaway', prize = 'A Prize', guildId = 'g1', canManage = true } = {}) {
  return {
    guildId,
    user: { id: 'host1', username: 'host' },
    memberPermissions: { has: jest.fn().mockReturnValue(canManage) },
    member: { displayName: 'Host' },
    options: {
      getSubcommand: jest.fn().mockReturnValue(sub),
      getString: jest.fn((name) => (name === 'title' ? title : prize)),
    },
    client: {
      channels: { fetch: jest.fn().mockResolvedValue({
        messages: { fetch: jest.fn().mockResolvedValue({ edit: jest.fn().mockResolvedValue(undefined) }) },
      }) },
    },
    reply: jest.fn().mockResolvedValue({ id: 'msg1', channelId: 'ch1' }),
    followUp: jest.fn().mockResolvedValue(undefined),
  };
}

function makeServices(existing = null) {
  return {
    giveawayService: {
      get: jest.fn().mockReturnValue(existing),
      create: jest.fn().mockReturnValue({ id: 'ga1', token: 'tok1', title: 'My Giveaway', messageId: null, channelId: null }),
      end: jest.fn().mockReturnValue(existing),
    },
    guildConfigService: { isAdmin: jest.fn().mockReturnValue(false) },
  };
}

describe('/giveaway command', () => {
  beforeEach(() => jest.clearAllMocks());

  it('should require Manage Server by default', () => {
    expect(giveawayCmd.data.default_member_permissions).toBe(String(1n << 5n));
  });

  describe('permissions', () => {
    it('should refuse members without Manage Server who are not bot admins', async () => {
      const interaction = makeInteraction({ sub: 'start', canManage: false });
      const services = makeServices(null);
      await giveawayCmd.execute(interaction, services);
      expect(services.giveawayService.create).not.toHaveBeenCalled();
      expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true, content: expect.stringContaining('Manage Server') }));
    });

    it('should allow configured bot admins without Manage Server', async () => {
      const interaction = makeInteraction({ sub: 'start', canManage: false });
      const services = makeServices(null);
      services.guildConfigService.isAdmin.mockReturnValue(true);
      await giveawayCmd.execute(interaction, services);
      expect(services.giveawayService.create).toHaveBeenCalled();
    });

    it('should not allow ending a giveaway without permission', async () => {
      const interaction = makeInteraction({ sub: 'end', canManage: false });
      const services = makeServices({ active: true });
      await giveawayCmd.execute(interaction, services);
      expect(services.giveawayService.end).not.toHaveBeenCalled();
    });
  });

  describe('start subcommand', () => {
    it('should reply with an embed and follow up with host link when no active giveaway', async () => {
      const interaction = makeInteraction({ sub: 'start' });
      const services = makeServices(null);
      await giveawayCmd.execute(interaction, services);
      expect(services.giveawayService.create).toHaveBeenCalledWith('g1', 'host1', 'My Giveaway', 'A Prize');
      expect(interaction.reply).toHaveBeenCalled();
      expect(interaction.followUp).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true }));
      // Host token travels in the URL fragment, not the query string
      const { content } = interaction.followUp.mock.calls[0][0];
      expect(content).toContain('#token=tok1');
      expect(content).not.toContain('&token=');
    });

    it('should reject start when a giveaway is already active', async () => {
      const interaction = makeInteraction({ sub: 'start' });
      const services = makeServices({ active: true });
      await giveawayCmd.execute(interaction, services);
      expect(services.giveawayService.create).not.toHaveBeenCalled();
      expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true, content: expect.stringContaining('already running') }));
    });
  });

  describe('end subcommand', () => {
    it('should reply with confirmation when giveaway is ended', async () => {
      const interaction = makeInteraction({ sub: 'end' });
      const services = makeServices({ active: true, title: 'My Giveaway', messageId: null, channelId: null });
      services.giveawayService.end.mockReturnValue({ active: false, title: 'My Giveaway', messageId: null, channelId: null });
      await giveawayCmd.execute(interaction, services);
      expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('ended') }));
    });

    it('should reply with error when no active giveaway to end', async () => {
      const interaction = makeInteraction({ sub: 'end' });
      const services = makeServices(null);
      services.giveawayService.end.mockReturnValue(null);
      await giveawayCmd.execute(interaction, services);
      expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('No active') }));
    });
  });
});
