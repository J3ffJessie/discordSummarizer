const registerHandler = require('../interactionCreate');

function setup(command) {
  let handler;
  registerHandler({
    on: (_event, fn) => { handler = fn; },
    commands: new Map([['slow', command]]),
    services: {},
  });
  return (userId, guildId = 'g1') => {
    const interaction = {
      commandName: 'slow',
      guildId,
      user: { id: userId },
      isStringSelectMenu: () => false,
      isModalSubmit: () => false,
      isButton: () => false,
      isChatInputCommand: () => true,
      reply: jest.fn().mockResolvedValue(undefined),
    };
    return handler(interaction).then(() => interaction);
  };
}

describe('command cooldowns', () => {
  afterEach(() => jest.restoreAllMocks());

  it('should block a repeat within the window, per user and server', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const command = { cooldownSeconds: 60, execute: jest.fn().mockResolvedValue(undefined) };
    const run = setup(command);

    await run('u1');
    now.mockReturnValue(1_020_000);
    const blocked = await run('u1');
    expect(command.execute).toHaveBeenCalledTimes(1);
    expect(blocked.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('40s'), ephemeral: true })
    );

    await run('u2');
    await run('u1', 'g2');
    expect(command.execute).toHaveBeenCalledTimes(3);

    now.mockReturnValue(1_060_000);
    await run('u1');
    expect(command.execute).toHaveBeenCalledTimes(4);
  });

  it('should not limit commands without a cooldown', async () => {
    const command = { execute: jest.fn().mockResolvedValue(undefined) };
    const run = setup(command);
    await run('u1');
    await run('u1');
    expect(command.execute).toHaveBeenCalledTimes(2);
  });
});
