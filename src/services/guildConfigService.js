const Database = require('better-sqlite3');
const path = require('path');
const crypto = require('crypto');
const { ensureDataDir } = require('../utils/helpers');
const { safeEqual } = require('../utils/security');

const DB_PATH = path.join(ensureDataDir(), 'guild_config.db');

const DASHBOARD_TOKEN_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours

// Columns holding credentials. Encrypted at rest when CONFIG_ENCRYPTION_KEY is set.
const SECRET_COLUMNS = [
  'summ_api_key', 'trans_api_key', 'stt_api_key',
  'google_client_secret',
  'spotify_access_token', 'spotify_refresh_token',
  'youtube_access_token', 'youtube_refresh_token',
];
const ENC_PREFIX = 'enc:v1:';

function deriveKey(secret) {
  return secret ? crypto.createHash('sha256').update(secret).digest() : null;
}

// AES-256-GCM; stored as "enc:v1:" + base64(iv | tag | ciphertext).
function encryptValue(key, value) {
  if (!key || typeof value !== 'string' || value === '' || value.startsWith(ENC_PREFIX)) return value;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return ENC_PREFIX + Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64');
}

function decryptValue(key, value) {
  if (typeof value !== 'string' || !value.startsWith(ENC_PREFIX)) return value;
  if (!key) {
    console.error('[guildConfig] Found an encrypted secret but CONFIG_ENCRYPTION_KEY is not set.');
    return null;
  }
  try {
    const buf = Buffer.from(value.slice(ENC_PREFIX.length), 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
    decipher.setAuthTag(buf.subarray(12, 28));
    return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8');
  } catch {
    console.error('[guildConfig] Failed to decrypt a stored secret (wrong CONFIG_ENCRYPTION_KEY?).');
    return null;
  }
}

function decryptRowWithKey(key, row) {
  if (!row) return row;
  for (const col of SECRET_COLUMNS) if (col in row) row[col] = decryptValue(key, row[col]);
  return row;
}

/** Decrypts the secret columns of a raw guild_config row (for tools that read the DB directly). */
function decryptConfigRow(row, secret = process.env.CONFIG_ENCRYPTION_KEY) {
  return decryptRowWithKey(deriveKey(secret), row);
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

// Columns written by the INSERT in upsertConfig.
const INSERT_COLUMNS = Object.fromEntries([
  'summary_channel_id', 'summary_enabled', 'summary_cron', 'coffee_enabled', 'coffee_role_name',
  'coffee_cron', 'coffee_biweekly', 'coffee_cooldown_days', 'timezone',
].map(k => [k, true]));

const CREATE_TABLE = `
  CREATE TABLE IF NOT EXISTS guild_config (
    guild_id             TEXT PRIMARY KEY,
    summary_channel_id   TEXT,
    summary_enabled      INTEGER NOT NULL DEFAULT 0,
    summary_cron         TEXT    NOT NULL DEFAULT '0 10 * * 1',
    coffee_enabled       INTEGER NOT NULL DEFAULT 0,
    coffee_role_name     TEXT    NOT NULL DEFAULT 'coffee chat',
    coffee_cron          TEXT,
    coffee_biweekly      INTEGER NOT NULL DEFAULT 0,
    coffee_cooldown_days INTEGER NOT NULL DEFAULT 30,
    timezone             TEXT    NOT NULL DEFAULT 'UTC',
    created_at           TEXT    NOT NULL,
    updated_at           TEXT    NOT NULL
  )
`;

// Columns added after initial schema — applied via migration on startup
const AI_COLUMNS = [
  'summ_provider  TEXT',
  'summ_api_key   TEXT',
  'summ_model     TEXT',
  'summ_base_url  TEXT',
  'trans_provider TEXT',
  'trans_api_key  TEXT',
  'trans_model    TEXT',
  'trans_base_url TEXT',
  'stt_provider   TEXT',
  'stt_api_key    TEXT',
  'stt_model      TEXT',
  'stt_base_url   TEXT',
  'dashboard_token     TEXT',
  'dashboard_token_exp TEXT',
  'installer_user_id   TEXT',
  'admin_user_ids TEXT',
  'coffee_channel_id TEXT',
  'music_channel_id        TEXT',
  'music_enabled           INTEGER DEFAULT 0',
  'spotify_access_token    TEXT',
  'spotify_refresh_token   TEXT',
  'spotify_token_expires   INTEGER',
  'spotify_playlist_id     TEXT',
  'youtube_access_token    TEXT',
  'youtube_refresh_token   TEXT',
  'youtube_token_expires   INTEGER',
  'youtube_playlist_id     TEXT',
  'google_client_id        TEXT',
  'google_client_secret    TEXT',
  'resume_channel_id       TEXT',
  'resume_review_enabled   INTEGER DEFAULT 0',
];

class GuildConfigService {
  constructor({ encryptionKey = process.env.CONFIG_ENCRYPTION_KEY } = {}) {
    this.db = new Database(DB_PATH);
    this.db.exec(CREATE_TABLE);
    this._addMissingColumns();
    this.key = deriveKey(encryptionKey);
    if (this.key) {
      this._encryptExistingSecrets();
    } else {
      console.warn('[guildConfig] CONFIG_ENCRYPTION_KEY is not set: API keys and OAuth tokens are stored unencrypted.');
    }
  }

  /* ---------- encryption at rest ---------- */

  _encrypt(value) { return encryptValue(this.key, value); }

  _decryptRow(row) { return decryptRowWithKey(this.key, row); }

  _encryptFields(fields) {
    const out = { ...fields };
    for (const col of SECRET_COLUMNS) if (col in out) out[col] = this._encrypt(out[col]);
    return out;
  }

  // One-time migration: encrypt any secrets written before a key was configured.
  _encryptExistingSecrets() {
    const rows = this.db.prepare(`SELECT guild_id, ${SECRET_COLUMNS.join(', ')} FROM guild_config`).all();
    for (const row of rows) {
      const updates = {};
      for (const col of SECRET_COLUMNS) {
        const v = row[col];
        if (typeof v === 'string' && v !== '' && !v.startsWith(ENC_PREFIX)) updates[col] = this._encrypt(v);
      }
      const cols = Object.keys(updates);
      if (cols.length === 0) continue;
      this.db.prepare(`UPDATE guild_config SET ${cols.map(c => `${c} = @${c}`).join(', ')} WHERE guild_id = @guild_id`)
        .run({ ...updates, guild_id: row.guild_id });
    }
  }

  _addMissingColumns() {
    const existing = this.db.pragma('table_info(guild_config)').map(r => r.name);
    for (const colDef of AI_COLUMNS) {
      const colName = colDef.trim().split(/\s+/)[0];
      if (!existing.includes(colName)) {
        this.db.exec(`ALTER TABLE guild_config ADD COLUMN ${colDef}`);
      }
    }
  }

  getConfig(guildId) {
    return this._decryptRow(this.db.prepare('SELECT * FROM guild_config WHERE guild_id = ?').get(guildId)) || null;
  }

  upsertConfig(guildId, rawFields) {
    const now = new Date().toISOString();
    const existing = this.db.prepare('SELECT guild_id FROM guild_config WHERE guild_id = ?').get(guildId);
    const fields = this._encryptFields(rawFields);

    if (!existing) {
      const defaults = {
        summary_channel_id: null,
        summary_enabled: 0,
        summary_cron: process.env.SERVER_SUMMARY_CRON || '0 10 * * 1',
        coffee_enabled: 0,
        coffee_role_name: process.env.COFFEE_ROLE_NAME || 'coffee chat',
        coffee_cron: process.env.COFFEE_CRON_SCHEDULE || process.env.COFFEE_CRON || null,
        coffee_biweekly: process.env.COFFEE_BIWEEKLY === 'true' ? 1 : 0,
        coffee_cooldown_days: Number(process.env.COFFEE_PAIRING_COOLDOWN_DAYS || 30),
        timezone: process.env.CRON_TIMEZONE || 'UTC',
      };
      const row = { ...defaults, ...fields, guild_id: guildId, created_at: now, updated_at: now };
      this.db.prepare(`
        INSERT INTO guild_config
          (guild_id, summary_channel_id, summary_enabled, summary_cron,
           coffee_enabled, coffee_role_name, coffee_cron, coffee_biweekly,
           coffee_cooldown_days, timezone, created_at, updated_at)
        VALUES
          (@guild_id, @summary_channel_id, @summary_enabled, @summary_cron,
           @coffee_enabled, @coffee_role_name, @coffee_cron, @coffee_biweekly,
           @coffee_cooldown_days, @timezone, @created_at, @updated_at)
      `).run(row);
    }

    // On insert this also applies fields that aren't in the INSERT column list above.
    const setKeys = Object.keys(fields);
    if (existing || setKeys.some(k => !(k in INSERT_COLUMNS))) {
      const updates = { ...fields, updated_at: now, guild_id: guildId };
      const setClauses = setKeys.map(k => `${k} = @${k}`).concat('updated_at = @updated_at').join(', ');
      this.db.prepare(`UPDATE guild_config SET ${setClauses} WHERE guild_id = @guild_id`).run(updates);
    }

    return this.getConfig(guildId);
  }

  getAll() {
    return this.db.prepare('SELECT * FROM guild_config').all().map(r => this._decryptRow(r));
  }

  getAllWithSummaryEnabled() {
    return this.db.prepare('SELECT * FROM guild_config WHERE summary_enabled = 1').all().map(r => this._decryptRow(r));
  }

  getAllWithCoffeeEnabled() {
    return this.db.prepare('SELECT * FROM guild_config WHERE coffee_enabled = 1').all().map(r => this._decryptRow(r));
  }

  getAllInstallerUserIds() {
    return this.db.prepare('SELECT DISTINCT installer_user_id FROM guild_config WHERE installer_user_id IS NOT NULL').all()
      .map(r => r.installer_user_id);
  }

  getAdminIds(guildId) {
    const config = this.getConfig(guildId);
    if (!config?.admin_user_ids) return [];
    try { return JSON.parse(config.admin_user_ids); } catch { return []; }
  }

  isAdmin(guildId, userId) {
    return this.getAdminIds(guildId).includes(userId);
  }

  addAdmin(guildId, userId) {
    const ids = this.getAdminIds(guildId);
    if (!ids.includes(userId)) {
      ids.push(userId);
      this.upsertConfig(guildId, { admin_user_ids: JSON.stringify(ids) });
    }
    return ids;
  }

  removeAdmin(guildId, userId) {
    const ids = this.getAdminIds(guildId).filter(id => id !== userId);
    this.upsertConfig(guildId, { admin_user_ids: JSON.stringify(ids) });
    return ids;
  }

  // Generating a new token replaces (and so invalidates) the previous one. Only a SHA-256
  // hash is stored; the raw token exists only in the link given to the admin.
  generateDashboardToken(guildId) {
    const token = crypto.randomBytes(32).toString('hex');
    const expires = new Date(Date.now() + DASHBOARD_TOKEN_TTL_MS).toISOString();
    this.upsertConfig(guildId, { dashboard_token: hashToken(token), dashboard_token_exp: expires });
    return token;
  }

  validateDashboardToken(guildId, token) {
    if (!guildId || typeof token !== 'string' || !token) return false;
    const config = this.getConfig(guildId);
    if (!config?.dashboard_token || !safeEqual(config.dashboard_token, hashToken(token))) return false;
    if (new Date(config.dashboard_token_exp) < new Date()) return false;
    return true;
  }
}

module.exports = { GuildConfigService, SECRET_COLUMNS, DASHBOARD_TOKEN_TTL_MS, decryptConfigRow };
