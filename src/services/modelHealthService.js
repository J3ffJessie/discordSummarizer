/**
 * Checks that the AI model each guild resolves to (summarization, translation, transcription,
 * plus the hardcoded interview model) still appears in its provider's model list.
 *
 * Used by tools/check-models.js (manual run) and by a weekly cron job in src/index.js that DMs
 * ADMIN_USER_ID when something is missing. Provider APIs only say whether a model is live now,
 * not whether it is scheduled to retire.
 */
const cron = require('node-cron');
const { resolveConfig } = require('../providers');
const logger = require('../utils/logger');

const DEFAULT_STT_MODELS = { groq: 'whisper-large-v3-turbo', openai: 'whisper-1' };
const INTERVIEW_MODEL = 'openai/gpt-oss-120b'; // hardcoded in interviewService.js
const DEPRECATION_PAGES = {
  groq: 'https://console.groq.com/docs/deprecations',
  openai: 'https://platform.openai.com/docs/deprecations',
  anthropic: 'https://docs.anthropic.com/en/docs/about-claude/model-deprecations',
};

function resolveStt(gc = {}) {
  const provider = gc.stt_provider || process.env.STT_PROVIDER || 'groq';
  return {
    provider,
    apiKey: gc.stt_api_key || process.env.STT_API_KEY,
    model: gc.stt_model || process.env.STT_MODEL || DEFAULT_STT_MODELS[provider] || DEFAULT_STT_MODELS.groq,
  };
}

function listRequest({ provider, apiKey, baseUrl }) {
  switch (provider) {
    case 'groq':      return { url: 'https://api.groq.com/openai/v1/models', headers: { Authorization: `Bearer ${apiKey}` } };
    case 'openai':    return { url: 'https://api.openai.com/v1/models', headers: { Authorization: `Bearer ${apiKey}` } };
    case 'anthropic': return { url: 'https://api.anthropic.com/v1/models?limit=1000', headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' } };
    case 'ollama':
    case 'custom':
      return {
        url: `${(baseUrl || 'http://localhost:11434/v1').replace(/\/$/, '')}/models`,
        headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      };
    default: return null;
  }
}

/**
 * @returns {Promise<{status: 'ok'|'missing'|'no_key'|'error', detail: string}>}
 * `cache` is shared across one run so each provider/key's model list is fetched only once.
 */
async function checkModel(cfg, cache = new Map()) {
  const { provider, apiKey, model } = cfg;
  if (!apiKey && provider !== 'ollama') return { status: 'no_key', detail: 'NO KEY (cannot check)' };
  const req = listRequest(cfg);
  if (!req) return { status: 'error', detail: `unknown provider "${provider}"` };

  // Look up by exact id in the full list: ids like "openai/gpt-oss-120b" contain a "/" and
  // break GET /models/{id} lookups.
  const cacheKey = `${req.url}|${apiKey || ''}`;
  if (!cache.has(cacheKey)) {
    cache.set(cacheKey, (async () => {
      try {
        const res = await fetch(req.url, { headers: req.headers });
        if (res.status === 401 || res.status === 403) return { error: `KEY REJECTED (${res.status})` };
        if (!res.ok) return { error: `ERROR ${res.status} listing models` };
        const { data = [] } = await res.json();
        return { ids: data.map((m) => m.id) };
      } catch (e) {
        return { error: `ERROR ${e.message}` };
      }
    })());
  }
  const list = await cache.get(cacheKey);
  if (list.error) return { status: 'error', detail: list.error };
  if (list.ids.includes(model) || list.ids.includes(`${model}:latest`)) return { status: 'ok', detail: 'OK' };
  return {
    status: 'missing',
    detail: `NOT IN ${provider}'s model list (${list.ids.length} models listed) — likely retired or misspelled`,
  };
}

/**
 * Checks env defaults plus every guild row.
 * @param {object[]} guildRows rows from guild_config
 * @returns {Promise<Array<{guild: string, service: string, provider: string, model: string, status: string, detail: string}>>}
 */
async function checkAllModels(guildRows = []) {
  const cache = new Map();
  const results = [];
  for (const gc of [{ guild_id: '(env defaults)' }, ...guildRows]) {
    const services = [
      ['summarization', resolveConfig('summ', gc)],
      ['translation', resolveConfig('trans', gc)],
      ['transcription', resolveStt(gc)],
    ];
    const summ = services[0][1];
    services.push(['interview', { provider: 'groq', apiKey: summ.apiKey, model: INTERVIEW_MODEL }]);

    for (const [service, cfg] of services) {
      const { status, detail } = await checkModel(cfg, cache);
      results.push({ guild: gc.guild_id, service, provider: cfg.provider, model: cfg.model, status, detail });
    }
  }
  return results;
}

/** Builds an admin DM listing missing models and failed checks; null when there is nothing to report. */
function formatAlert(results, guildName = (id) => id) {
  const problems = results.filter((r) => r.status === 'missing' || r.status === 'error');
  if (!problems.length) return null;
  const lines = problems.map((r) => `• **${guildName(r.guild)}** — ${r.service}: \`${r.provider}/${r.model}\` → ${r.detail}`);
  const pages = [...new Set(problems.map((r) => DEPRECATION_PAGES[r.provider]).filter(Boolean))];
  let msg = `Weekly AI model check found ${problems.length} problem(s):\n${lines.join('\n')}`;
  if (pages.length) msg += `\nDeprecation notices: ${pages.join(' ')}`;
  return msg.length > 1900 ? `${msg.slice(0, 1900)}\n…(truncated — run \`node tools/check-models.js\` for the full list)` : msg;
}

/**
 * Schedules the weekly check. Cron defaults to Mondays 09:00 UTC; override with MODEL_CHECK_CRON,
 * or set MODEL_CHECK_CRON=off to disable.
 */
function scheduleWeeklyCheck(client, guildConfigService) {
  const expr = process.env.MODEL_CHECK_CRON || '0 9 * * 1';
  if (expr === 'off') return null;
  if (!cron.validate(expr)) {
    console.warn(`[modelHealth] Invalid MODEL_CHECK_CRON "${expr}" — weekly model check disabled`);
    return null;
  }
  return cron.schedule(expr, async () => {
    try {
      const results = await checkAllModels(guildConfigService.getAll());
      const alert = formatAlert(results, (id) => client.guilds.cache.get(id)?.name || id);
      console.log(`[modelHealth] Checked ${results.length} model setting(s); ${alert ? 'problems found' : 'all OK'}`);
      if (alert) await logger.notifyAdmin(alert);
    } catch (err) {
      await logger.logError(err, '[modelHealth] Weekly model check failed');
    }
  }, { timezone: 'UTC' });
}

module.exports = { checkModel, checkAllModels, formatAlert, scheduleWeeklyCheck, DEPRECATION_PAGES };
