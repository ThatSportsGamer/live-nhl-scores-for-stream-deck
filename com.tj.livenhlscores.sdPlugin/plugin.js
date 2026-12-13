/**
 * Live Hockey Scores — Stream Deck Plugin
 * Covers NHL, AHL, ECHL, and PWHL.
 * Uses Node.js built-in modules only (net, https, crypto).
 * No npm packages required.
 */

'use strict';

const net    = require('net');
const https  = require('https');
const crypto = require('crypto');
const events = require('events');
const path   = require('path');
const fs     = require('fs');

// ── Logging ───────────────────────────────────────────────────────────────────
const LOG_FILE = path.join(__dirname, 'plugin.log');
try { fs.writeFileSync(LOG_FILE, `=== Hockey Plugin ${new Date().toISOString()} ===\nNode: ${process.version}\nArgs: ${process.argv.slice(2).join(' ')}\n`); } catch (e) { /* ignore */ }

// plugin.log is only reset when the plugin starts, so on a deck that stays up
// for days it would otherwise grow without limit (every poll logs a few lines).
// Past LOG_MAX_BYTES it is truncated and starts over.
const LOG_MAX_BYTES = 512 * 1024;
let   logBytes      = 0;

function log(...args) {
    const ts   = new Date().toISOString().slice(11, 19);
    const line = `[${ts}] ${args.map(a => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ')}\n`;
    try {
        if (logBytes > LOG_MAX_BYTES) { fs.writeFileSync(LOG_FILE, `=== log trimmed ${new Date().toISOString()} ===\n`); logBytes = 0; }
        fs.appendFileSync(LOG_FILE, line);
        logBytes += line.length;
    } catch (e) { /* ignore */ }
}

process.on('uncaughtException',  err => log('CRASH:', err.stack || err.message));
process.on('unhandledRejection', err => log('UNHANDLED:', String(err)));

// ── Parse Stream Deck launch arguments ────────────────────────────────────────
let sdPort, pluginUUID, registerEvent;
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '-port')          sdPort        = argv[i + 1];
    if (argv[i] === '-pluginUUID')    pluginUUID    = argv[i + 1];
    if (argv[i] === '-registerEvent') registerEvent = argv[i + 1];
}

log('port=' + sdPort + ' uuid=' + pluginUUID + ' event=' + registerEvent);

if (!sdPort || !pluginUUID || !registerEvent) {
    log('ERROR: Missing required args. Stream Deck may not have launched this plugin correctly.');
    process.exit(1);
}

// ── Minimal WebSocket client (no external deps) ───────────────────────────────
class SimpleWS extends events.EventEmitter {
    constructor(port, host) {
        super();
        this.readyState  = 0;
        this._buf        = Buffer.alloc(0);
        this._handshaked = false;

        this._sock = net.createConnection(parseInt(port, 10), host || '127.0.0.1');

        this._sock.on('connect', () => {
            log('TCP connected, sending WS upgrade...');
            const key = crypto.randomBytes(16).toString('base64');
            this._sock.write([
                'GET / HTTP/1.1',
                `Host: 127.0.0.1:${port}`,
                'Upgrade: websocket',
                'Connection: Upgrade',
                `Sec-WebSocket-Key: ${key}`,
                'Sec-WebSocket-Version: 13',
                '', '',
            ].join('\r\n'));
        });

        this._sock.on('data',  chunk => this._onData(chunk));
        this._sock.on('error', err   => { log('TCP error:', err.message); this.emit('error', err); });
        this._sock.on('close', ()    => { this.readyState = 3; log('TCP closed'); this.emit('close'); });
    }

    _onData(chunk) {
        this._buf = Buffer.concat([this._buf, chunk]);

        if (!this._handshaked) {
            let end = -1;
            for (let i = 0; i <= this._buf.length - 4; i++) {
                if (this._buf[i]===13 && this._buf[i+1]===10 &&
                    this._buf[i+2]===13 && this._buf[i+3]===10) { end = i + 4; break; }
            }
            if (end === -1) return;

            const header = this._buf.slice(0, end).toString('ascii');
            log('HTTP response:', header.split('\r\n')[0]);

            if (!header.includes('101')) {
                log('WS upgrade failed!');
                this.emit('error', new Error('WebSocket upgrade rejected'));
                return;
            }

            this._handshaked = true;
            this.readyState  = 1;
            this._buf        = this._buf.slice(end);
            log('WS handshake OK');
            this.emit('open');
        }

        this._parseFrames();
    }

    _parseFrames() {
        while (this._buf.length >= 2) {
            const b0       = this._buf[0];
            const b1       = this._buf[1];
            const opcode   = b0 & 0x0f;
            const isMasked = !!(b1 & 0x80);
            let   plen     = b1 & 0x7f;
            let   offset   = 2;

            if (plen === 126) {
                if (this._buf.length < 4) return;
                plen = this._buf.readUInt16BE(2); offset = 4;
            } else if (plen === 127) {
                if (this._buf.length < 10) return;
                plen = Number(this._buf.readBigUInt64BE(2)); offset = 10;
            }

            const maskLen = isMasked ? 4 : 0;
            const total   = offset + maskLen + plen;
            if (this._buf.length < total) return;

            let payload = Buffer.from(this._buf.slice(offset + maskLen, total));
            if (isMasked) {
                const mask = this._buf.slice(offset, offset + 4);
                for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
            }
            this._buf = this._buf.slice(total);

            if      (opcode === 0x1) this.emit('message', payload.toString('utf8'));
            else if (opcode === 0x8) { this.readyState = 3; log('WS close frame'); this.emit('close'); return; }
            else if (opcode === 0x9) this._sendFrame(0x8a, payload);
        }
    }

    send(str) {
        if (this.readyState !== 1) { log('WARN: send() called but WS not open (state=' + this.readyState + ')'); return; }
        this._sendFrame(0x81, Buffer.from(String(str), 'utf8'));
    }

    _sendFrame(opcode, payload) {
        const len  = payload.length;
        const mask = crypto.randomBytes(4);
        let   hdr;

        if (len < 126) {
            hdr = Buffer.alloc(6);
            hdr[0] = opcode; hdr[1] = 0x80 | len;
            mask.copy(hdr, 2);
        } else if (len < 65536) {
            hdr = Buffer.alloc(8);
            hdr[0] = opcode; hdr[1] = 0x80 | 126;
            hdr.writeUInt16BE(len, 2);
            mask.copy(hdr, 4);
        } else {
            log('WS: payload too large (' + len + ' bytes)'); return;
        }

        const masked = Buffer.alloc(len);
        for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i % 4];
        this._sock.write(Buffer.concat([hdr, masked]));
    }
}

// ── Plugin state ──────────────────────────────────────────────────────────────
const instances     = new Map(); // context -> settings ({ league, teamId, teamAbbr, teamName })
const prevScores    = new Map(); // context -> { awayGoals, homeGoals }
const prevState     = new Map(); // context -> last known game state string
const goalHigh      = new Map(); // context -> highest { awayGoals, homeGoals } seen this game (a goal that's waved off and later re-counted won't replay the goal lamp)
const flashing      = new Set();
const refreshing    = new Set();
const lastRender    = new Map();
const currentGame   = new Map();
const refreshTimers = new Map();
const gameFinalAt   = new Map(); // context -> timestamp when live→final was detected (drives the Custom Link post-final grace window)

// ── Connect to Stream Deck ────────────────────────────────────────────────────
log('Connecting to Stream Deck on port', sdPort);
const ws = new SimpleWS(sdPort);

ws.on('open', () => {
    log('WS open — registering plugin');
    ws.send(JSON.stringify({ event: registerEvent, uuid: pluginUUID }));
});

ws.on('message', raw => {
    let ev;
    try { ev = JSON.parse(raw); } catch (e) { log('Bad JSON:', e.message); return; }
    log('← SD event:', ev.event, ev.context ? ev.context.slice(0, 8) : '');
    try { handleEvent(ev); } catch (e) { log('handleEvent crash:', e.stack || e.message); }
});

ws.on('error', err => log('WS error:', err.message));
ws.on('close', ()  => {
    log('WS closed — exiting so Stream Deck can restart');
    setTimeout(() => process.exit(0), 2000);
});

// ── Stream Deck event handler ─────────────────────────────────────────────────
function handleEvent(ev) {
    const { event, context, payload } = ev;
    // Scoreboard keys are a separate action with their own handler (see the
    // Scoreboard section at the bottom of this file).
    if (ev.action === BOARD_ACTION || (context && boardKeys.has(context))) { handleBoardEvent(ev); return; }
    switch (event) {

        case 'willAppear':
            instances.set(context, (payload && payload.settings) || {});
            log('willAppear — settings:', instances.get(context));
            if (refreshTimers.has(context)) clearInterval(refreshTimers.get(context));
            refreshTimers.set(context, setInterval(() => refreshKey(context), 30_000));
            refreshKey(context);
            break;

        case 'willDisappear':
            instances.delete(context);
            prevScores.delete(context);
            prevState.delete(context);
            goalHigh.delete(context);
            lastRender.delete(context);
            currentGame.delete(context);
            gameFinalAt.delete(context);
            refreshing.delete(context);
            flashing.delete(context);
            if (refreshTimers.has(context)) {
                clearInterval(refreshTimers.get(context));
                refreshTimers.delete(context);
            }
            break;

        case 'didReceiveSettings':
            instances.set(context, (payload && payload.settings) || {});
            log('didReceiveSettings:', instances.get(context));
            lastRender.delete(context);
            refreshKey(context);
            break;

        case 'keyUp': {
            const cfg  = instances.get(context) || {};
            const game = currentGame.get(context);
            const url  = resolveLink(cfg, game, context);
            log('keyUp — opening URL:', url);
            if (url) ws.send(JSON.stringify({ event: 'openUrl', payload: { url } }));
            if (!(game && game.link)) {
                lastRender.delete(context);
                refreshKey(context);
            }
            break;
        }

        case 'sendToPlugin':
            if (payload && payload.event === 'requestTeams') {
                sendLiveTeams(context).catch(e => log('sendLiveTeams error:', e.message));
            } else if (payload && payload.settings) {
                instances.set(context, payload.settings);
                lastRender.delete(context);
                refreshKey(context);
            }
            break;
    }
}

// Where a key press goes when there's no game to link to (in practice, only
// the offseason — the rest of the year the key always shows the next game).
// NHL teams open their own NHL.com schedule, matching how the NFL/CFB plugins
// open the team's ESPN schedule. NHL.com team URLs use the nickname with the
// spaces dropped (mapleleafs, goldenknights, bluejackets), except Utah, which
// is /utah. AHL/ECHL team sites aren't consistent enough to build reliably,
// so those stay on the league schedule.
const NHL_SLUG_OVERRIDES = { UTA: 'utah' };
function scheduleFallbackUrl(league, teamId) {
    if (league === 'ahl')  return 'https://theahl.com/stats/schedule';
    if (league === 'echl') return 'https://echl.com/schedule';
    if (league === 'pwhl') return 'https://www.thepwhl.com/en/schedule';
    if (isCollege(league)) {
        const web = ESPN_HOCKEY[league].api;
        return teamId ? `https://www.espn.com/${web}/team/schedule/_/id/${teamId}` : `https://www.espn.com/${web}/schedule`;
    }
    const team = teamId && TEAMS.nhl[teamId];
    if (team) {
        const slug = NHL_SLUG_OVERRIDES[teamId] || team.name.toLowerCase().replace(/[^a-z]/g, '');
        return `https://www.nhl.com/${slug}/schedule`;
    }
    return 'https://www.nhl.com/schedule';
}

