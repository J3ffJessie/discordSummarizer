const cron = require('node-cron');
const { validateBaseUrl } = require('../utils/security');

const SNOWFLAKE = /^\d{17,20}$/;
const CHAT_PROVIDERS = ['groq', 'openai', 'anthropic', 'ollama', 'custom'];
const STT_PROVIDERS = ['groq', 'openai'];
const SECRET_FIELDS = new Set(['summ_api_key', 'trans_api_key', 'stt_api_key', 'google_client_secret']);

class ValidationError extends Error {}

const isBlank = v => v === null || v === undefined || v === '';

function str(max) {
  return (v, k) => {
    if (typeof v !== 'string') throw new ValidationError(`${k} must be a string`);
    if (v.length > max) throw new ValidationError(`${k} is too long (max ${max} characters)`);
    return v.trim();
  };
}

const optional = check => (v, k) => (isBlank(v) ? null : check(v, k));

// For NOT NULL columns: a blank value leaves the stored value unchanged.
const SKIP = Symbol('skip');
const requiredOrSkip = check => (v, k) => (isBlank(v) ? SKIP : check(v, k));

function snowflake(v, k) {
  if (typeof v !== 'string' || !SNOWFLAKE.test(v)) throw new ValidationError(`${k} must be a Discord ID`);
  return v;
}

function flag(v, k) {
  if (v === true || v === 1 || v === '1') return 1;
  if (v === false || v === 0 || v === '0') return 0;
  throw new ValidationError(`${k} must be true or false`);
}

function cronExpr(v, k) {
  const s = str(100)(v, k);
  if (!cron.validate(s)) throw new ValidationError(`${k} is not a valid cron expression`);
  return s;
}

function timezone(v, k) {
  const s = str(64)(v, k);
  if (s !== 'UTC' && !Intl.supportedValuesOf('timeZone').includes(s)) {
    throw new ValidationError(`${k} must be an IANA timezone name`);
  }
  return s;
}

function oneOf(values) {
  return (v, k) => {
    if (!values.includes(v)) throw new ValidationError(`${k} must be one of: ${values.join(', ')}`);
    return v;
  };
}

function cooldownDays(v, k) {
  const n = typeof v === 'string' ? Number(v) : v;
  if (!Number.isInteger(n) || n < 0 || n > 365) throw new ValidationError(`${k} must be a whole number from 0 to 365`);
  return n;
}

function adminIds(v, k) {
  let ids = v;
  if (typeof v === 'string') {
    try { ids = JSON.parse(v); } catch { throw new ValidationError(`${k} must be a JSON array of Discord IDs`); }
  }
  if (!Array.isArray(ids) || ids.length > 50 || !ids.every(id => typeof id === 'string' && SNOWFLAKE.test(id))) {
    throw new ValidationError(`${k} must be a list of up to 50 Discord IDs`);
  }
  return JSON.stringify([...new Set(ids)]);
}

const VALIDATORS = {
  summary_channel_id: optional(snowflake),
  summary_enabled: flag,
  summary_cron: requiredOrSkip(cronExpr),
  coffee_enabled: flag,
  coffee_role_name: requiredOrSkip(str(100)),
  coffee_cron: optional(cronExpr),
  coffee_biweekly: flag,
  coffee_cooldown_days: cooldownDays,
  coffee_channel_id: optional(snowflake),
  timezone: requiredOrSkip(timezone),
  summ_provider: optional(oneOf(CHAT_PROVIDERS)),
  trans_provider: optional(oneOf(CHAT_PROVIDERS)),
  stt_provider: optional(oneOf(STT_PROVIDERS)),
  summ_api_key: str(512),
  trans_api_key: str(512),
  stt_api_key: str(512),
  summ_model: optional(str(200)),
  trans_model: optional(str(200)),
  stt_model: optional(str(200)),
  summ_base_url: optional(str(500)),
  trans_base_url: optional(str(500)),
  stt_base_url: optional(str(500)),
  admin_user_ids: adminIds,
  google_client_id: optional(str(256)),
  google_client_secret: str(512),
  resume_channel_id: optional(snowflake),
  resume_review_enabled: flag,
};

const ALLOWED_CONFIG_FIELDS = new Set(Object.keys(VALIDATORS));

/**
 * Validates and normalises a dashboard config update. Unknown keys are ignored; blank
 * secrets are skipped so existing keys are kept.
 * @returns {Promise<object>} fields safe to pass to GuildConfigService.upsertConfig
 * @throws {ValidationError}
 */
async function validateConfigUpdate(body) {
  const fields = {};
  for (const [k, v] of Object.entries(body)) {
    if (!ALLOWED_CONFIG_FIELDS.has(k)) continue;
    if (SECRET_FIELDS.has(k) && isBlank(v)) continue;
    const value = VALIDATORS[k](v, k);
    if (value === SKIP) continue;
    if (k.endsWith('_base_url') && value) {
      const err = await validateBaseUrl(value);
      if (err) throw new ValidationError(`${k}: ${err}`);
    }
    fields[k] = value;
  }
  return fields;
}

module.exports = { validateConfigUpdate, ValidationError, ALLOWED_CONFIG_FIELDS };
