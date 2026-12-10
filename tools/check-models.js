#!/usr/bin/env node
/**
 * Reports which AI model each guild resolves to (summarization, translation, transcription,
 * interview) and whether it is still in the provider's model list.
 *
 * Usage: node tools/check-models.js            (reads .env and DATA_DIR/guild_config.db)
 *
 * The bot also runs this check weekly and DMs ADMIN_USER_ID about problems
 * (see src/services/modelHealthService.js).
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { checkAllModels, DEPRECATION_PAGES } = require('../src/services/modelHealthService');

function loadGuildRows() {
  const dbPath = path.join(process.env.DATA_DIR || path.join(__dirname, '..', 'src', 'data'), 'guild_config.db');
  if (!fs.existsSync(dbPath)) {
    console.log(`(no guild DB at ${dbPath} — checking env/defaults only)\n`);
    return [];
  }
  const Database = require('better-sqlite3');
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  const { decryptConfigRow } = require('../src/services/guildConfigService');
  const rows = db.prepare('SELECT * FROM guild_config').all().map((r) => decryptConfigRow(r));
  db.close();
  return rows;
}

(async () => {
  const results = await checkAllModels(loadGuildRows());
  let current = null;
  for (const r of results) {
    if (r.guild !== current) { current = r.guild; console.log(`Guild ${r.guild}`); }
    console.log(`  ${r.service.padEnd(13)}  ${r.provider.padEnd(9)} ${r.model.padEnd(32)} ${r.detail}`);
  }
  const providers = new Set(results.map((r) => r.provider));
  console.log('\nUpcoming deprecations are not exposed by the APIs — see:');
  for (const p of providers) if (DEPRECATION_PAGES[p]) console.log(`  ${p}: ${DEPRECATION_PAGES[p]}`);
})();