// Same pattern as the MLB/MiLB/CFB plugins' Custom Link option: Gamecenter (or
// the AHL/ECHL game report, or the PWHL Game Center) until the game actually starts, then the user's own
// link — e.g. a regional sports network's live-game page — through the final
// and for 30 minutes after it, then back to Gamecenter for the recap. Falls
// back to the normal link if no custom URL is configured yet, or if the game
// hasn't started, so the key never opens a blank tab or jumps the gun on a
// stream that isn't live yet.
// Tidies a user-typed Custom Link: trims whitespace and adds https:// when no
// scheme was typed ("www.foxsports.com/live/sny" -> "https://www.foxsports.com/live/sny"),
// since Stream Deck won't open a bare domain as a web page. Returns '' for
// anything that can't be a web link (blank, or a non-http scheme like file:),
// so callers fall back to the default link instead of opening nothing.
function normalizeCustomUrl(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    if (/^https?:\/\//i.test(s)) return s;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) || /^(javascript|data|file|vbscript|mailto):/i.test(s)) return '';
    return 'https://' + s.replace(/^\/+/, '');
}

const CUSTOM_LINK_FINAL_GRACE_MS = 30 * 60 * 1000;
function resolveLink(cfg, game, context) {
    const customUrl = normalizeCustomUrl(cfg.customLink);
    if (cfg.linkType === 'custom' && customUrl) {
        let useCustom = !!game && (game.state === 'live' || game.state === 'final');
        if (useCustom && game.state === 'final') {
            const finalAt = gameFinalAt.get(context);
            if (!finalAt || Date.now() - finalAt > CUSTOM_LINK_FINAL_GRACE_MS) useCustom = false;
        }
        if (useCustom) return customUrl;
    }
    if (game && game.link) return game.link;
    return scheduleFallbackUrl(cfg.league || 'nhl', cfg.teamId);
}

// ── Refresh one key ───────────────────────────────────────────────────────────
async function refreshKey(context) {
    if (refreshing.has(context)) { log('Refresh already in progress, skipping'); return; }
    if (flashing.has(context))   { log('Flash in progress, skipping refresh'); return; }

    const cfg = instances.get(context);
    if (!cfg || !cfg.teamId) {
        setKey(context, ['Select a', 'Team in', 'Settings']);
        return;
    }

    const league = cfg.league || 'nhl';

    refreshing.add(context);
    log('Refreshing', league, cfg.teamAbbr || cfg.teamId);
    try {
        const game = await fetchGame(league, cfg.teamId);
        // The key may have left the screen while the request was in flight;
        // presenting now would re-create its per-key memory for nothing.
        if (!instances.has(context)) return;
        presentGame(context, game, cfg);
    } catch (err) {
        log('Fetch error:', err.message);
        setKey(context, [cfg.teamAbbr || leagueLabel(league), 'Err'], undefined, resolveBgColor(cfg));
    } finally {
        refreshing.delete(context);
    }
}

// Draws one key for one game: fireworks on live → final, the goal lamp (or
// flash) + goal card, or the plain score. Shared by team keys (refreshKey)
// and Scoreboard keys (renderBoardKey).
function presentGame(context, game, cfg) {
    const league = cfg.league || 'nhl';
    currentGame.set(context, game || null);
    const gid = game ? (game.eventId || game.link || game.matchup) : null;

    // Detect live → final transition and play fireworks. Per-key memory is
    // matched by game, so a Scoreboard key whose slot moves to a different
    // game never compares one game against another.
    const prevGame      = prevState.get(context);
    const prevGameState = prevGame && prevGame.gid === gid ? prevGame.state : null;
    prevState.set(context, game ? { gid, state: game.state } : null);
    if (!game || game.state !== 'final') gameFinalAt.delete(context);
    if (prevGameState === 'live' && game && game.state === 'final' && game.tie) {
        gameFinalAt.set(context, Date.now()); // a college game can end tied: no winner, no fireworks
        log('Final — tie, no fireworks');
    } else if (prevGameState === 'live' && game && game.state === 'final') {
        gameFinalAt.set(context, Date.now()); // starts the Custom Link post-final grace window
        // ESPN (college) names the winner, which matters after a shootout; the other feeds go by goals.
        const winnerIsHome = game.winner ? game.winner === 'home' : game.homeGoals >= game.awayGoals;
        const winnerId     = winnerIsHome ? game.homeId : game.awayId;
        log('Game over — fireworks for', teamName(league, winnerId));
        refreshing.delete(context);
        playFireworks(context, teamName(league, winnerId), teamColor(league, winnerId)).catch(e => log('fireworks error:', e.message));
        return;
    }

    const lines   = buildLines(game, cfg);
    const spacing = lines.spacing || (lines.some(l => typeof l === 'object') ? 1.2 : 1.4);
    log('→', JSON.stringify(lines));

    // Detect score change on live games. Any goal, either team, plays the goal
    // lamp on the scoring team's color, then (NHL only) a label card with the
    // team and strength. If the user turned the lamp off in settings it falls
    // back to a solid flash in the scoring team's color.
    const prevRaw = prevScores.get(context);
    const prev    = prevRaw && prevRaw.gid === gid ? prevRaw : null;
    if (prevRaw && !prev) goalHigh.delete(context); // slot moved to a different game
    if (game && game.state === 'live') {
        prevScores.set(context, { gid, awayGoals: game.awayGoals, homeGoals: game.homeGoals });

        // Highest score seen this game, per team. The lamp only fires when a score
        // goes above it, so a goal that's overturned and later counted again
        // doesn't replay. First poll of a game seeds it (no lamp on first load).
        const hi = goalHigh.get(context) || { awayGoals: game.awayGoals, homeGoals: game.homeGoals };
        const lampNew = game.awayGoals > hi.awayGoals || game.homeGoals > hi.homeGoals;
        goalHigh.set(context, {
            awayGoals: Math.max(hi.awayGoals, game.awayGoals),
            homeGoals: Math.max(hi.homeGoals, game.homeGoals)
        });

        if (prev) {
            const awayScored = game.awayGoals > prev.awayGoals;
            const homeScored = game.homeGoals > prev.homeGoals;
            if (awayScored || homeScored) {
                if (goalLampEnabled(cfg)) {
                    if (lampNew) {
                        const both     = awayScored && homeScored;
                        const scorerId = both ? null : awayScored ? game.awayId : game.homeId;
                        const lampBg   = both ? 'black' : teamColor(league, scorerId);
                        const scored   = both ? 0 : awayScored ? game.awayGoals - prev.awayGoals : game.homeGoals - prev.homeGoals;
                        const card     = both ? null : goalLabelLines(league, game, scorerId, awayScored ? game.awayAbbr : game.homeAbbr, scored);
                        log('Goal — playing goal lamp', lampBg, card ? JSON.stringify(card) : '(no label card)');
                        refreshing.delete(context);
                        playGoalLamp(context, lines, spacing, resolveBgColor(cfg), lampBg, card).catch(e => log('goal lamp error:', e.message));
                        return;
                    }
                    log('Score went back up after a drop — skipping goal lamp');
                } else {
                    const color = (awayScored && homeScored) ? '#FFFFFF' // white, so it shows on black
                        : awayScored ? teamColor(league, game.awayId)
                                     : teamColor(league, game.homeId);
                    log('Goal — flashing', color);
                    refreshing.delete(context);
                    flashKey(context, color, lines, spacing, resolveBgColor(cfg)).catch(e => log('flashKey error:', e.message));
                    return;
                }
            }
        }
    } else {
        prevScores.delete(context);
        goalHigh.delete(context);
    }

    setKey(context, lines, spacing, resolveBgColor(cfg));
}

// ── Build key display lines ───────────────────────────────────────────────────
function buildLines(game, cfg) {
    const abbr = cfg.teamAbbr || leagueLabel(cfg.league);
    if (!game)                     return offseasonLines(abbr);
    // Upcoming game (today, or the next one on an off day): stacked layout,
    // day line by calendar days — see pregameLines / pregameWhen.
    if (game.state === 'nextgame' || game.state === 'preview') {
        const when = game.startIso ? pregameWhen(game.startIso, new Date(), false) : { day: null, time: game.time };
        if (game.pre) return pregameLines(game.awayAbbr, game.homeAbbr, false, null, null, preseasonDayLines(game, when));
        return pregameLines(game.awayAbbr, game.homeAbbr, false, when.day, when.time);
    }
    if (game.state === 'ppd')      return pregameLines(game.awayAbbr, game.homeAbbr, false, null, null, { text: 'PPD', fs: 14, color: '#E74C3C' });
    // Score lines start at 18 and shrink (both together) only when a line won't
    // fit: college abbreviations run to four or five letters ("MRMK 10").
    const awayText = game.awayAbbr + ' ' + game.awayGoals, homeText = game.homeAbbr + ' ' + game.homeGoals;
    const fitScore = t => { let fs = 18; while (fs > 10 && preWidth(t, fs) > 64) fs--; return fs; };
    const sfs = Math.min(fitScore(awayText), fitScore(homeText));
    if (game.state === 'live')     return [
        { text: awayText,       fs: sfs },
        { text: homeText,       fs: sfs },
        { text: game.periodStr, fs: 11, color: '#FFD700' },
    ];
    if (game.state === 'final') {
        const label = game.endedIn === 'OT' ? 'Final/OT'
                    : game.endedIn === 'SO' ? 'Final/SO'
                    : 'Final';
        return [
            { text: awayText, fs: sfs },
            { text: homeText, fs: sfs },
            { text: label,    fs: 12, color: '#FFD700' },
        ];
    }
    return [abbr, '---'];
}

// ── League config ──────────────────────────────────────────────────────────────
// AHL / ECHL / PWHL run on the HockeyTech/LeagueStat platform (lscluster.hockeytech.com) —
// the same backend that powers theahl.com, echl.com and thepwhl.com. The key + client_code below
// were captured from those sites' own public network traffic (same undocumented,
// no-signup access model as the NHL's api-web.nhle.com). They could rotate without
// notice; if scores stop loading for AHL/ECHL/PWHL, that's the first thing to re-check.
const HOCKEYTECH = {
    ahl:  { key: 'ccb91f29d6744675', client_code: 'ahl',  site_id: '3' },
    echl: { key: '2c2b89ea7345cae8', client_code: 'echl', site_id: '0' },
    pwhl: { key: '446521baf8c38984', client_code: 'pwhl', site_id: '0' },
};

// College hockey (Division I men's and women's) comes from ESPN's public site
// API — the same feed the NBA/NFL/CFB plugins use. Team ids are ESPN's.
const ESPN_HOCKEY = {
    ncaam: { label: 'NCAA M', api: 'mens-college-hockey' },
    ncaaw: { label: 'NCAA W', api: 'womens-college-hockey' },
};
const ESPN_SITE   = 'https://site.api.espn.com/apis/site/v2/sports/hockey/';
// Our own abbreviations where ESPN's scoreboard sends a long one (keyed by league, then ESPN team id).
const ESPN_ABBR_OVERRIDE = { ncaam: { '284': 'STO' }, ncaaw: { '284': 'STO' } };
const espnAbbr = (league, t) => (t && ESPN_ABBR_OVERRIDE[league]?.[String(t.id)]) || t?.abbreviation;
const isCollege   = league => !!ESPN_HOCKEY[league];
const leagueLabel = league => isCollege(league) ? ESPN_HOCKEY[league].label : String(league || 'nhl').toUpperCase();

// ── Team data (id → name, division, primary color) ────────────────────────────
// NHL is keyed by team abbreviation (matches api-web.nhle.com).
// AHL / ECHL / PWHL are keyed by numeric HockeyTech team id (matches lscluster.hockeytech.com).
// AHL/ECHL/PWHL colors are best-effort approximations of real team branding (the
// HockeyTech feed doesn't provide hex colors) — safe to refine later.
const TEAMS = {
    nhl: {
        'ANA': { abbr: 'ANA', name: 'Ducks',          color: '#F47A38' },
        'BOS': { abbr: 'BOS', name: 'Bruins',         color: '#FCB514' },
        'BUF': { abbr: 'BUF', name: 'Sabres',         color: '#003087' },
        'CAR': { abbr: 'CAR', name: 'Hurricanes',     color: '#CC0000' },
        'CBJ': { abbr: 'CBJ', name: 'Blue Jackets',   color: '#002654' },
        'CGY': { abbr: 'CGY', name: 'Flames',         color: '#C8102E' },
        'CHI': { abbr: 'CHI', name: 'Blackhawks',     color: '#CF0A2C' },
        'COL': { abbr: 'COL', name: 'Avalanche',      color: '#6F263D' },
        'DAL': { abbr: 'DAL', name: 'Stars',          color: '#006847' },
        'DET': { abbr: 'DET', name: 'Red Wings',      color: '#CE1126' },
        'EDM': { abbr: 'EDM', name: 'Oilers',         color: '#FF4C00' },
        'FLA': { abbr: 'FLA', name: 'Panthers',       color: '#C8102E' },
        'LAK': { abbr: 'LAK', name: 'Kings',          color: '#111111' },
        'MIN': { abbr: 'MIN', name: 'Wild',           color: '#154734' },
        'MTL': { abbr: 'MTL', name: 'Canadiens',      color: '#AF1E2D' },
        'NJD': { abbr: 'NJD', name: 'Devils',         color: '#CE1126' },
        'NSH': { abbr: 'NSH', name: 'Predators',      color: '#FFB81C' },
        'NYI': { abbr: 'NYI', name: 'Islanders',      color: '#00539B' },
        'NYR': { abbr: 'NYR', name: 'Rangers',        color: '#0038A8' },
        'OTT': { abbr: 'OTT', name: 'Senators',       color: '#E31837' },
        'PHI': { abbr: 'PHI', name: 'Flyers',         color: '#F74902' },
        'PIT': { abbr: 'PIT', name: 'Penguins',       color: '#FCB514' },
        'SEA': { abbr: 'SEA', name: 'Kraken',         color: '#001628' },
        'SJS': { abbr: 'SJS', name: 'Sharks',         color: '#006D75' },
        'STL': { abbr: 'STL', name: 'Blues',          color: '#002F87' },
        'TBL': { abbr: 'TBL', name: 'Lightning',      color: '#002868' },
        'TOR': { abbr: 'TOR', name: 'Maple Leafs',    color: '#00205B' },
        'UTA': { abbr: 'UTA', name: 'Mammoth',        color: '#69B3E7' },
        'VAN': { abbr: 'VAN', name: 'Canucks',        color: '#00843D' },
        'VGK': { abbr: 'VGK', name: 'Golden Knights', color: '#B4975A' },
        'WSH': { abbr: 'WSH', name: 'Capitals',       color: '#C8102E' },
        'WPG': { abbr: 'WPG', name: 'Jets',           color: '#041E42' },
    },
    ahl: {
        '384': { abbr: 'CLT', name: 'Checkers',       color: '#E03A3E' },
        '307': { abbr: 'HFD', name: 'Wolf Pack',      color: '#0038A8' },
        '319': { abbr: 'HER', name: 'Bears',          color: '#4E3629' },
        '313': { abbr: 'LV',  name: 'Phantoms',       color: '#F58426' },
        '309': { abbr: 'PRO', name: 'Bruins',         color: '#FFB81C' },
        '411': { abbr: 'SPR', name: 'Thunderbirds',   color: '#0066B3' },
        '316': { abbr: 'WBS', name: 'Penguins',       color: '#FCB514' },
        '330': { abbr: 'CHI', name: 'Wolves',         color: '#A6192E' },
        '328': { abbr: 'GR',  name: 'Griffins',       color: '#CE1126' },
        '389': { abbr: 'IA',  name: 'Wild',           color: '#154734' },
        '321': { abbr: 'MB',  name: 'Moose',          color: '#041E42' },
        '327': { abbr: 'MIL', name: 'Admirals',       color: '#FFB81C' },
        '372': { abbr: 'RFD', name: 'IceHogs',        color: '#CE0E2D' },
        '380': { abbr: 'TEX', name: 'Stars',          color: '#006847' },
        '413': { abbr: 'BEL', name: 'Senators',       color: '#C52032' },
        '373': { abbr: 'CLE', name: 'Monsters',       color: '#002654' },
        '457': { abbr: 'HAM', name: 'Hammers',        color: '#FFC627' },
        '415': { abbr: 'LAV', name: 'Rocket',         color: '#AF1E2D' },
        '323': { abbr: 'ROC', name: 'Americans',      color: '#002F6C' },
        '324': { abbr: 'SYR', name: 'Crunch',         color: '#003087' },
        '335': { abbr: 'TOR', name: 'Marlies',        color: '#00205B' },
        '390': { abbr: 'UTC', name: 'Comets',         color: '#C8102E' },
        '440': { abbr: 'ABB', name: 'Canucks',        color: '#00205B' },
        '402': { abbr: 'BAK', name: 'Condors',        color: '#FF4C00' },
        '444': { abbr: 'CGY', name: 'Wranglers',      color: '#C8102E' },
        '445': { abbr: 'CV',  name: 'Firebirds',      color: '#E4572E' },
        '419': { abbr: 'COL', name: 'Eagles',         color: '#6F263D' },
        '437': { abbr: 'HSK', name: 'Silver Knights', color: '#B4975A' },
        '403': { abbr: 'ONT', name: 'Reign',          color: '#582C83' },
        '404': { abbr: 'SD',  name: 'Gulls',          color: '#F47A38' },
        '405': { abbr: 'SJ',  name: 'Barracuda',      color: '#006D75' },
        '412': { abbr: 'TUC', name: 'Roadrunners',    color: '#8DC63F' },
    },
    echl: {
        '107': { abbr: 'BLM', name: 'Bison',           color: '#002855' },
        '5':   { abbr: 'CIN', name: 'Cyclones',        color: '#003DA5' },
        '60':  { abbr: 'FW',  name: 'Komets',          color: '#F58025' },
        '65':  { abbr: 'IND', name: 'Fuel',             color: '#F26522' },
        '50':  { abbr: 'KAL', name: 'Wings',           color: '#E03A3E' },
        '21':  { abbr: 'TOL', name: 'Walleye',         color: '#00843D' },
        '25':  { abbr: 'WHL', name: 'Nailers',         color: '#FFB81C' },
        '66':  { abbr: 'ALN', name: 'Americans',       color: '#002868' },
        '11':  { abbr: 'IDH', name: 'Steelheads',      color: '#00563F' },
        '68':  { abbr: 'KC',  name: 'Mavericks',       color: '#002F6C' },
        '114': { abbr: 'NM',  name: 'Goatheads',       color: '#C5A253' },
        '70':  { abbr: 'RC',  name: 'Rush',            color: '#007A87' },
        '106': { abbr: 'TAH', name: 'Knight Monsters', color: '#003057' },
        '71':  { abbr: 'TUL', name: 'Oilers',          color: '#F26522' },
        '72':  { abbr: 'WIC', name: 'Thunder',         color: '#002D62' },
        '74':  { abbr: 'ADK', name: 'Thunder',         color: '#002855' },
        '108': { abbr: 'GSO', name: 'Gargoyles',       color: '#4B0082' },
        '82':  { abbr: 'MNE', name: 'Mariners',        color: '#002F6C' },
        '76':  { abbr: 'NOR', name: 'Admirals',        color: '#041E42' },
        '17':  { abbr: 'REA', name: 'Royals',          color: '#4B2E83' },
        '113': { abbr: 'TRE', name: 'Ironhawks',       color: '#1C1C1C' },
        '99':  { abbr: 'TR',  name: 'Lions',           color: '#C8102E' },
        '77':  { abbr: 'WOR', name: 'Railers',         color: '#0A3161' },
        '10':  { abbr: 'ATL', name: 'Gladiators',      color: '#C8102E' },
        '8':   { abbr: 'FLA', name: 'Everblades',      color: '#002F6C' },
        '52':  { abbr: 'GVL', name: 'Swamp Rabbits',   color: '#00843D' },
        '79':  { abbr: 'JAX', name: 'Icemen',          color: '#041E42' },
        '61':  { abbr: 'ORL', name: 'Solar Bears',     color: '#0033A0' },
        '102': { abbr: 'SAV', name: 'Ghost Pirates',   color: '#00A99D' },
        '18':  { abbr: 'SC',  name: 'Stingrays',       color: '#002F6C' },
    },
    // PWHL: conf is the conference (the feed puts every team in one "PWHL"
    // division, so the settings panel's East/West grouping comes from here).
    pwhl: {
        '1':  { abbr: 'BOS', name: 'Fleet',      conf: 'East', color: '#1F5C47' },
        '11': { abbr: 'HAM', name: 'Havoc',      conf: 'East', color: '#F47127' },
        '3':  { abbr: 'MTL', name: 'Victoire',   conf: 'East', color: '#862633' },
        '4':  { abbr: 'NY',  name: 'Sirens',     conf: 'East', color: '#00788C' },
        '5':  { abbr: 'OTT', name: 'Charge',     conf: 'East', color: '#C8102E' },
        '6':  { abbr: 'TOR', name: 'Sceptres',   conf: 'East', color: '#307FE2' },
        '10': { abbr: 'DET', name: 'Clutch',     conf: 'West', color: '#C4373A' },
        '12': { abbr: 'VGS', name: 'Vanguards',  conf: 'West', color: '#717436' },
        '2':  { abbr: 'MIN', name: 'Frost',      conf: 'West', color: '#5E2D91' },
        '13': { abbr: 'SJ',  name: 'Sea Lions',  conf: 'West', color: '#3C6DB1' },
        '8':  { abbr: 'SEA', name: 'Torrent',    conf: 'West', color: '#00575C' },
        '9':  { abbr: 'VAN', name: 'Goldeneyes', conf: 'West', color: '#C99A2E' },
    },
};

// College teams aren't in the table above: their name and color are remembered
// from each ESPN response as games come in (DYN_TEAMS). A near-black primary
// would flash invisibly on a black key, so the alternate (or white) stands in.
const DYN_TEAMS = {}; // league -> id -> { abbr, name, color }
function luminance(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
    if (!m) return 1;
    const n = parseInt(m[1], 16);
    const ch = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    return 0.2126 * ch((n >> 16) & 255) + 0.7152 * ch((n >> 8) & 255) + 0.0722 * ch(n & 255);
}
function rememberTeam(league, t) {
    if (!t || !t.id) return;
    const hex = c => c ? '#' + String(c).replace(/^#/, '') : null;
    const primary = hex(t.color), alt = hex(t.alternateColor);
    const color = primary && luminance(primary) >= 0.04 ? primary : alt && luminance(alt) >= 0.04 ? alt : '#FFFFFF';
    const short = String(t.shortDisplayName || t.location || '');
    (DYN_TEAMS[league] = DYN_TEAMS[league] || {})[String(t.id)] = {
        abbr: espnAbbr(league, t), name: short && short.length <= 11 ? short : espnAbbr(league, t), color,
    };
}
const teamInfo  = (league, id) => TEAMS[league]?.[id] || DYN_TEAMS[league]?.[id];
const teamColor = (league, id) => teamInfo(league, id)?.color || '#FFFFFF';
const teamName  = (league, id) => teamInfo(league, id)?.name  || (id || '');
const teamAbbr  = (league, id) => teamInfo(league, id)?.abbr  || String(id || '???');

// ── Period label (NHL only — AHL/ECHL/PWHL use the feed's own period names) ────────
function periodLabel(period, playoff) {
    if (period === 4) return 'OT';
    if (period >= 5)  return playoff ? (period - 3) + 'OT' : 'SO';
    return ['', '1st', '2nd', '3rd'][period] || (period + 'th');
}

// Live key line, same for every league: clock first ("8:16 2nd", "3:10 OT"),
// "2nd INT" in intermission, "SO" in a shootout.
function livePeriodStr(label, clock, inInt) {
    if (/^SO$/i.test(label)) return 'SO';
    if (inInt) return label + ' INT';
    // No leading zero on the minutes: 8:16, 0:45.
    const c = String(clock || '').trim().replace(/^0(\d:)/, '$1');
    return (c + ' ' + label).trim();
}

// HockeyTech's PeriodNameShort varies by league: the PWHL sends a bare "2",
// others "2nd", "OT1", "SO". Normalize to the NHL keys' form: 1st/2nd/3rd,
// OT (2OT, 3OT in the playoffs), SO (a bare 5 in the regular season).
function htPeriodLabel(short, period, playoff) {
    const raw = String(short || period || '1').trim().toUpperCase();
    if (/SO|SHOOT/.test(raw)) return 'SO';
    const ot = raw.match(/^(\d*)\s*OT\s*(\d*)$/);
    if (ot) { const n = parseInt(ot[1] || ot[2] || '1', 10); return n > 1 ? n + 'OT' : 'OT'; }
    const n = parseInt(raw, 10);
    if (!isNaN(n)) if (n <= 3) return ['', '1st', '2nd', '3rd'][Math.max(n, 1)];
        if (n === 4) return 'OT';
        return playoff ? (n - 3) + 'OT' : 'SO';   // regular season: one OT, then the shootout
    return raw.toLowerCase().replace(/^(\d)(st|nd|rd|th)$/, '$1$2') || '1st';
}

// ── Fetch dispatcher ──────────────────────────────────────────────────────────
function fetchGame(league, teamId) {
    if (HOCKEYTECH[league]) return fetchHockeyTechGame(league, teamId);
    if (isCollege(league))  return fetchEspnHockeyGame(league, teamId);
    return fetchNhlGame(teamId);
}

// "Today" as YYYY-MM-DD. The NHL's and HockeyTech's game dates are US Eastern
// dates, so the date is read in America/New_York rather than from the host
// clock — a viewer in London or Tokyo would otherwise ask for tomorrow's slate
// while tonight's games were still on. The day rolls over at 5:00 AM Eastern
// (= 2:00 AM Pacific, the old West Coast behavior), so a late-running game or
// its final stays on the key well past midnight everywhere. Shared by the NHL
// date-scoped fetch and the HockeyTech preview/next-game classifier below.
const ET_ZONE   = 'America/New_York';
const ET_FORMAT = new Intl.DateTimeFormat('en-US', {
    timeZone: ET_ZONE, hourCycle: 'h23',
    year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
});
const DAY_ROLLOVER_ET_HOUR = 5;

function etParts(ms) {
    const o = {};
    for (const p of ET_FORMAT.formatToParts(new Date(ms))) o[p.type] = p.value;
    return { year: +o.year, month: +o.month, day: +o.day };
}
function todayDateStr() {
    const p = etParts(Date.now() - DAY_ROLLOVER_ET_HOUR * 3600e3);
    return p.year + '-' + String(p.month).padStart(2, '0') + '-' + String(p.day).padStart(2, '0');
}

// Off days look ahead a set number of days per league; nothing in that window =
// offseason. Keeps keys from showing a game months away all summer. 15 days for
// the pro leagues (none has a longer in-season break); 50 for college hockey,
// whose winter break can run well past a month.
const LOOKAHEAD_DAYS = 15;
const COLLEGE_LOOKAHEAD_DAYS = 50;
const lookaheadDays = league => (league === 'ncaam' || league === 'ncaaw') ? COLLEGE_LOOKAHEAD_DAYS : LOOKAHEAD_DAYS;
function lookaheadLimitStr(league) {
    const d = new Date(todayDateStr() + 'T12:00:00Z');
    d.setUTCDate(d.getUTCDate() + lookaheadDays(league));
    return d.toISOString().slice(0, 10);
}
const beyondLookahead = (ymd, league) => !!ymd && String(ymd).slice(0, 10) > lookaheadLimitStr(league);

// ── Shared fetch cache ────────────────────────────────────────────────────────
// Every feed read goes through cachedJson(): one request per URL per TTL no
// matter how many keys (team keys and Scoreboard keys alike) ask for it, and
// keys that ask while the request is still in flight share its promise — so 16
// keys starting together cost 1 request, not 16.
//
// If a feed stops answering, the last good response for that same URL keeps
// driving the keys for up to STALE_MAX_MS instead of dropping every key to
// "Err", and a small amber dot marks them as not live (isStale(), drawn by
// setKey). Failures with nothing usable cached still reject, as before.
const FETCH_TTL_MS = 20_000;
const STALE_MAX_MS = 10 * 60_000;
const jsonCache = new Map(); // url -> { at, promise }
const jsonGood  = new Map(); // url -> { at, data }   last good response
const jsonFails = new Map(); // url -> time it started failing (served stale since)

function isStale() {
    const now = Date.now();
    for (const [u, t] of jsonFails) if (now - t > STALE_MAX_MS) jsonFails.delete(u);
    return jsonFails.size > 0;
}

function cachedJson(url, ttlMs = FETCH_TTL_MS) {
    const now = Date.now();
    const hit = jsonCache.get(url);
    if (hit && now - hit.at < ttlMs) return hit.promise;

    // keep the maps bounded: dated URLs pile up over a long session
    for (const [u, v] of jsonCache) if (now - v.at > STALE_MAX_MS) jsonCache.delete(u);
    for (const [u, v] of jsonGood)  if (now - v.at > STALE_MAX_MS) jsonGood.delete(u);

    const promise = httpsGetJson(url).then(data => {
        jsonGood.set(url, { at: Date.now(), data });
        if (jsonFails.delete(url)) log('Feed answering again — data live');
        return data;
    }, err => {
        const good = jsonGood.get(url);
        if (good && Date.now() - good.at < STALE_MAX_MS) {
            if (!jsonFails.has(url)) { jsonFails.set(url, Date.now()); log('Feed failed — showing cached data:', err.message); }
            return good.data;
        }
        if (jsonCache.get(url) && jsonCache.get(url).promise === promise) jsonCache.delete(url); // retry on the next poll
        throw err;
    });
    jsonCache.set(url, { at: now, promise });
    return promise;
}

// ── NHL API ───────────────────────────────────────────────────────────────────
async function fetchNhlGame(teamAbbrVal) {
    const data = await cachedJson('https://api-web.nhle.com/v1/score/' + todayDateStr());
    const game = parseNhlScores(data, teamAbbrVal);
    if (game) return game;
    // Off day — look ahead instead of a dead-end "No Game"
    try { return await fetchNhlNextGame(teamAbbrVal); } catch (e) { return null; }
}

// GET a URL as parsed JSON, following redirects (api-web.nhle.com uses a 307 to
// resolve keywords like ".../now" to a concrete dated URL — plain https.get()
// does not follow those on its own). The socket timeout only fires when the
// connection goes quiet, so FETCH_DEADLINE_MS caps the whole request, and the
// promise settles exactly once whichever way it ends.
const FETCH_DEADLINE_MS = 20_000;

function httpsGetJson(url, redirectsLeft = 3) {
    return new Promise((resolve, reject) => {
        let settled = false, deadline = null;
        const settle = (fn, value) => { if (settled) return; settled = true; clearTimeout(deadline); fn(value); };

        // ESPN's edge turns away requests that don't look like a browser (same as the NBA/NFL/CFB plugins).
        const headers = /\.espn\.com\//.test(url)
            ? { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15', 'Accept': 'application/json, text/plain, */*' }
            : { 'User-Agent': 'StreamDeckHockeyScores/1.0' };
        const req = https.get(url, { headers }, res => {
            if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location && redirectsLeft > 0) {
                res.resume();
                httpsGetJson(res.headers.location, redirectsLeft - 1).then(v => settle(resolve, v), e => settle(reject, e));
                return;
            }
            let body = '';
            res.on('data', chunk => body += chunk);
            res.on('error', e => settle(reject, e));
            res.on('end', () => {
                try { settle(resolve, JSON.parse(body)); }
                catch (e) { settle(reject, e); }
            });
        });

        deadline = setTimeout(() => { req.destroy(); settle(reject, new Error('Request timed out')); }, FETCH_DEADLINE_MS);
        req.on('error', e => settle(reject, e));
        req.setTimeout(10_000, () => { req.destroy(); settle(reject, new Error('Request timed out')); });
    });
}

// ── Next scheduled game (shown on off days instead of a dead-end "No Game") ──
// The club-schedule "week" view returns a rolling window starting today; chase
// nextStartDate forward a few times to cover gaps longer than a week (All-Star
// break, playoff layoffs) without walking arbitrarily far into the off-season.
const NEXT_GAME_TTL_MS = 5 * 60_000; // off-day lookups: the schedule rarely changes, so don't ask every 30 s per key
async function fetchNhlNextGame(teamAbbrVal, weekStart = 'now', hopsLeft = 4) {
    const url  = 'https://api-web.nhle.com/v1/club-schedule/' + teamAbbrVal + '/week/' + weekStart;
    const data = await cachedJson(url, NEXT_GAME_TTL_MS);

    const games = (data?.games || []).slice().sort((a, b) => new Date(a.startTimeUTC) - new Date(b.startTimeUTC));
    const g     = games.find(g => g.gameState === 'FUT' || g.gameState === 'PRE');

    if (g && beyondLookahead(g.gameDate, 'nhl')) return null;   // offseason
    if (g) {
        const awayId    = g.awayTeam?.abbrev || '???';
        const homeId    = g.homeTeam?.abbrev || '???';
        const matchup   = awayId + ' @ ' + homeId;
        const gameDate  = g.gameDate || '';
        const link      = buildNhlGameUrl(awayId, homeId, gameDate, g.id);
        return { state: 'nextgame', pre: g.gameType === 1, matchup, startIso: g.startTimeUTC, time: fmtTime(g.startTimeUTC), awayId, homeId, awayAbbr: awayId, homeAbbr: homeId, link };
    }

    if (hopsLeft > 0 && data?.nextStartDate) {
        return fetchNhlNextGame(teamAbbrVal, data.nextStartDate, hopsLeft - 1);
    }
    return null;
}

function parseNhlScores(data, teamAbbrVal) {
    try {
        const games = data?.games;
        if (!games?.length) { log('NHL API: no games today'); return null; }

        const g = games.find(g =>
            g?.awayTeam?.abbrev === teamAbbrVal || g?.homeTeam?.abbrev === teamAbbrVal
        );
        if (!g) { log('NHL API: no game for', teamAbbrVal); return null; }
        return parseNhlGame(g);
    } catch (e) {
        log('parseNhlScores error:', e.message);
        return null;
    }
}

// One game from the NHL /v1/score feed → the key's game object.
function parseNhlGame(g) {
    try {

        const awayId   = g.awayTeam?.abbrev || '???';
        const homeId   = g.homeTeam?.abbrev || '???';
        const awayAbbr = awayId, homeAbbr = homeId;
        const matchup  = awayAbbr + ' @ ' + homeAbbr;
        const gameId   = g.id;
        const gameDate = g.gameDate || '';
        const state    = g.gameState || '';
        const link     = buildNhlGameUrl(awayAbbr, homeAbbr, gameDate, gameId);

        log('NHL API:', state, matchup, 'id=' + gameId);

        // Postponed / cancelled
        const schedState = (g.gameScheduleState || '').toUpperCase();
        if (schedState === 'PPD' || schedState === 'CNCL') {
            return { state: 'ppd', matchup, awayId, homeId, awayAbbr, homeAbbr, link, eventId: gameId };
        }

        // Pre-game / future
        if (state === 'FUT' || state === 'PRE') {
            return { state: 'preview', pre: g.gameType === 1, matchup, startIso: g.startTimeUTC, time: fmtTime(g.startTimeUTC), awayId, homeId, awayAbbr, homeAbbr, link, eventId: gameId, startMs: Date.parse(g.startTimeUTC) };
        }

        const awayGoals = g.awayTeam?.score ?? 0;
        const homeGoals = g.homeTeam?.score ?? 0;

        // Final
        if (state === 'FINAL' || state === 'OFF') {
            const endedIn = g.gameOutcome?.lastPeriodType || 'REG'; // 'REG', 'OT', 'SO'
            return { state: 'final', matchup, awayId, homeId, awayAbbr, homeAbbr, awayGoals, homeGoals, endedIn, link, eventId: gameId };
        }

        // Live (LIVE or CRIT)
        const period         = g.period || 1;
        const timeRemaining  = g.clock?.timeRemaining || '??:??';
        const inIntermission = g.clock?.inIntermission || false;
        const pLabel         = periodLabel(period, g.gameType === 3);
        const periodStr      = livePeriodStr(pLabel, timeRemaining, inIntermission);

        // Latest goal's team / strength / modifier, for the label card after the
        // goal lamp. Already in this response — no extra request needed.
        const goals = Array.isArray(g.goals) ? g.goals : [];
        const lg    = goals[goals.length - 1];
        const lastGoal = lg ? {
            team:     lg.teamAbbrev?.default || lg.teamAbbrev || '',
            strength: (lg.strength || '').toLowerCase(),       // 'pp' | 'sh' | 'ev'
            modifier: (lg.goalModifier || '').toLowerCase(),   // 'empty-net' | 'penalty-shot' | 'none'
            count:    goals.length
        } : null;

        return { state: 'live', matchup, awayId, homeId, awayAbbr, homeAbbr, awayGoals, homeGoals, period, periodStr, link, lastGoal, eventId: gameId };

    } catch (e) {
        log('parseNhlGame error:', e.message);
        return null;
    }
}

function buildNhlGameUrl(awayAbbr, homeAbbr, gameDate, gameId) {
    if (!gameId) return 'https://www.nhl.com';
    const away = awayAbbr.toLowerCase();
    const home = homeAbbr.toLowerCase();
    const date = (gameDate || '').replace(/-/g, '/');
    return `https://www.nhl.com/gamecenter/${away}-vs-${home}/${date}/${gameId}`;
}

// ── AHL / ECHL / PWHL — HockeyTech API ────────────────────────────────────────────────
// One URL shape per window, so team keys and the Scoreboard share requests.
function hockeyTechUrl(league, back, ahead) {
    const conf = HOCKEYTECH[league];
    return 'https://lscluster.hockeytech.com/feed/index.php' +
        '?feed=modulekit&view=scorebar&numberofdaysback=' + back + '&numberofdaysahead=' + ahead +
        '&key=' + conf.key + '&client_code=' + conf.client_code + '&site_id=' + conf.site_id +
        '&lang=en&fmt=json';
}

// Where a key press goes for one AHL/ECHL/PWHL game. The PWHL's own site has a
// Game Center keyed by the same HockeyTech game id; AHL/ECHL keep the official
// game report.
function hockeyTechGameUrl(league, gameId) {
    if (league === 'pwhl') return 'https://www.thepwhl.com/en/stats/game-center/' + gameId;
    return 'https://lscluster.hockeytech.com/game_reports/official-game-report.php' +
        '?client_code=' + HOCKEYTECH[league].client_code + '&game_id=' + gameId + '&lang_id=1';
}

// HockeyTech has no per-game preseason flag: preseason is its own season ("2026-27
// Pre-Season"), so each league's season list (cached 6 h) says which SeasonIDs to mark.
const HT_PRE_SEASONS = {};   // league -> Set of SeasonIDs
const HT_PLAYOFF_SEASONS = {};   // league -> Set of playoff SeasonIDs
const htSeasonsAt    = {};   // league -> when the list was last asked for
async function loadHtPreseasons(league) {
    if (htSeasonsAt[league] && Date.now() - htSeasonsAt[league] < 6 * 3600e3) return;
    htSeasonsAt[league] = Date.now();
    const conf = HOCKEYTECH[league];
    const url  = 'https://lscluster.hockeytech.com/feed/index.php?feed=modulekit&view=seasons' +
        '&key=' + conf.key + '&client_code=' + conf.client_code + '&site_id=' + conf.site_id + '&lang=en&fmt=json';
    try {
        const data = await httpsGetJson(url);
        HT_PRE_SEASONS[league] = new Set((data?.SiteKit?.Seasons || [])
            .filter(s => /pre-?\s?season/i.test(s.season_name || '')).map(s => String(s.season_id)));
        HT_PLAYOFF_SEASONS[league] = new Set((data?.SiteKit?.Seasons || [])
            .filter(s => s.playoff === '1' || /playoff/i.test(s.season_name || '')).map(s => String(s.season_id)));
    } catch (e) {
        htSeasonsAt[league] = Date.now() - 5.5 * 3600e3;   // try again in about 30 min
        log(league.toUpperCase() + ' seasons list failed:', e.message);
    }
}
const isHtPlayoff   = (league, seasonId) => !!(HT_PLAYOFF_SEASONS[league] && HT_PLAYOFF_SEASONS[league].has(String(seasonId)));
const isHtPreseason = (league, seasonId) => !!(HT_PRE_SEASONS[league] && HT_PRE_SEASONS[league].has(String(seasonId)));

async function fetchHockeyTechGame(league, teamId) {
    const conf = HOCKEYTECH[league];
    const url  = hockeyTechUrl(league, 3, 3);
    await loadHtPreseasons(league);

    const data = await cachedJson(url);
    const game = parseHockeyTechScores(data, league, teamId);
    if (game) return game;

    // Off day — look ahead instead of a dead-end "No Game"
    try { return await fetchHockeyTechNextGame(league, teamId); }
    catch (e) { log('fetchHockeyTechNextGame error:', e.message); return null; }
}

// ── Next scheduled game (shown on off days instead of a dead-end "No Game") ──
// Widens the window to a forward-only 21 days (covers the 15-day look-ahead)
// since the scorebar call above had nothing current for this team.
async function fetchHockeyTechNextGame(league, teamId) {
    const conf = HOCKEYTECH[league];
    const url  = hockeyTechUrl(league, 0, 21);

    const data  = await cachedJson(url, NEXT_GAME_TTL_MS);
    const games = data?.SiteKit?.Scorebar || [];
    const matches = games
        .filter(g => String(g.HomeID) === String(teamId) || String(g.VisitorID) === String(teamId))
        .filter(g => { const s = classifyHockeyTechStatus(g).state; return s === 'preview' || s === 'nextgame'; })
        .filter(g => !beyondLookahead(g.Date, league))   // offseason past the look-ahead
        .sort((a, b) => new Date(a.GameDateISO8601 || a.Date) - new Date(b.GameDateISO8601 || b.Date));

    if (!matches.length) { log(league.toUpperCase() + ' API: no upcoming games in next 21 days for', teamId); return null; }

    const g         = matches[0];
    const awayId    = String(g.VisitorID);
    const homeId    = String(g.HomeID);
    const awayAbbr  = g.VisitorCode || teamAbbr(league, awayId);
    const homeAbbr  = g.HomeCode    || teamAbbr(league, homeId);
    const matchup   = awayAbbr + ' @ ' + homeAbbr;
    const link      = hockeyTechGameUrl(league, g.ID);
    const startISO  = g.GameDateISO8601 || g.Date;

    return { state: 'nextgame', pre: isHtPreseason(league, g.SeasonID), matchup, startIso: startISO, time: fmtTime(startISO), awayId, homeId, awayAbbr, homeAbbr, link };
}

// A final holds on the key only through the day rollover (5 AM ET, todayDateStr),
// the same as NHL keys; after that a final from an earlier day is dropped and the
// key moves on to the next game (fetchHockeyTechNextGame). This also covers the
// offseason, when the feed keeps returning a team's last playoff final long after.
function isStaleHockeyTechFinal(g) {
    if (classifyHockeyTechStatus(g).state !== 'final') return false;
    const gameDay = (g.Date || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(gameDay)) return false; // can't tell — keep it
    return gameDay < todayDateStr();
}

// Picks the single most relevant game for this team out of the ±3 day window:
// a game in progress beats an upcoming game, which beats a final. Finals from
// before today's rollover are dropped first, so a final holds only until 5 AM ET.
function parseHockeyTechScores(data, league, teamId) {
    try {
        const games = data?.SiteKit?.Scorebar;
        if (!games?.length) { log(league.toUpperCase() + ' API: no games in window'); return null; }

        const teamGames = games.filter(g => String(g.HomeID) === String(teamId) || String(g.VisitorID) === String(teamId));
        if (!teamGames.length) { log(league.toUpperCase() + ' API: no games found for team', teamId); return null; }

        // Drop stale finals so an offseason key falls through to the next scheduled
        // game (fetchHockeyTechNextGame) instead of showing last season's result.
        // The feed can hand back a game weeks outside the window in the offseason;
        // past the two-week look-ahead it counts as nothing scheduled.
        const matches = teamGames.filter(g => !isStaleHockeyTechFinal(g))
            .filter(g => !(classifyHockeyTechStatus(g).state === 'nextgame' && beyondLookahead(g.Date, league)));
        if (!matches.length) { log(league.toUpperCase() + ' API: only stale finals for team', teamId, '— falling through to next game'); return null; }

        let best = null, bestRank = -1, bestTime = null;
        for (const g of matches) {
            const rank = classifyHockeyTechStatus(g).rank;
            const time = new Date(g.GameDateISO8601 || g.Date).getTime();
            if (rank > bestRank) {
                best = g; bestRank = rank; bestTime = time;
            } else if (rank === bestRank) {
                if (rank === 2 && time < bestTime) { best = g; bestTime = time; } // soonest upcoming
                if (rank === 1 && time > bestTime) { best = g; bestTime = time; } // most recent final
            }
        }
        return parseHockeyTechGame(best, league);
    } catch (e) {
        log('parseHockeyTechScores error:', e.message);
        return null;
    }
}

// The HockeyTech scorebar feed doesn't document numeric GameStatus codes, so
// state is derived from the human-readable GameStatusString(Long) fields plus
// the scheduled start time — the same signals the AHL/ECHL sites' own scoreboard
// widgets read.
//
// The numberofdaysback/numberofdaysahead window on the scorebar request (see
// fetchHockeyTechGame) turned out not to be a hard bound — during the
// off-season the feed returns the next game on the schedule regardless of how
// far outside that window it actually is (confirmed: a ±3 day request
// returned a game 7+ weeks out). So "upcoming" alone isn't enough to call
// something a same-day preview; only treat it as 'preview' if the game's own
// Date actually matches today (with the same 2am rollover as the NHL side),
// otherwise it's 'nextgame' and needs a date shown, not just a time.
function classifyHockeyTechStatus(g) {
    const str = (g.GameStatusString || '').toLowerCase();

    if (str.includes('ppd') || str.includes('postpon') || str.includes('cancel')) {
        return { state: 'ppd', rank: 1 };
    }
    if (str.includes('final')) return { state: 'final', rank: 1 };

    const startMs = new Date(g.GameDateISO8601 || g.Date).getTime();
    if (Number.isFinite(startMs) && Date.now() < startMs) {
        const isToday = (g.Date || '').slice(0, 10) === todayDateStr();
        return isToday ? { state: 'preview', rank: 2 } : { state: 'nextgame', rank: 2 };
    }

    return { state: 'live', rank: 3 };
}

function parseHockeyTechGame(g, league) {
    const awayId   = String(g.VisitorID);
    const homeId   = String(g.HomeID);
    const awayAbbr = g.VisitorCode || teamAbbr(league, awayId);
    const homeAbbr = g.HomeCode    || teamAbbr(league, homeId);
    const matchup  = awayAbbr + ' @ ' + homeAbbr;
    const link     = hockeyTechGameUrl(league, g.ID);

    const status  = classifyHockeyTechStatus(g);
    const eventId = String(g.ID);
    const startMs = Date.parse(g.GameDateISO8601 || g.Date);

    if (status.state === 'ppd') return { state: 'ppd', matchup, awayId, homeId, awayAbbr, homeAbbr, link, eventId };

    if (status.state === 'preview' || status.state === 'nextgame') {
        const startISO = g.GameDateISO8601 || g.Date;
        const time     = fmtTime(startISO);
        return { state: status.state, pre: isHtPreseason(league, g.SeasonID), matchup, startIso: startISO, time, awayId, homeId, awayAbbr, homeAbbr, link, eventId, startMs };
    }

    const awayGoals = parseInt(g.VisitorGoals, 10) || 0;
    const homeGoals = parseInt(g.HomeGoals, 10)    || 0;

    if (status.state === 'final') {
        const long    = (g.GameStatusStringLong || '').toUpperCase();
        const endedIn = long.includes('SO') ? 'SO' : long.includes('OT') ? 'OT' : 'REG';
        return { state: 'final', matchup, awayId, homeId, awayAbbr, homeAbbr, awayGoals, homeGoals, endedIn, link, eventId };
    }

    // Live — the feed's own period naming (e.g. "3rd", "OT1") is already
    // display-ready, unlike the NHL feed which only gives a numeric period.
    const pLabel    = htPeriodLabel(g.PeriodNameShort, g.Period, isHtPlayoff(league, g.SeasonID));
    const inInt     = g.Intermission === '1' || g.Intermission === 1;
    const periodStr = livePeriodStr(pLabel, g.GameClock, inInt);

    return { state: 'live', matchup, awayId, homeId, awayAbbr, homeAbbr, awayGoals, homeGoals, period: parseInt(g.Period, 10) || 1, periodStr, link, eventId };
}

// ── College hockey — ESPN site API ────────────────────────────────────────────
// Scoreboard groups: none = every game (a full Division I Saturday is ~30), or
// one conference's id. Team keys share the no-group scoreboard.
function espnScoreboardUrl(league, ymd, group = '') {
    return ESPN_SITE + ESPN_HOCKEY[league].api + '/scoreboard?dates=' + String(ymd).replace(/-/g, '') + '&limit=200' + (group ? '&groups=' + group : '');
}

async function fetchEspnHockeyGame(league, teamId) {
    const data  = await cachedJson(espnScoreboardUrl(league, todayDateStr()));
    const event = (data?.events || []).find(e =>
        e.competitions?.[0]?.competitors?.some(c => String(c.team?.id) === String(teamId)));
    if (event) return parseEspnHockeyEvent(event, league);
    // Off day — look ahead instead of a dead-end "No Game"
    try { return await fetchEspnHockeyNextGame(league, teamId); }
    catch (e) { log('ESPN next-game lookup failed:', e.message); return null; }
}

async function fetchEspnHockeyNextGame(league, teamId) {
    const data = await cachedJson(ESPN_SITE + ESPN_HOCKEY[league].api + '/teams/' + teamId + '/schedule', NEXT_GAME_TTL_MS);
    const now  = Date.now();
    const next = (data?.events || [])
        .filter(e => (e.competitions?.[0]?.status || e.status)?.type?.state === 'pre' && Date.parse(e.date) > now)
        .sort((a, b) => Date.parse(a.date) - Date.parse(b.date))[0];
    if (!next) { log(leagueLabel(league), 'no upcoming games for', teamId); return null; }
    if (beyondLookahead(etDateOf(next.date), league)) { log(leagueLabel(league), 'next game for', teamId, 'is past the look-ahead — Offseason'); return null; }
    const game = parseEspnHockeyEvent(next, league);
    return game ? { ...game, state: 'nextgame' } : null;
}

// ISO time → YYYY-MM-DD in Eastern (an evening game isn't pushed to the next UTC day).
function etDateOf(iso) {
    const p = etParts(Date.parse(iso));
    return p.year + '-' + String(p.month).padStart(2, '0') + '-' + String(p.day).padStart(2, '0');
}

// One ESPN event → the key's game object (same shape as the NHL/HockeyTech parsers).
function parseEspnHockeyEvent(e, league) {
    try {
        const comp   = e.competitions[0];
        const status = comp.status || e.status || {};
        const type   = status.type || {};
        const name   = type.name || '';
        const away   = comp.competitors.find(c => c.homeAway === 'away');
        const home   = comp.competitors.find(c => c.homeAway === 'home');
        rememberTeam(league, away?.team); rememberTeam(league, home?.team);
        const awayId   = String(away?.team?.id || ''), homeId = String(home?.team?.id || '');
        const awayAbbr = espnAbbr(league, away?.team) || teamAbbr(league, awayId);
        const homeAbbr = espnAbbr(league, home?.team) || teamAbbr(league, homeId);
        const matchup  = awayAbbr + ' @ ' + homeAbbr;
        const gc       = (e.links || []).find(l => (l.text || '').toLowerCase() === 'gamecast');
        const link     = gc?.href || `https://www.espn.com/${ESPN_HOCKEY[league].api}/game/_/gameId/${e.id}`;
        // USCHO poll rank (ESPN sends 99 for unranked): only the Scoreboard's Top
        // and ranking options use it; keys don't show it.
        const rankOf   = c => { const r = c?.curatedRank?.current; return (r >= 1 && r <= 25) ? r : null; };
        const base = { matchup, awayId, homeId, awayAbbr, homeAbbr, link, eventId: String(e.id),
                       startIso: e.date, startMs: Date.parse(e.date), awayRank: rankOf(away), homeRank: rankOf(home) };

        if (/POSTPONED|CANCEL|SUSPENDED/.test(name)) return { ...base, state: 'ppd' };
        if (type.state === 'pre') return { ...base, state: 'preview', pre: e.season?.type === 1 || e.seasonType?.type === 1, time: fmtTime(e.date) };

        const awayGoals = parseInt(away?.score?.value ?? away?.score, 10) || 0;
        const homeGoals = parseInt(home?.score?.value ?? home?.score, 10) || 0;
        const detail    = String(type.shortDetail || type.detail || '');

        if (type.state === 'post') {
            const endedIn = /SO/i.test(detail) ? 'SO' : /OT/i.test(detail) ? 'OT' : 'REG';
            const winner  = away?.winner ? 'away' : home?.winner ? 'home' : null;
            return { ...base, state: 'final', awayGoals, homeGoals, endedIn, winner, tie: !winner && awayGoals === homeGoals };
        }

        // Live: ESPN's short detail ends in the period name ("12:34 - 2nd", "3:10 - OT",
        // "4:00 - 2OT"), which already handles the tournament's long overtimes.
        const period  = status.period || 1;
        const m       = /-\s*(\S+)\s*$/.exec(detail);
        const pLabel  = m ? m[1] : periodLabel(period);
        const inInt   = /END_PERIOD|INTERMISSION|HALFTIME/.test(name);
        const periodStr = livePeriodStr(pLabel, status.displayClock, inInt);
        return { ...base, state: 'live', awayGoals, homeGoals, period, periodStr };
    } catch (err) {
        log('parseEspnHockeyEvent error:', err.message);
        return null;
    }
}

// Team list for the settings panel: ESPN's standings list every Division I team
// under its conference (62 men's teams in 7 groups). ESPN keeps the women's 45
// teams in one group with no conferences, so they come as one A-to-Z list.
const ESPN_CONF_NAMES = {
    'East Coast Athletic Conference':        'ECAC Hockey',
    'Central Collegiate Hockey Association': 'CCHA',
    'National Collegiate Hockey Conference': 'NCHC',
    'Big Ten Conference':                    'Big Ten',
    'Independent':                           'Independents',
};
// ESPN sometimes repeats the school as both location and nickname
// ("Stonehill Stonehill", "Long Island University Long Island University").
function cleanTeamName(s) {
    const w = String(s || '').trim().split(/\s+/);
    if (w.length % 2 === 0) {
        const h = w.length / 2;
        if (w.slice(0, h).join(' ') === w.slice(h).join(' ')) return w.slice(0, h).join(' ');
    }
    return w.join(' ');
}
async function fetchEspnHockeyTeamList(league) {
    const data = await httpsGetJson('https://site.api.espn.com/apis/v2/sports/hockey/' + ESPN_HOCKEY[league].api + '/standings');
    const out = [], seen = new Set();
    const walk = node => {
        if (node?.standings?.entries) {
            for (const entry of node.standings.entries) {
                const t = entry.team || {};
                if (!t.id || seen.has(String(t.id))) continue;
                seen.add(String(t.id));
                out.push({ value: String(t.id), abbr: espnAbbr(league, t), name: cleanTeamName(t.displayName),
                           division: league === 'ncaaw' ? '' : (ESPN_CONF_NAMES[node.name] || node.name) });
            }
        }
        for (const c of node?.children || []) walk(c);
    };
    walk(data);
    return out.filter(t => t.abbr && t.name).sort((a, b) => a.name.localeCompare(b.name));
}

// ── Live team lists (for the property inspector's search/browse UI) ───────────
// The hardcoded TEAMS map above still drives colors and is the PI's offline
// fallback, but the actual id/name/division list is refreshed from each
// league's own API on request so AHL/ECHL expansion teams and realignments
// show up without a plugin update. Cached in memory per plugin process.
const TEAM_LIST_CACHE = {}; // league -> { fetchedAt, teams: [{value, abbr, name, division}] }
const TEAM_LIST_TTL   = 24 * 60 * 60 * 1000; // 24h

async function getLiveTeamList(league) {
    const cached = TEAM_LIST_CACHE[league];
    if (cached && (Date.now() - cached.fetchedAt) < TEAM_LIST_TTL) return cached.teams;

    try {
        const teams = league === 'nhl'     ? await fetchNhlTeamList()
                    : isCollege(league)    ? await fetchEspnHockeyTeamList(league)
                    : await fetchHockeyTechTeamList(league);
        if (teams && teams.length) {
            TEAM_LIST_CACHE[league] = { fetchedAt: Date.now(), teams };
            return teams;
        }
        throw new Error('empty team list');
    } catch (e) {
        log('getLiveTeamList(' + league + ') failed, ' + (cached ? 'serving stale cache' : 'no cache available') + ':', e.message);
        return cached ? cached.teams : null;
    }
}

async function fetchNhlTeamList() {
    const data = await httpsGetJson('https://api-web.nhle.com/v1/standings/now');
    return (data?.standings || [])
        .map(t => ({
            value: t.teamAbbrev?.default,
            abbr: t.teamAbbrev?.default,
            name: t.teamName?.default,
            division: t.divisionName,
        }))
        .filter(t => t.value && t.name)
        .sort((a, b) => a.name.localeCompare(b.name));
}

// HockeyTech requires a season_id per request rather than a "current" keyword —
// look it up from the league's own seasons list instead of hardcoding one, so
// this keeps working across season rollovers without a plugin update.
async function fetchHockeyTechCurrentSeasonId(league) {
    const conf = HOCKEYTECH[league];
    const url  = 'https://lscluster.hockeytech.com/feed/index.php?feed=modulekit&view=seasons' +
        '&key=' + conf.key + '&client_code=' + conf.client_code + '&site_id=' + conf.site_id + '&lang=en&fmt=json';
    const data    = await httpsGetJson(url);
    const seasons = data?.SiteKit?.Seasons || [];
    const regular = seasons
        .filter(s => s.career === '1' && s.playoff === '0')
        .sort((a, b) => new Date(b.start_date) - new Date(a.start_date));
    if (!regular.length) throw new Error('no regular season found in seasons list');
    return regular[0].season_id;
}

async function fetchHockeyTechTeamList(league) {
    const conf     = HOCKEYTECH[league];
    const seasonId = await fetchHockeyTechCurrentSeasonId(league);
    const url = 'https://lscluster.hockeytech.com/feed/index.php?feed=modulekit&view=teamsbyseason' +
        '&season_id=' + seasonId + '&key=' + conf.key + '&client_code=' + conf.client_code +
        '&site_id=' + conf.site_id + '&lang=en&fmt=json';
    const data = await httpsGetJson(url);
    return (data?.SiteKit?.Teamsbyseason || [])
        .map(t => ({ value: String(t.id), abbr: t.code, name: t.name, division: TEAMS[league]?.[String(t.id)]?.conf || t.division_short_name }))
        .filter(t => t.value && t.abbr && t.name)
        .sort((a, b) => a.name.localeCompare(b.name));
}

// Fetches all six leagues' live team lists (each independently — one league
// failing doesn't block the others) and relays them to the property inspector
// that asked for them.
async function sendLiveTeams(context) {
    const leagues = ['nhl', 'ahl', 'echl', 'pwhl', 'ncaam', 'ncaaw'];
    const lists   = await Promise.all(leagues.map(l =>
        getLiveTeamList(l).catch(e => { log(l + ' team list error:', e.message); return null; })));

    const teams = {};
    leagues.forEach((l, i) => { if (lists[i]) teams[l] = lists[i]; });

    if (!Object.keys(teams).length) { log('sendLiveTeams: every league failed, PI keeps its static fallback'); return; }

    log('Sending live team data to PI:', Object.keys(teams).map(l => l + '=' + teams[l].length).join(', '));
    ws.send(JSON.stringify({ event: 'sendToPropertyInspector', context, payload: { event: 'teamsData', teams } }));
}

function fmtTime(iso) {
    try { return new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); }
    catch (e) { return '?:??'; }
}

// ── SVG key renderer ──────────────────────────────────────────────────────────
function escXml(s) {
    return String(s).replace(/[&<>"']/g, c =>
        ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
}

// Turns a user-chosen hex color + opacity (0-100) from the property inspector
// into a fill/opacity pair the SVG <rect> can use directly. Falls back to
// plain black for anyone who hasn't set a custom background — same look as
// before this feature existed. This is deliberately only applied to the
// steady-state key (pre-game/live/final/err) — the score-flash and
// end-of-game fireworks effects keep using their own dynamic colors on top
// of it.
function resolveBgColor(cfg) {
    if (!cfg || !cfg.bgColor) return { fill: 'black', opacity: 1 };
    const hex = String(cfg.bgColor).replace('#', '');
    if (!/^[0-9a-fA-F]{6}$/.test(hex)) return { fill: 'black', opacity: 1 };
    const opacityPct = cfg.bgOpacity != null ? Number(cfg.bgOpacity) : 100;
    const opacity     = Math.max(0, Math.min(100, isNaN(opacityPct) ? 100 : opacityPct)) / 100;
    return { fill: '#' + hex, opacity };
}

// ── Stacked pregame layout ────────────────────────────────────────────────────
// Every pregame / upcoming-game key, on team keys and Scoreboard keys alike:
//   AWAY            (16)
//   @ HOME          (16, with a small "@" — or "vs" at neutral sites — raised
//                    to the middle of the capitals; the whole line centered)
//   Wednesday       (11.5, gray) — the weekday; "Sat 10/24" when 7+ days out
//   12:00 PM        (11.5) — or TBD when the start time isn't set
// On game day the day line goes away and the time is shown larger (14).
// One size for every matchup in every league; settled on real hardware
// (Windows + XL, Mac + Mini) with a separate font-test plugin, 2026-10-17.
const PRE_TEAM_FS = 16, PRE_AT_FS = 10, PRE_DAY_FS = 11.5, PRE_TIME_FS = 11.5, PRE_GAMEDAY_TIME_FS = 14;
const PRE_SPACING = 1.12, PRE_DAY_COLOR = '#BBBBBB', PRE_MAX_W = 66;
const PRESEASON_COLOR = '#2ECC71';   // preseason day line (same green as Live MLB Scores' spring training line)

// Offseason: nothing scheduled within the league's look-ahead (lookaheadDays). The team (or
// league) over a gray "Offseason", in place of the old "No Game".
function offseasonLines(name) {
    let fs = 18;
    while (fs > 9 && preWidth(name, fs) > PRE_MAX_W) fs -= 0.5;
    return [{ text: name, fs }, { text: 'Offseason', fs: PRE_DAY_FS, color: PRE_DAY_COLOR }];
}

// Preseason day line, in green: "PRE Today" on game day, "PRE Sun" within the week,
// "PRE 11/22" further out (T.J., 2026-11-21: "PRE Sun 11/22" is too wide).
function preseasonDayLines(game, when) {
    let label = 'PRE Today';
    if (when.day) {
        try {
            const d = new Date(game.startIso);
            label = 'PRE ' + (when.day.includes(' ')
                ? d.toLocaleDateString([], { month: 'numeric', day: 'numeric' })
                : d.toLocaleDateString([], { weekday: 'short' }));
        } catch (e) { label = 'PRE'; }
    }
    return [{ text: label, fs: PRE_DAY_FS, color: PRESEASON_COLOR }, { text: when.time, fs: PRE_TIME_FS }];
}
// Helvetica-Bold advance widths (per 1000 em) — only used to shrink a team line
// that can't fit at 16 (e.g. G League's RCITY / VALLEY); unknown glyphs count wide.
const PRE_GLYPHS = {
    A: 722, B: 722, C: 722, D: 722, E: 667, F: 611, G: 778, H: 722, I: 278,
    J: 556, K: 722, L: 611, M: 889, N: 722, O: 778, P: 667, Q: 778, R: 722,
    S: 667, T: 611, U: 722, V: 667, W: 944, X: 667, Y: 667, Z: 611,
    0: 556, 1: 556, 2: 556, 3: 556, 4: 556, 5: 556, 6: 556, 7: 556, 8: 556, 9: 556,
    '&': 778, '-': 333, '.': 278, '@': 975, ' ': 278,
    // lowercase + slash (Helvetica Bold) for "Offseason", league names and the PRE day line
    '/': 278, a: 556, b: 611, c: 556, d: 611, e: 556, f: 333, g: 611, h: 611, i: 278, j: 278, k: 556, l: 278, m: 889,
    n: 611, o: 611, p: 611, q: 611, r: 389, s: 556, t: 333, u: 611, v: 556, w: 778, x: 556, y: 556, z: 500,
};
function preWidth(str, fs) {
    let u = 0;
    for (const ch of String(str)) u += PRE_GLYPHS[ch] !== undefined ? PRE_GLYPHS[ch] : 800;
    return u * fs / 1000;
}
function preFitFs(extraPx, text) {
    let fs = PRE_TEAM_FS;
    while (fs > 9 && extraPx + preWidth(text, fs) > PRE_MAX_W) fs -= 0.5;
    return fs;
}

// Day/time text for an upcoming game, by calendar days in the viewer's local time:
// game day → { day: null, time }, 1–6 days → { day: 'Thursday', time },
// 7+ days → { day: 'Sat 10/24', time }. tbd → time 'TBD'.
// A TBD game's placeholder time is often midnight Eastern, so its date is read
// in Eastern time (otherwise it would land on the day before out West).
function pregameWhen(iso, now, tbd) {
    try {
        const d = new Date(iso), n = now || new Date();
        const tz = tbd ? { timeZone: 'America/New_York' } : {};
        const ymd = x => Date.parse(x.toLocaleDateString('en-CA', tz) + 'T00:00:00Z'); // YYYY-MM-DD
        const days = Math.round((ymd(d) - ymd(n)) / 86400000);
        const time = tbd ? 'TBD' : d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
        if (days <= 0) return { day: null, time };
        if (days < 7)  return { day: d.toLocaleDateString([], { weekday: 'long', ...tz }), time };
        return { day: d.toLocaleDateString([], { weekday: 'short', ...tz }) + ' ' + d.toLocaleDateString([], { month: 'numeric', day: 'numeric', ...tz }), time };
    } catch (e) { return { day: null, time: tbd ? 'TBD' : '' }; }
}

// Lines for a stacked pregame key. `last` replaces the day/time lines (PPD / DELAY).
function pregameLines(awayAbbr, homeAbbr, neutral, day, time, last) {
    const pre = neutral ? 'vs' : '@';
    const lines = [
        { text: awayAbbr, fs: preFitFs(0, awayAbbr) },
        { home: homeAbbr, pre, afs: PRE_AT_FS, fs: preFitFs(preWidth(pre + ' ', PRE_AT_FS), homeAbbr) },
    ];
    if (Array.isArray(last)) lines.push(...last);
    else if (last) lines.push(last);
    else if (day)  lines.push({ text: day, fs: PRE_DAY_FS, color: PRE_DAY_COLOR }, { text: time, fs: PRE_TIME_FS });
    else          lines.push({ text: time, fs: PRE_GAMEDAY_TIME_FS });
    lines.spacing = PRE_SPACING;
    return lines;
}

// SVG for the "@ HOME" line. Stream Deck's renderer ignores dy / baseline
// shifts, so the line is drawn twice in the same centered layout: first with
// the "@" invisible, then with only the "@" visible, lifted so its middle sits
// at the middle of the capitals. Both copies lay out identically on any font.
function preHomeLineSvg(y, fs, item, color) {
    const lift  = 0.344 * fs - 0.276 * item.afs - 0.4;
    const attrs = `x="36" text-anchor="middle" xml:space="preserve" font-family="Helvetica Neue,Arial,sans-serif" font-size="${fs}" font-weight="600" fill="${color || 'white'}"`;
    const pre   = escXml(item.pre + ' '), home = escXml(item.home);
    return `<text y="${y.toFixed(2)}" ${attrs}><tspan font-size="${item.afs}" fill="none">${pre}</tspan><tspan>${home}</tspan></text>` +
           `<text y="${(y - lift).toFixed(2)}" ${attrs}><tspan font-size="${item.afs}">${pre}</tspan><tspan fill="none">${home}</tspan></text>`;
}

function makeImage(lines, lineSpacing = 1.4, bgColor = 'black', bgOpacity = 1, stale = false) {
    const W = 72, H = 72, PAD = 4, MAX_W = W - PAD * 2;

    const items = lines.map(l => {
        if (typeof l === 'string') {
            let fs = 16;
            while (fs > 8 && l.length * fs * 0.60 > MAX_W) fs--;
            return { text: l, fs };
        }
        return l;
    });

    const lineHeights = items.map(({ fs }) => fs * lineSpacing);
    const totalH      = lineHeights.reduce((a, b) => a + b, 0);
    let   y           = (H - totalH) / 2 + items[0].fs * 0.80;

    const rows = items.map(({ text, fs, color, home }, i) => {
        if (i > 0) y += lineHeights[i - 1] - items[i - 1].fs * 0.80 + fs * 0.80;
        if (home !== undefined) return preHomeLineSvg(y, fs, items[i], color);
        return `<text x="36" y="${y.toFixed(1)}" text-anchor="middle" fill="${color || 'white'}" ` +
               `font-family="Helvetica Neue,Arial,sans-serif" font-size="${fs}" font-weight="600">${escXml(text)}</text>`;
    }).join('');

    const svg =
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="144" height="144" overflow="hidden">` +
        `<rect width="${W}" height="${H}" fill="${bgColor}" fill-opacity="${bgOpacity}"/>` +
        rows + (stale ? `<circle cx="65" cy="7" r="3.2" fill="#FFB020"/>` : '') + `</svg>`;

    return 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64');
}

function makeFireworks(frame, winnerColor, winnerName) {
    const W = 72, H = 72;
    const cx = 36, cy = 36;
    const COLORS = [winnerColor, '#FFD700', '#FFFFFF'];

    let circles = '';
    [0, 4, 8, 12, 16, 20, 24, 28, 32, 36].forEach((startFrame, burstIdx) => {
        const f = frame - startFrame;
        if (f < 0 || f >= 6) return;
        const progress = f / 5;
        const r        = 5 + progress * 28;
        const pSize    = Math.max(0.5, 3.5 - progress * 2.5);
        const opacity  = (1 - progress * 0.65).toFixed(2);
        for (let i = 0; i < 8; i++) {
            const angle = (i * 45 + burstIdx * 22.5) * Math.PI / 180;
            const px    = (cx + r * Math.cos(angle)).toFixed(1);
            const py    = (cy + r * Math.sin(angle)).toFixed(1);
            const color = COLORS[(i + burstIdx) % COLORS.length];
            circles += `<circle cx="${px}" cy="${py}" r="${pSize.toFixed(1)}" fill="${color}" opacity="${opacity}"/>`;
        }
    });

    const throb   = Math.floor(frame / 2) % 2 === 0;
    const winSize = throb ? 20 : 16;
    let nameSize  = 13;
    while (nameSize > 7 && winnerName.length * nameSize * 0.62 > 62) nameSize--;
    const nameY = throb ? 25 : 27;

    const svg =
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="144" height="144" overflow="hidden">` +
        `<rect width="${W}" height="${H}" fill="black"/>` +
        circles +
        `<text x="36" y="${nameY}" text-anchor="middle" fill="white" ` +
        `font-family="Helvetica Neue,Arial,sans-serif" font-size="${nameSize}" font-weight="700">${escXml(winnerName)}</text>` +
        `<text x="36" y="50" text-anchor="middle" fill="#FFD700" ` +
        `font-family="Helvetica Neue,Arial,sans-serif" font-size="${winSize}" font-weight="800">WIN!</text>` +
        `</svg>`;

    return 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64');
}

async function playFireworks(context, winnerName, winnerColor) {
    if (flashing.has(context)) return;
    flashing.add(context);
    log('→ fireworks for', winnerName, winnerColor);
    try {
        for (let i = 0; i < 42; i++) {
            const img = makeFireworks(i, winnerColor, winnerName);
            ws.send(JSON.stringify({ event: 'setImage', context, payload: { image: img, target: 0 } }));
            await sleep(120);
        }
    } finally {
        flashing.delete(context);
        lastRender.delete(context);
        if (!keyAlive(context)) return; // key left the screen mid-animation — nothing to redraw
        // A Scoreboard key redraws its slot; a team key refetches its game.
        if (boardKeys.has(context)) renderBoardKey(context, boardSlotGame.get(context) || null);
        else refreshKey(context);
    }
}

// ── Goal lamp ─────────────────────────────────────────────────────────────────
// A red rotating goal light (fluted dome, chrome band, spinning reflector),
// centered on the scoring team's color (black if both teams scored). Drawn as plain SVG on the same 72x72 canvas as every other
// key image, so it stays sharp on the Mini, standard and XL.
const GOAL_LAMP_FRAMES = 48;
const GOAL_LAMP_MS     = 100;

function goalLampIntensity(frame) {
    if (frame < 2)  return 0;                                    // dark lamp
    if (frame < 8)  return [1, 0.15, 1, 0.25, 1, 0.5][frame - 2]; // flicker on
    if (frame < 41) return 0.9 + 0.1 * Math.cos(frame * 0.9);     // spinning
    return Math.max(0, 0.9 * (1 - (frame - 41) / 7));             // fade out
}

function mixRgb(a, b, t) { return a.map((v, i) => Math.round(v + (b[i] - v) * t)); }
function rgbStr(c) { return `rgb(${c[0]},${c[1]},${c[2]})`; }

function makeGoalLamp(frame, bg = 'black') {
    const W = 72, H = 72;
    const inten = goalLampIntensity(frame);
    const theta = frame * 0.55;
    const lens  = rgbStr(mixRgb([105, 14, 20], [232, 30, 28], inten));
    const ember = (0.10 + 0.90 * inten).toFixed(2);

    // reflector beams sweeping across the dome (one front, one behind)
    let beams = '';
    for (let k = 0; k < 2; k++) {
        const th  = theta + k * Math.PI;
        const bx  = 36 + Math.sin(th) * 15;
        const op  = (Math.max(0, Math.cos(th)) * 0.85 + 0.12) * inten * 0.9;
        if (op < 0.02) continue;
        beams += `<rect x="${(bx - 4.5).toFixed(1)}" y="4" width="9" height="34" fill="url(#gb)" opacity="${op.toFixed(2)}"/>`;
    }

    // dome flutes — fewer, bolder lines than the full-size art so they survive 72px
    let flutes = '';
    [-60, -30, 0, 30, 60].forEach(a => {
        const x = (36 + 17 * Math.sin(a * Math.PI / 180)).toFixed(1);
        flutes += `<line x1="${x}" y1="3" x2="${x}" y2="38" stroke="#3A0508" stroke-width="1.3" opacity="0.55"/>`;
    });

    const defs =
        `<defs>` +
        `<clipPath id="gd"><path d="M19 38V18Q19 4 36 4Q53 4 53 18V38Z"/></clipPath>` +
        `<radialGradient id="gh"><stop offset="0" stop-color="#E81E1C" stop-opacity="0.55"/><stop offset="1" stop-color="#E81E1C" stop-opacity="0"/></radialGradient>` +
        `<radialGradient id="gl"><stop offset="0" stop-color="#FFEBAF"/><stop offset="0.35" stop-color="#FF8A50" stop-opacity="0.6"/><stop offset="1" stop-color="#E81E1C" stop-opacity="0"/></radialGradient>` +
        `<linearGradient id="ge" x1="0" x2="1" y1="0" y2="0"><stop offset="0" stop-color="#000" stop-opacity="0.5"/><stop offset="0.3" stop-color="#000" stop-opacity="0"/><stop offset="0.7" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity="0.55"/></linearGradient>` +
        `<linearGradient id="gb" x1="0" x2="1" y1="0" y2="0"><stop offset="0" stop-color="#FF8C6E" stop-opacity="0"/><stop offset="0.5" stop-color="#FFB496"/><stop offset="1" stop-color="#FF8C6E" stop-opacity="0"/></linearGradient>` +
        `<linearGradient id="gc" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="#F2F2F2"/><stop offset="0.45" stop-color="#8C8C8C"/><stop offset="0.55" stop-color="#3C3C3C"/><stop offset="1" stop-color="#C4C4C4"/></linearGradient>` +
        `</defs>`;

    const svg =
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="144" height="144" overflow="hidden">` +
        defs +
        `<rect width="${W}" height="${H}" fill="${bg}"/>` +
        // lamp art spans y 3–53; scale it up and center it on the key
        `<g transform="translate(36 36) scale(1.22) translate(-36 -28.5)">` +
        `<circle cx="36" cy="22" r="32" fill="url(#gh)" opacity="${inten.toFixed(2)}"/>` +
        `<rect x="20" y="50" width="32" height="3" rx="1.2" fill="#1A1A20"/>` +
        `<rect x="16" y="43.5" width="40" height="7" rx="1.5" fill="url(#gc)"/>` +
        `<rect x="16" y="43.5" width="40" height="7" rx="1.5" fill="#E81E1C" opacity="${(0.12 * inten).toFixed(2)}"/>` +
        `<g clip-path="url(#gd)">` +
            `<rect x="19" y="3" width="34" height="36" fill="${lens}"/>` +
            flutes +
            `<circle cx="36" cy="22" r="14" fill="url(#gl)" opacity="${ember}"/>` +
            beams +
            `<rect x="19" y="3" width="34" height="36" fill="url(#ge)"/>` +
            `<rect x="24" y="8" width="2.4" height="28" rx="1" fill="white" opacity="${(0.22 + 0.18 * inten).toFixed(2)}"/>` +
        `</g>` +
        `<circle cx="36" cy="22" r="2.4" fill="#FFEBAF" opacity="${ember}"/>` +
        `<rect x="15" y="36" width="42" height="8" rx="4" fill="#5F0C10"/>` +
        `<rect x="15" y="36" width="42" height="8" rx="4" fill="#E81E1C" opacity="${(0.30 * inten).toFixed(2)}"/>` +
        `<rect x="19" y="37.2" width="34" height="1.2" rx="0.6" fill="#FF9696" opacity="0.35"/>` +
        `</g>` +
        `</svg>`;

    return 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64');
}

// On by default; only an explicit false (the settings checkbox) turns it off.
function goalLampEnabled(cfg) { return !cfg || cfg.goalLamp !== false; }

// Label card shown after the lamp: team (white) / goal type + count (yellow),
// matching the baseball and football cards. NHL types come from the latest
// entry in goals[]: PS / AWD / EN take priority, then PPG / SHG / EV from the
// strength (own goals just show their strength — "OWN" would read as the
// credited team scoring on itself). AHL/ECHL/PWHL (no strength in that feed), two
// goals by one team in one poll, or an NHL goals[] list that hasn't caught up
// to the score all fall back to "GOAL +n".
const GOAL_LABEL_MS = 3000;

function goalType(game, scorerId) {
    const g = game && game.lastGoal;
    if (!g || g.team !== scorerId) return null;
    if (g.count !== (game.awayGoals || 0) + (game.homeGoals || 0)) return null;
    const m = g.modifier || '';
    if (m.includes('penalty')) return 'PS';
    if (m.includes('award'))   return 'AWD';
    if (m === 'empty-net')     return 'EN';
    if (g.strength === 'pp')   return 'PPG';
    if (g.strength === 'sh')   return 'SHG';
    if (g.strength === 'ev')   return 'EV';
    return null;
}

function goalLabelLines(league, game, scorerId, abbr, scored = 1) {
    if (!game || !abbr || !(scored > 0)) return null;
    const type = (league === 'nhl' && scored === 1) ? goalType(game, scorerId) : null;
    const text = (type || 'GOAL') + ' +' + scored;
    const tfs  = Math.min(24, Math.floor(64 / (abbr.length * 0.62)));
    return [{ text: abbr, fs: tfs }, { text, fs: 16, color: '#FFD700' }];
}

async function playGoalLamp(context, lines, spacing, restColor = 'black', lampBg = 'black', card = null) {
    if (flashing.has(context)) return;
    flashing.add(context);
    log('→ goal lamp');
    try {
        for (let i = 0; i < GOAL_LAMP_FRAMES; i++) {
            if (!keyAlive(context)) return; // key was removed mid-animation
            ws.send(JSON.stringify({ event: 'setImage', context, payload: { image: makeGoalLamp(i, lampBg), target: 0 } }));
            await sleep(GOAL_LAMP_MS);
        }
        if (card && keyAlive(context)) {
            // always black, even with a custom key background
            setKey(context, card, 1.3, 'black', true);
            await sleep(GOAL_LABEL_MS);
        }
    } finally {
        flashing.delete(context);
        if (keyAlive(context)) setKey(context, lines, spacing, restColor, true);
    }
}

// bgColor may be a plain CSS color string (flash colors, 'black') or a
// { fill, opacity } object (resolveBgColor's output) — normalized to the
// latter here so makeImage always gets a fill string + numeric opacity.
function setKey(context, lines, lineSpacing, bgColor, force) {
    const bg = (bgColor && typeof bgColor === 'object') ? bgColor : { fill: bgColor || 'black', opacity: 1 };
    const stale = isStale();
    const key = JSON.stringify({ lines, bg, stale });
    if (!force) {
        if (lastRender.get(context) === key) return; // skip if unchanged
        lastRender.set(context, key);
    }
    ws.send(JSON.stringify({ event: 'setImage', context, payload: { image: makeImage(lines, lineSpacing, bg.fill, bg.opacity, stale), target: 0 } }));
}

// A key still on screen — team key or Scoreboard key.
function keyAlive(context) { return instances.has(context) || boardKeys.has(context); }

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

async function flashKey(context, color, lines, spacing, restColor = 'black') {
    if (flashing.has(context)) return;
    flashing.add(context);
    log('→ flash', color);
    try {
        // solid color, no text, 5 blinks (2.0 s)
        for (let i = 0; i < 5; i++) {
            if (!keyAlive(context)) return;
            setKey(context, [''], spacing, color, true);
            await sleep(200);
            setKey(context, [''], spacing, restColor, true);
            await sleep(200);
        }
    } finally {
        flashing.delete(context);
        if (keyAlive(context)) setKey(context, lines, spacing, restColor, true);
    }
}


// ══ Scoreboard action ═════════════════════════════════════════════════════════
// A second action in this plugin: every key you drag on becomes one slot of a
// board showing today's games for one league — NHL, AHL, ECHL, PWHL or college — in start
// time order. Same keys as the team action: goal lamp (or flash) + goal card,
// fireworks at the final.
//  • Each key stores its own settings, so different pages (or different
//    blocks of keys on one page) can show different leagues. Keys on the same
//    Stream Deck with the same settings form one board, filled in key order.
//  • A settings change applies to the whole board the key belongs to: every
//    Scoreboard key with the same settings that touches it (side or corner),
//    and the keys touching those. Boards with different settings can sit
//    side by side; two blocks with identical settings that touch are one board.
//  • Each board can have its own custom key background color.
//  • New keys start on the NHL.
//  • "Today" rolls over at 2am, same as the team keys. On a day with no games
//    the board shows the next game day's schedule (within the look-ahead), with the
//    day on each key. Nothing in the look-ahead = offseason: the first key shows the
//    league over "Offseason", the rest go blank.
//  • More games than keys → the last key shows "+N more" (opens the league's
//    scores page). Extra keys show "No Game".
//  • One request per league per refresh (cached 20s), shared by every board.
const BOARD_ACTION = 'com.tj.livenhlscores.scoreboard';
const BOARD_LEAGUES = {
    nhl:  { label: 'NHL',  more: 'https://www.nhl.com/scores' },
    ahl:  { label: 'AHL',  more: 'https://theahl.com/stats/daily-schedule' },
    echl: { label: 'ECHL', more: 'https://echl.com/schedule' },
    pwhl: { label: 'PWHL', more: 'https://www.thepwhl.com/en/schedule' },
    ncaam: { label: 'NCAA M', more: 'https://www.espn.com/mens-college-hockey/scoreboard' },
    ncaaw: { label: 'NCAA W', more: 'https://www.espn.com/womens-college-hockey/scoreboard' },
};
// College boards: `show` = 'all' (Division I), 'top' (USCHO poll: Top 20 men,
// Top 15 women; a game shows if either team is ranked) or a conference id;
// `sortBy` = 'time' or 'rank'. Other leagues ignore both.
const BOARD_DEFAULTS = { league: 'nhl', show: 'all', sortBy: 'time', sortOrder: 'column', finalsLast: false, goalLamp: true, bgColor: null, bgOpacity: 100 };

const boardKeys       = new Map(); // context -> { device, coords, settings }
const boardSlotGame   = new Map(); // context -> game currently in that slot
let   boardOverflow   = new Set(); // contexts acting as "+N more"
let   boardTimer      = null;
let   boardRefreshing = false;
let   boardDebounce   = null;

function boardCfg(settings) {
    const s = Object.assign({}, BOARD_DEFAULTS, settings || {});
    // A brand-new key has no league yet: leave it unset (no default is saved) so it
    // never joins, or moves, a neighbouring board until the user picks one.
    s.unset = !(settings && settings.league && BOARD_LEAGUES[settings.league]);
    s.league = s.unset ? '' : settings.league;
    const college = !s.unset && isCollege(s.league);
    s.show   = college ? (/^(all|top|\d+)$/.test(String(s.show || '')) ? String(s.show) : 'all') : '';
    s.sortBy = college && s.sortBy === 'rank' ? 'rank' : 'time';
    s.sortOrder  = s.sortOrder === 'row' ? 'row' : 'column';
    s.finalsLast = !!s.finalsLast;
    s.goalLamp   = s.goalLamp !== false;
    s.bgColor    = /^#[0-9a-fA-F]{6}$/.test(String(s.bgColor || '')) ? s.bgColor : null;
    s.bgOpacity  = s.bgOpacity != null && !isNaN(Number(s.bgOpacity)) ? Number(s.bgOpacity) : 100;
    return s;
}
const boardSig    = st => [st.league, st.show, st.sortBy, st.sortOrder, st.finalsLast, st.goalLamp, st.bgColor || '', st.bgColor ? st.bgOpacity : ''].join('|');
// The ESPN scoreboard group a college board reads: a conference id, else '' (every game).
const boardGroup  = st => isCollege(st.league) && /^\d+$/.test(st.show) ? st.show : '';
const boardMore   = st => BOARD_LEAGUES[st.league].more + (boardGroup(st) ? '/_/group/' + boardGroup(st) : '');
const boardKeyCfg = st => ({ teamAbbr: '', league: st.league, goalLamp: st.goalLamp, bgColor: st.bgColor, bgOpacity: st.bgOpacity });

function clearKeyMemory(context) {
    prevScores.delete(context); prevState.delete(context); goalHigh.delete(context);
    lastRender.delete(context); currentGame.delete(context); flashing.delete(context);
    gameFinalAt.delete(context); boardSlotGame.delete(context);
}

// The board a key belongs to: same device, same settings, connected through
// touching keys (8 directions).
function boardBlock(context) {
    const start = boardKeys.get(context);
    if (!start || start.settings.unset) return [context];   // an unset key is never part of a board
    const sig = boardSig(start.settings), out = new Set([context]), queue = [context];
    while (queue.length) {
        const k = boardKeys.get(queue.shift());
        for (const [ctx, o] of boardKeys) {
            if (out.has(ctx) || o.device !== start.device || boardSig(o.settings) !== sig) continue;
            if (Math.abs(o.coords.row - k.coords.row) <= 1 && Math.abs(o.coords.column - k.coords.column) <= 1) {
                out.add(ctx); queue.push(ctx);
            }
        }
    }
    return [...out];
}

// Tell the settings panel how many keys make up this key's board, so it can
// warn that a change applies to all of them.
function sendBoardInfo(context) {
    const k = boardKeys.get(context);
    if (!k) return;
    const n = k.settings.unset ? 0 : boardBlock(context).length;
    ws.send(JSON.stringify({ event: 'sendToPropertyInspector', context, payload: { boardKeys: n } }));
}

function handleBoardEvent({ event, context, payload, device }) {
    switch (event) {
        case 'propertyInspectorDidAppear':
            sendBoardInfo(context);
            break;
        case 'willAppear': {
            const raw      = (payload && payload.settings) || {};
            const settings = boardCfg(raw);
            const coords   = (payload && payload.coordinates) || { row: 0, column: 0 };
            boardKeys.set(context, { device: device || '__unknown__', coords, settings });
            log('Scoreboard willAppear row=' + coords.row + ' col=' + coords.column + ' league=' + (settings.unset ? '(unset)' : settings.league) + ' keys=' + boardKeys.size);
            if (boardDebounce) clearTimeout(boardDebounce);
            boardDebounce = setTimeout(() => { boardDebounce = null; refreshBoard(); }, 300);
            break;
        }
        case 'willDisappear':
            boardKeys.delete(context);
            boardOverflow.delete(context);
            clearKeyMemory(context);
            if (boardKeys.size === 0 && boardTimer) { clearTimeout(boardTimer); boardTimer = null; log('Scoreboard: no keys — timer stopped'); }
            // Remaining keys re-flow right away (e.g. the last one becomes "+N more") instead of at the next poll.
            // Debounced like willAppear, so a page or profile switch that removes every key does one no-op refresh.
            else {
                if (boardDebounce) clearTimeout(boardDebounce);
                boardDebounce = setTimeout(() => { boardDebounce = null; refreshBoard(); }, 300);
            }
            break;
        case 'didReceiveSettings':
        case 'sendToPlugin': {
            const k = boardKeys.get(context);
            const incoming = payload && payload.settings;
            if (!k || !incoming) break;
            const next = boardCfg(incoming);
            if (boardSig(next) === boardSig(k.settings)) break; // our own setSettings echoing back
            // Find this key's board using its OLD settings, then move the whole board.
            const block = boardBlock(context);
            log('Scoreboard settings → ' + boardSig(next) + ' for ' + block.length + ' key(s)');
            for (const ctx of block) {
                const o = boardKeys.get(ctx);
                o.settings = next;
                clearKeyMemory(ctx);
                if (ctx !== context) ws.send(JSON.stringify({ event: 'setSettings', context: ctx, payload: next }));
            }
            refreshBoard();
            sendBoardInfo(context);
            break;
        }
        case 'keyUp': {
            const k      = boardKeys.get(context);
            if (!k || k.settings.unset) break;   // nothing chosen yet — nothing to open
            if (boardOverflow.has(context)) {
                ws.send(JSON.stringify({ event: 'openUrl', payload: { url: boardMore(k.settings) } }));
                break;
            }
            const game = boardSlotGame.get(context);
            if (game && game.link) { ws.send(JSON.stringify({ event: 'openUrl', payload: { url: game.link } })); break; }
            // "No Game" key: refresh the board and open the league's scores page
            refreshBoard();
            ws.send(JSON.stringify({ event: 'openUrl', payload: { url: boardMore(k.settings) } }));
            break;
        }
    }
}

function sortBoardKeys(contexts, order) {
    return contexts.sort((a, b) => {
        const ca = boardKeys.get(a).coords, cb = boardKeys.get(b).coords;
        if (order === 'row') return (ca.row - cb.row) || (ca.column - cb.column);
        return (ca.column - cb.column) || (ca.row - cb.row);
    });
}


// ── Today's games for one league (or the next game day's, if none today) ──────
const boardDayCache = new Map(); // league|group -> { at, games }
const BOARD_DAY_TTL_MS = 20_000;

async function fetchBoardDay(league, group = '') {
    const key = league + '|' + group;
    const hit = boardDayCache.get(key);
    if (hit && Date.now() - hit.at < BOARD_DAY_TTL_MS) return hit.games;
    const games = league === 'nhl'   ? await fetchNhlBoardDay()
                : isCollege(league)  ? await fetchEspnHockeyBoardDay(league, group)
                : await fetchHockeyTechBoardDay(league);
    games.sort((a, b) => (a.startMs || 0) - (b.startMs || 0));
    boardDayCache.set(key, { at: Date.now(), games });
    return games;
}

// College: today's games, or (none today) the next game day's within the look-ahead.
// ESPN's scoreboard carries a season calendar of game days; future days are
// cached like the other off-day lookups.
async function fetchEspnHockeyBoardDay(league, group) {
    const today = todayDateStr();
    const data  = await cachedJson(espnScoreboardUrl(league, today, group));
    let events  = data?.events || [];
    if (!events.length) {
        const cal  = (data?.leagues?.[0]?.calendar || []).map(c => etDateOf(typeof c === 'string' ? c : (c && (c.startDate || c.value)) || ''));
        const next = cal.filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d) && d > today && !beyondLookahead(d, league)).sort()[0];
        if (next) events = (await cachedJson(espnScoreboardUrl(league, next, group), NEXT_GAME_TTL_MS))?.events || [];
    }
    return events.map(e => parseEspnHockeyEvent(e, league)).filter(Boolean);   // a future day's keys show the day (pregameLines)
}

async function fetchNhlBoardDay() {
    const parseAll = (data, futureDay) => (data?.games || []).map(g => {
        const game = parseNhlGame(g);
        if (!game) return null;
        game.startMs = Date.parse(g.startTimeUTC);
        return game;
    }).filter(Boolean);
    let data = await cachedJson('https://api-web.nhle.com/v1/score/' + todayDateStr());
    let games = parseAll(data, false);
    // No games today: walk forward to the next game day (All-Star break,
    // holidays, the gap before the playoffs) — a week's worth of hops at most.
    for (let hops = 0; !games.length && data?.nextDate && !beyondLookahead(data.nextDate, 'nhl') && hops < 7; hops++) {
        data  = await cachedJson('https://api-web.nhle.com/v1/score/' + data.nextDate);
        games = parseAll(data, true);
    }
    return games;
}

async function fetchHockeyTechBoardDay(league) {
    const today = todayDateStr();
    await loadHtPreseasons(league);
    // same ±3 day window the team keys ask for (rows are filtered to today
    // below), so a board and team keys on the same league share one request
    const data  = await cachedJson(hockeyTechUrl(league, 3, 3));
    let rows = (data?.SiteKit?.Scorebar || []).filter(g => (g.Date || '').slice(0, 10) === today);
    let futureDay = false;
    if (!rows.length) {
        // No games today: the next date on the schedule within the look-ahead (offseason past that).
        const ahead = await cachedJson(hockeyTechUrl(league, 0, 21), NEXT_GAME_TTL_MS);
        const future = (ahead?.SiteKit?.Scorebar || []).filter(g => (g.Date || '').slice(0, 10) > today && !beyondLookahead(g.Date, league));
        const next = future.map(g => g.Date.slice(0, 10)).sort()[0];
        rows = next ? future.filter(g => g.Date.slice(0, 10) === next) : [];
        futureDay = true;
    }
    return rows.map(g => {
        const game = parseHockeyTechGame(g, league);
        if (game.state === 'nextgame' || (futureDay && game.state === 'preview')) {
            game.state = 'preview';   // the key shows the day itself (pregameLines)
        }
        return game;
    });
}

function boardGameList(games, st) {
    let list = games.slice();
    if (isCollege(st.league)) {
        if (st.show === 'top') list = list.filter(g => g.awayRank || g.homeRank);
        if (st.sortBy === 'rank') {
            const best = g => Math.min(g.awayRank || 99, g.homeRank || 99);
            list.sort((a, b) => (best(a) - best(b)) || ((a.startMs || 0) - (b.startMs || 0)));
        }
    }
    if (st.finalsLast) list = [...list.filter(g => g.state !== 'final'), ...list.filter(g => g.state === 'final')];
    return list;
}

function scheduleBoard() {
    if (boardTimer) clearTimeout(boardTimer);
    if (boardKeys.size === 0) { boardTimer = null; return; }
    boardTimer = setTimeout(async () => { await refreshBoard(); }, 30_000);
}

async function refreshBoard() {
    if (boardKeys.size === 0) return;
    if (boardRefreshing) return;
    boardRefreshing = true;
    try {
        // Boards = same device + same settings.
        const boards = new Map();
        for (const [ctx, k] of boardKeys) {
            if (k.settings.unset) {   // not on any board: prompt only, never fetched for
                clearKeyMemory(ctx); boardOverflow.delete(ctx);
                if (!flashing.has(ctx)) setKey(ctx, ['Select a', 'League in', 'Settings']);
                continue;
            }
            const id = k.device + '#' + boardSig(k.settings);
            if (!boards.has(id)) boards.set(id, { settings: k.settings, keys: [] });
            boards.get(id).keys.push(ctx);
        }
        // One fetch per league (and college conference) in use.
        const dayKey  = st => st.league + '|' + boardGroup(st);
        const sources = new Map([...boards.values()].map(b => [dayKey(b.settings), b.settings]));
        const days = new Map();
        await Promise.all([...sources].map(async ([key, st]) => {
            try { days.set(key, await fetchBoardDay(st.league, boardGroup(st))); }
            catch (err) { log('Scoreboard fetch error (' + key + '):', err.message); days.set(key, null); }
        }));

        const overflow = new Set();
        for (const b of boards.values()) {
            const st     = b.settings, cfg = boardKeyCfg(st), day = days.get(dayKey(st));
            const sorted = sortBoardKeys(b.keys.slice(), st.sortOrder);
            if (!day) { for (const ctx of sorted) if (!flashing.has(ctx)) setKey(ctx, [BOARD_LEAGUES[st.league].label, 'Err'], undefined, resolveBgColor(cfg)); continue; }
            const games = boardGameList(day, st);
            // A college Top board on a day with games but none ranked shows "No Game", not Offseason.
            if (!games.length && day.length) { for (const ctx of sorted) renderBoardKey(ctx, null, cfg); continue; }
            if (!games.length) { sorted.forEach((ctx, i) => renderBoardOffseason(ctx, i === 0, st, cfg)); continue; }
            const over  = games.length > sorted.length;
            const slots = over ? sorted.length - 1 : sorted.length;
            for (let i = 0; i < slots; i++) renderBoardKey(sorted[i], games[i] || null, cfg);
            if (over) {
                const ctx = sorted[sorted.length - 1];
                overflow.add(ctx);
                clearKeyMemory(ctx);
                setKey(ctx, [{ text: '+' + (games.length - slots), fs: 22, color: '#FFD700' }, { text: 'more', fs: 13, color: '#999999' }], 1.3, resolveBgColor(cfg));
            }
            log('Scoreboard ' + BOARD_LEAGUES[st.league].label + ': ' + games.length + ' games, ' + sorted.length + ' keys');
        }
        boardOverflow = overflow;
    } catch (err) {
        log('Scoreboard error:', err.message);
        for (const [ctx, k] of boardKeys) if (!flashing.has(ctx)) setKey(ctx, [BOARD_LEAGUES[k.settings?.league]?.label || 'NHL', 'Err']);
    } finally {
        boardRefreshing = false;
        scheduleBoard();
    }
}

// Offseason board (nothing within the look-ahead): the first key names the league over
// "Offseason", the rest go blank (a press still opens the league's scores page).
function renderBoardOffseason(context, first, st, cfg) {
    if (flashing.has(context)) return;
    boardSlotGame.set(context, null);
    prevScores.delete(context); prevState.delete(context); goalHigh.delete(context);
    setKey(context, first ? offseasonLines(BOARD_LEAGUES[st.league].label) : [{ text: '', fs: 16 }], 1.4, resolveBgColor(cfg));
}

function renderBoardKey(context, game, cfg) {
    if (flashing.has(context)) return;
    const k = boardKeys.get(context);
    if (k && k.settings.unset) { setKey(context, ['Select a', 'League in', 'Settings']); return; }
    cfg = cfg || boardKeyCfg(k ? k.settings : boardCfg({}));
    boardSlotGame.set(context, game);
    if (!game) {
        prevScores.delete(context); prevState.delete(context); goalHigh.delete(context);
        setKey(context, ['No', 'Game'], undefined, resolveBgColor(cfg));   // matches the other Scoreboards
        return;
    }
    presentGame(context, game, cfg);
}
