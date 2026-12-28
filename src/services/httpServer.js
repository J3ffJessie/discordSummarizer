const http = require('http');
const fs = require('fs');
const path = require('path');
const { escapeHtml, RateLimiter } = require('../utils/security');
const { validateConfigUpdate, ValidationError } = require('./configValidation');

const MAX_BODY_BYTES = 64 * 1024;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    let size = 0;
    let tooLarge = false;
    req.on('data', chunk => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        reject(new HttpError(413, 'Request body too large'));
        return;
      }
      data += chunk;
    });
    req.on('end', () => {
      if (tooLarge) return;
      try {
        const parsed = JSON.parse(data || '{}');
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
        resolve(parsed);
      } catch {
        reject(new HttpError(400, 'Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function sanitizeConfig(config) {
  if (!config) return null;
  const out = { ...config };
  delete out.dashboard_token;
  delete out.dashboard_token_exp;
  // OAuth tokens are never needed by the dashboard
  for (const key of ['spotify_access_token', 'spotify_refresh_token', 'youtube_access_token', 'youtube_refresh_token']) {
    delete out[key];
  }
  // Replace secret values with a boolean so the UI knows if they're set
  for (const key of ['summ_api_key', 'trans_api_key', 'stt_api_key', 'google_client_secret']) {
    out[key] = !!out[key];
  }
  return out;
}

const PUBLIC_DIR = path.join(process.cwd(), 'public');
const DUCKHUNT_HTML = path.join(PUBLIC_DIR, 'duckhunt', 'index.html');

// Pages we serve ourselves (dashboard, giveaway, captions). Inline scripts/styles are
// still allowed because the pages use them; everything else is locked to this origin.
const PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https://cdn.discordapp.com",
  "connect-src 'self' ws: wss:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

function setSecurityHeaders(res, { isActivity }) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  // The Duck Hunt Activity runs inside Discord's iframe, so it can't forbid framing.
  if (!isActivity) {
    res.setHeader('Content-Security-Policy', PAGE_CSP);
    res.setHeader('X-Frame-Options', 'DENY');
  }
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function sendHtml(res, status, html) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
}

// Behind a reverse proxy set TRUST_PROXY=true so limits apply per client, not per proxy.
function clientIp(req) {
  if (process.env.TRUST_PROXY === 'true') {
    const xff = req.headers['x-forwarded-for'];
    if (xff) return xff.split(',').pop().trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

// Dashboard token comes from "Authorization: Bearer <token>" or a JSON body field —
// never the query string, so it doesn't end up in logs or history.
function bearerToken(req) {
  const auth = req.headers.authorization || '';
  const m = auth.match(/^Bearer\s+(\S+)$/i);
  return m ? m[1] : null;
}

function createHttpServer({ getStats, getGuild, getMembers, getChannels, guildConfigService, giveawayService, discordClient, musicService, duckHuntService } = {}) {
  const apiLimiter = new RateLimiter({ windowMs: 60_000, max: 120 });
  const duckHuntLimiter = new RateLimiter({ windowMs: 60_000, max: 20 });
  const authFailLimiter = new RateLimiter({ windowMs: 15 * 60_000, max: 30 });

  // Dashboard-token check for guild data routes. Responds and returns false on failure.
  function requireDashboardAuth(req, res, guildId, body = {}) {
    const ip = clientIp(req);
    const token = bearerToken(req) || (typeof body.token === 'string' ? body.token : null);
    if (guildId && guildConfigService?.validateDashboardToken(guildId, token)) return true;
    if (!authFailLimiter.allow(ip)) {
      sendJson(res, 429, { error: 'Too many failed attempts. Try again later.' });
      return false;
    }
    sendJson(res, 401, { error: 'Invalid or expired token. Run /setup dashboard in Discord to get a new link.' });
    return false;
  }

  async function handle(req, res) {
    const [pathname, search] = req.url.split('?');
    const params = new URLSearchParams(search || '');
    const guildId = params.get('guildId') || undefined;

    const isActivity = req.method === 'GET' && (pathname === '/duckhunt' || (pathname === '/' && params.has('frame_id')))
      || pathname.startsWith('/public/duckhunt/');
    setSecurityHeaders(res, { isActivity });

    if ((pathname.startsWith('/api/') || pathname.startsWith('/oauth/')) && !apiLimiter.allow(clientIp(req))) {
      sendJson(res, 429, { error: 'Too many requests' });
      return;
    }

    // Duck Hunt Activity. Discord loads the URL-mapped root ("/") with a
    // frame_id query param; plain "/" stays the health-check response below.
    if (req.method === 'GET' && (pathname === '/duckhunt' || (pathname === '/' && params.has('frame_id')))) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(fs.readFileSync(DUCKHUNT_HTML));
      return;
    }

    if (pathname.startsWith('/api/duckhunt/') && req.method === 'POST' && !duckHuntLimiter.allow(clientIp(req))) {
      sendJson(res, 429, { error: 'Too many requests' });
      return;
    }

    if (pathname === '/api/duckhunt/config' && req.method === 'GET') {
      sendJson(res, 200, { clientId: process.env.CLIENT_ID || null });
      return;
    }

    if (pathname === '/api/duckhunt/token' && req.method === 'POST' && duckHuntService) {
      const body = await readBody(req);
      if (typeof body.code !== 'string' || !body.code) {
        sendJson(res, 400, { error: 'code required' });
        return;
      }
      try {
        const accessToken = await duckHuntService.exchangeCode(body.code);
        sendJson(res, 200, { access_token: accessToken });
      } catch (err) {
        // Log only the status and OAuth error code — never the upstream body.
        console.error('Duck Hunt token exchange failed:', err.response?.status ?? '', err.response?.data?.error ?? err.message);
        sendJson(res, 502, { error: 'Token exchange failed' });
      }
      return;
    }

    if (pathname === '/api/duckhunt/score' && req.method === 'POST' && duckHuntService && discordClient) {
      const body = await readBody(req);
      const result = { score: body.score, ducks: body.ducks, round: body.round };
      if (typeof body.access_token !== 'string' || typeof body.guildId !== 'string' || !duckHuntService.isValidResult(result)) {
        sendJson(res, 400, { error: 'Invalid score submission' });
        return;
      }

      let user;
      try {
        user = await duckHuntService.fetchUser(body.access_token);
      } catch {
        sendJson(res, 401, { error: 'Invalid access token' });
        return;
      }

      // Only record scores for servers the bot is in and the player belongs to
      const guild = discordClient.guilds.cache.get(body.guildId);
      const member = guild && await guild.members.fetch(user.id).catch(() => null);
      if (!member) {
        sendJson(res, 403, { error: 'Not a member of this server' });
        return;
      }

      const username = member.displayName || user.global_name || user.username;
      const { player, isPersonalBest } = duckHuntService.recordGame(body.guildId, user.id, username, result);
      sendJson(res, 200, { player, isPersonalBest });
      return;
    }

    if (pathname === '/api/duckhunt/leaderboard' && req.method === 'GET' && duckHuntService) {
      if (!guildId) {
        sendJson(res, 400, { error: 'guildId required' });
        return;
      }
      sendJson(res, 200, duckHuntService.getLeaderboard(guildId));
      return;
    }

    // Dashboard redirect
    if (pathname === '/dashboard') {
      res.writeHead(301, { Location: '/public/dashboard.html' });
      res.end();
      return;
    }

    // Guild data read APIs — all require the guild's dashboard token
    const readRoutes = {
      '/api/stats': getStats && (() => getStats(guildId)),
      '/api/guild': getGuild && (() => getGuild(guildId) || {}),
      '/api/members': getMembers && (() => getMembers(guildId) || {}),
      '/api/channels': getChannels && (() => getChannels(guildId) || []),
      '/api/config': guildConfigService && (() => sanitizeConfig(guildConfigService.getConfig(guildId)) || {}),
    };
    if (req.method === 'GET' && readRoutes[pathname]) {
      if (!requireDashboardAuth(req, res, guildId)) return;
      sendJson(res, 200, readRoutes[pathname]());
      return;
    }

    // Guild config — POST (requires valid dashboard token)
    if (pathname === '/api/config' && req.method === 'POST' && guildConfigService) {
      const body = await readBody(req);
      if (!requireDashboardAuth(req, res, guildId, body)) return;

      let fields;
      try {
        fields = await validateConfigUpdate(body);
      } catch (err) {
        if (err instanceof ValidationError) {
          sendJson(res, 400, { error: err.message });
          return;
        }
        throw err;
      }

      guildConfigService.upsertConfig(guildId, fields);
      sendJson(res, 200, { ok: true });
      return;
    }

    // Giveaway wheel page
    if (pathname === '/giveaway') {
      const filePath = path.join(process.cwd(), 'public', 'giveaway.html');
      if (fs.existsSync(filePath)) {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(fs.readFileSync(filePath));
      } else {
        res.writeHead(404);
        res.end('Giveaway page not found');
      }
      return;
    }

    // Giveaway state API — GET
    if (pathname === '/api/giveaway' && req.method === 'GET' && giveawayService) {
      const id = params.get('id');
      if (!guildId || !id) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Missing guildId or id' }));
        return;
      }
      const g = giveawayService.get(guildId);
      if (!g || g.id !== id) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Giveaway not found' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: g.id,
        title: g.title,
        prize: g.prize,
        participants: g.participants.map(p => ({ userId: p.userId, displayName: p.displayName })),
        active: g.active,
        hostId: g.hostId,
        selectedItem: g.selectedItem || null,
        lastSpin: g.lastSpin || null,
      }));
      return;
    }

    // Giveaway spin API — POST (requires host token)
    if (pathname === '/api/giveaway/spin' && req.method === 'POST' && giveawayService) {
      const body = await readBody(req);
      const gid = body.guildId || guildId;
      const { id, token } = body;
      if (!gid || !id || !token) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Missing guildId, id, or token' }));
        return;
      }
      const result = giveawayService.spin(gid, id, token);
      if (!result) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Cannot spin: invalid token, no participants, or giveaway inactive' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));

      // Fire-and-forget DM to winner
      if (discordClient && result.winner) {
        const giveaway = giveawayService.get(gid);
        (async () => {
          try {
            const [winnerUser, hostUser] = await Promise.all([
              discordClient.users.fetch(result.winner.userId),
              giveaway ? discordClient.users.fetch(giveaway.hostId) : Promise.resolve(null),
            ]);
            const hostMention = hostUser
              ? `**${hostUser.displayName || hostUser.username}** (@${hostUser.username})`
              : 'the giveaway host';
            const prizeText = giveaway?.prize ? `\n🎁 **Prize:** ${giveaway.prize}` : '';
            await winnerUser.send({
              content: `🎉 Congratulations, **${result.winner.displayName}**! You've been selected as the winner of the **${giveaway?.title || 'giveaway'}**!${prizeText}\n\nPlease reach out to ${hostMention} for further details. Congratulations! 🏆`,
              allowedMentions: { parse: [] },
            });
          } catch { /* DMs may be disabled for this user — silently ignore */ }
        })();
      }

      return;
    }

    // Giveaway winner history — GET (requires dashboard token)
    if (pathname === '/api/giveaway/winners' && req.method === 'GET' && giveawayService && guildConfigService) {
      if (!requireDashboardAuth(req, res, guildId)) return;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(giveawayService.getWinnerHistory(guildId)));
      return;
    }

    // Giveaway winner history — DELETE/clear (requires dashboard token)
    if (pathname === '/api/giveaway/winners' && req.method === 'DELETE' && giveawayService && guildConfigService) {
      if (!requireDashboardAuth(req, res, guildId)) return;
      giveawayService.clearWinnerHistory(guildId);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    // Giveaway selected item — POST (requires host token)
    if (pathname === '/api/giveaway/item' && req.method === 'POST' && giveawayService) {
      const body = await readBody(req);
      const gid = body.guildId || guildId;
      const { id, token, item } = body;
      if (!gid || !id || !token) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Missing guildId, id, or token' }));
        return;
      }
      const ok = giveawayService.setItem(gid, id, token, item);
      if (!ok) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid token or giveaway not found' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (pathname.startsWith('/public/')) {
      const filePath = path.join(process.cwd(), pathname);

      // Reject "/public/../" traversal out of the public directory
      if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
        res.writeHead(404);
        res.end('File not found');
        return;
      }

      if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        const ext = path.extname(filePath);
        const contentType =
          ext === '.html' ? 'text/html' :
          ext === '.js'   ? 'application/javascript' :
          ext === '.css'  ? 'text/css' :
          ext === '.json' ? 'application/json' :
          ext === '.png'  ? 'image/png' :
          'text/plain';

        res.writeHead(200, { 'Content-Type': contentType });
        res.end(fs.readFileSync(filePath));
        return;
      }

      res.writeHead(404);
      res.end('File not found');
      return;
    }

    // YouTube OAuth callback. `state` is a random single-use value issued by
    // musicService.generateYoutubeAuthUrl, which maps back to the guild.
    if (pathname === '/oauth/youtube/callback' && musicService) {
      const code = params.get('code');
      const state = params.get('state');
      if (!code || !state) {
        sendHtml(res, 400, '<p>Missing code or state parameter.</p>');
        return;
      }
      try {
        await musicService.handleYoutubeCallback(code, state);
        sendHtml(res, 200, '<h2>YouTube Music connected!</h2><p>You can close this tab and return to Discord.</p>');
      } catch (err) {
        console.error('[music] YouTube OAuth callback failed:', err.response?.status ?? '', err.response?.data?.error ?? err.message);
        const msg = err.userMessage || 'Something went wrong. Run /music auth in Discord to try again.';
        sendHtml(res, 400, `<h2>YouTube auth failed</h2><p>${escapeHtml(msg)}</p>`);
      }
      return;
    }

    // Root route
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('Discord summarizer bot is running.\n');
  }

  const server = http.createServer(async (req, res) => {
    try {
      await handle(req, res);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error('[http] Unhandled error for', req.method, req.url.split('?')[0], err?.stack || String(err));
      if (!res.headersSent) sendJson(res, status, { error: status === 500 ? 'Internal server error' : err.message });
      else res.end();
    }
  });
  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;
  return server;
}

module.exports = { createHttpServer };
