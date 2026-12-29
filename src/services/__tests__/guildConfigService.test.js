jest.mock('../../utils/helpers', () => ({ ensureDataDir: jest.fn(() => '/mock') }));
jest.mock('better-sqlite3', () => {
  const RealDB = jest.requireActual('better-sqlite3');
  return jest.fn(() => new RealDB(':memory:'));
});

const { GuildConfigService, DASHBOARD_TOKEN_TTL_MS, decryptConfigRow } = require('../guildConfigService');

describe('GuildConfigService', () => {
  let service;

  beforeEach(() => {
    service = new GuildConfigService();
  });

  afterEach(() => {
    service.db.close();
  });

  describe('getConfig', () => {
    it('should return null for unknown guild', () => {
      expect(service.getConfig('g1')).toBeNull();
    });
  });

  describe('upsertConfig', () => {
    it('should insert a new config row', () => {
      const config = service.upsertConfig('g1', { summary_enabled: 1, summary_channel_id: 'ch1' });
      expect(config.guild_id).toBe('g1');
      expect(config.summary_enabled).toBe(1);
      expect(config.summary_channel_id).toBe('ch1');
    });

    it('should update an existing config row', () => {
      service.upsertConfig('g1', { summary_enabled: 0 });
      const updated = service.upsertConfig('g1', { summary_enabled: 1 });
      expect(updated.summary_enabled).toBe(1);
    });

    it('should not overwrite other fields on partial update', () => {
      service.upsertConfig('g1', { summary_channel_id: 'ch1', coffee_enabled: 1 });
      const updated = service.upsertConfig('g1', { summary_channel_id: 'ch2' });
      expect(updated.coffee_enabled).toBe(1);
    });
  });

  describe('getAllWithSummaryEnabled', () => {
    it('should return only guilds with summary_enabled = 1', () => {
      service.upsertConfig('g1', { summary_enabled: 1 });
      service.upsertConfig('g2', { summary_enabled: 0 });
      service.upsertConfig('g3', { summary_enabled: 1 });
      const results = service.getAllWithSummaryEnabled();
      expect(results.map(r => r.guild_id)).toEqual(expect.arrayContaining(['g1', 'g3']));
      expect(results.map(r => r.guild_id)).not.toContain('g2');
    });
  });

  describe('getAllWithCoffeeEnabled', () => {
    it('should return only guilds with coffee_enabled = 1', () => {
      service.upsertConfig('g1', { coffee_enabled: 1 });
      service.upsertConfig('g2', { coffee_enabled: 0 });
      const results = service.getAllWithCoffeeEnabled();
      expect(results.map(r => r.guild_id)).toContain('g1');
      expect(results.map(r => r.guild_id)).not.toContain('g2');
    });
  });

  describe('admin management', () => {
    it('should return empty array for getAdminIds when no admins set', () => {
      service.upsertConfig('g1', {});
      expect(service.getAdminIds('g1')).toEqual([]);
    });

    it('should add an admin', () => {
      service.upsertConfig('g1', {});
      const ids = service.addAdmin('g1', 'u1');
      expect(ids).toContain('u1');
      expect(service.isAdmin('g1', 'u1')).toBe(true);
    });

    it('should not duplicate admin on repeated add', () => {
      service.upsertConfig('g1', {});
      service.addAdmin('g1', 'u1');
      const ids = service.addAdmin('g1', 'u1');
      expect(ids.filter(id => id === 'u1')).toHaveLength(1);
    });

    it('should remove an admin', () => {
      service.upsertConfig('g1', {});
      service.addAdmin('g1', 'u1');
      service.addAdmin('g1', 'u2');
      const ids = service.removeAdmin('g1', 'u1');
      expect(ids).not.toContain('u1');
      expect(ids).toContain('u2');
    });

    it('isAdmin should return false for unknown user', () => {
      service.upsertConfig('g1', {});
      expect(service.isAdmin('g1', 'unknown')).toBe(false);
    });
  });

  describe('dashboard token', () => {
    it('should generate and validate a dashboard token', () => {
      service.upsertConfig('g1', {});
      const token = service.generateDashboardToken('g1');
      expect(token).toBeTruthy();
      expect(service.validateDashboardToken('g1', token)).toBe(true);
    });

    it('should reject wrong token', () => {
      service.upsertConfig('g1', {});
      service.generateDashboardToken('g1');
      expect(service.validateDashboardToken('g1', 'bad-token')).toBe(false);
    });

    it('should return false for null token', () => {
      service.upsertConfig('g1', {});
      expect(service.validateDashboardToken('g1', null)).toBe(false);
    });

    it('should store only a hash of the token', () => {
      const token = service.generateDashboardToken('g1');
      const stored = service.getConfig('g1').dashboard_token;
      expect(stored).not.toBe(token);
      expect(stored).toMatch(/^[0-9a-f]{64}$/);
    });

    it('should expire tokens after the TTL', () => {
      const token = service.generateDashboardToken('g1');
      service.upsertConfig('g1', { dashboard_token_exp: new Date(Date.now() - 1000).toISOString() });
      expect(service.validateDashboardToken('g1', token)).toBe(false);
    });

    it('should invalidate the previous token when a new one is generated', () => {
      const first = service.generateDashboardToken('g1');
      const second = service.generateDashboardToken('g1');
      expect(service.validateDashboardToken('g1', first)).toBe(false);
      expect(service.validateDashboardToken('g1', second)).toBe(true);
    });

    it('should expire within a few hours', () => {
      service.generateDashboardToken('g1');
      const exp = new Date(service.getConfig('g1').dashboard_token_exp).getTime();
      expect(exp - Date.now()).toBeLessThanOrEqual(DASHBOARD_TOKEN_TTL_MS);
      expect(DASHBOARD_TOKEN_TTL_MS).toBeLessThan(24 * 60 * 60 * 1000);
    });
  });

  describe('insert with non-default columns', () => {
    it('should keep fields outside the INSERT column list on first write', () => {
      const cfg = service.upsertConfig('g1', { summ_provider: 'openai', summary_enabled: 1 });
      expect(cfg.summ_provider).toBe('openai');
      expect(cfg.summary_enabled).toBe(1);
    });
  });

  describe('getAllInstallerUserIds', () => {
    it('should return unique installer user ids', () => {
      // Two-step: INSERT then UPDATE so installer_user_id goes through the UPDATE path
      service.upsertConfig('g1', {});
      service.upsertConfig('g1', { installer_user_id: 'u1' });
      service.upsertConfig('g2', {});
      service.upsertConfig('g2', { installer_user_id: 'u2' });
      service.upsertConfig('g3', {});
      service.upsertConfig('g3', { installer_user_id: 'u1' });
      const ids = service.getAllInstallerUserIds();
      expect(ids).toContain('u1');
      expect(ids).toContain('u2');
    });
  });

  describe('encryption at rest', () => {
    let enc;
    beforeEach(() => { enc = new GuildConfigService({ encryptionKey: 'test-key' }); });
    afterEach(() => enc.db.close());

    it('should store secrets encrypted and return them decrypted', () => {
      enc.upsertConfig('g1', { summ_api_key: 'sk-secret', youtube_refresh_token: 'rt-secret', summ_model: 'm' });
      const raw = enc.db.prepare('SELECT * FROM guild_config WHERE guild_id = ?').get('g1');
      expect(raw.summ_api_key).toMatch(/^enc:v1:/);
      expect(raw.youtube_refresh_token).toMatch(/^enc:v1:/);
      expect(raw.summ_api_key).not.toContain('sk-secret');
      expect(raw.summ_model).toBe('m');
      const cfg = enc.getConfig('g1');
      expect(cfg.summ_api_key).toBe('sk-secret');
      expect(cfg.youtube_refresh_token).toBe('rt-secret');
      expect(enc.getAll()[0].summ_api_key).toBe('sk-secret');
    });

    it('should decrypt raw rows for tools via decryptConfigRow', () => {
      enc.upsertConfig('g1', { stt_api_key: 'stt-secret' });
      const raw = enc.db.prepare('SELECT * FROM guild_config WHERE guild_id = ?').get('g1');
      expect(decryptConfigRow(raw, 'test-key').stt_api_key).toBe('stt-secret');
    });

    it('should return null rather than ciphertext when the key is wrong', () => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      enc.upsertConfig('g1', { summ_api_key: 'sk-secret' });
      const raw = enc.db.prepare('SELECT * FROM guild_config WHERE guild_id = ?').get('g1');
      expect(decryptConfigRow(raw, 'other-key').summ_api_key).toBeNull();
      console.error.mockRestore();
    });

    it('should encrypt existing plaintext secrets on startup', () => {
      enc.db.prepare("INSERT INTO guild_config (guild_id, created_at, updated_at, google_client_secret) VALUES ('g2', 'x', 'x', 'plain')").run();
      enc._encryptExistingSecrets();
      const raw = enc.db.prepare("SELECT google_client_secret FROM guild_config WHERE guild_id = 'g2'").get();
      expect(raw.google_client_secret).toMatch(/^enc:v1:/);
      expect(enc.getConfig('g2').google_client_secret).toBe('plain');
    });
  });
});
