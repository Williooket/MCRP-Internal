/*
 * MIAMI INTERNAL OPERATIONS BOT
 *
 * 1. Put index.js, package.json and .env in the same folder. Needs Node.js 22.13 or newer.
 * 2. Make a new application in the Discord Developer Portal. Under Bot, turn on Message Content Intent and Server Members Intent.
 * 3. Invite the bot, replacing APP_ID with the new application ID:
 *    https://discord.com/oauth2/authorize?client_id=APP_ID&scope=bot%20applications.commands&permissions=268946496
 * 4. Move the bot's role above any role it gives to new members.
 * 5. Fill in .env, then run:  npm install   and   npm start
 *
 * Giveaways, balances, feedback and the count are saved in data/internal.db. Back that file up.
 */

// The built-in database is marked experimental in some Node.js versions. This hides only that notice.
const emitWarning = process.emitWarning;
process.emitWarning = (warning, ...rest) => { if (!String(warning).includes('SQLite')) emitWarning.call(process, warning, ...rest); };

/* ====================================================================================================
 * SETTINGS
 * ==================================================================================================== */
const config = (() => {
  const path = require('node:path');
  const envFile = path.join(__dirname, '.env');
  if (require('node:fs').existsSync(envFile)) process.loadEnvFile(envFile);

  const str = (key, fallback = '') => (process.env[key] ?? '').trim() || fallback;
  const ids = key => str(key).split(/[\s,]+/).filter(v => /^\d{15,22}$/.test(v));
  const id = key => ids(key)[0] ?? null;
  const bool = (key, fallback) => (str(key) ? /^(true|yes|1|on)$/i.test(str(key)) : fallback);
  const whole = (key, fallback, min, max) => {
    const value = Number(str(key));
    return str(key) && Number.isFinite(value) ? Math.round(Math.min(max, Math.max(min, value))) : fallback;
  };
  const minBet = whole('MIN_BET', 10, 1, 1e6);

  return {
    root: __dirname,
    str,
    token: str('DISCORD_TOKEN'),
    guildId: id('GUILD_ID'),
    serverName: str('SERVER_NAME', 'Miami City Roleplay'),
    footerText: str('FOOTER_TEXT'),
    databaseFile: str('DATABASE_FILE', 'data/internal.db'),
    icons: {
      trophy: str('ICON_TROPHY'), controller: str('ICON_CONTROLLER'), event: str('ICON_EVENT'), gift: str('ICON_GIFT'),
      giveaway: str('ICON_GIVEAWAY'), affiliations: str('ICON_AFFILIATIONS'), guidelines: str('ICON_GUIDELINES'),
    },
    joinRoles: ids('JOIN_ROLE_IDS'),
    welcome: {
      channel: id('WELCOME_CHANNEL_ID'),
      verifyChannel: id('VERIFICATION_CHANNEL_ID'),
      message: str('WELCOME_MESSAGE', 'Welcome {user} to **{server}**! Press **Verify** below to unlock the server.').replaceAll('\\n', '\n'),
    },
    hrRoles: ids('HR_ROLE_IDS'),
    shrRoles: ids('SHR_ROLE_IDS'),

    giveaways: {
      channel: id('GIVEAWAY_CHANNEL_ID'),
      roles: ids('GIVEAWAY_ROLE_IDS'),
      ping: /^@?everyone$/i.test(str('GIVEAWAY_PING')) ? 'everyone' : id('GIVEAWAY_PING'),
      claimText: str('GIVEAWAY_CLAIM_TEXT', 'Open a ticket to claim your prize.'),
    },
    feedback: {
      channel: id('STAFF_FEEDBACK_CHANNEL_ID'),
      staffRoles: ids('STAFF_ROLE_IDS'),
      cooldownHours: whole('STAFF_FEEDBACK_COOLDOWN_HOURS', 24, 0, 720),
    },
    games: {
      channels: ids('GAMES_CHANNEL_IDS'),
      currency: str('CURRENCY_NAME', 'Coins'),
      start: whole('STARTING_BALANCE', 500, 0, 1e6),
      minBet,
      maxBet: whole('MAX_BET', 5000, minBet, 1e7),
      daily: { member: whole('DAILY_MEMBER', 250, 0, 1e6), hr: whole('DAILY_HR', 500, 0, 1e6), shr: whole('DAILY_SHR', 1000, 0, 1e6) },
      workMin: whole('WORK_MIN', 50, 0, 1e6),
      workMax: whole('WORK_MAX', 200, 0, 1e6),
      trivia: whole('TRIVIA_REWARD', 50, 0, 1e6),
    },
    counting: {
      channel: id('COUNTING_CHANNEL_ID'),
      reset: bool('COUNTING_RESET_ON_FAIL', true),
      reward: whole('COUNTING_REWARD', 2, 0, 1000),
      right: str('COUNTING_RIGHT_EMOJI', '✅'),
      wrong: str('COUNTING_WRONG_EMOJI', '❌'),
    },
  };
})();

/* ====================================================================================================
 * STORAGE
 * ==================================================================================================== */
const db = (() => {
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const file = path.resolve(config.root, config.databaseFile);
fs.mkdirSync(path.dirname(file), { recursive: true });
const db = new DatabaseSync(file);

db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS giveaways (
  id INTEGER PRIMARY KEY AUTOINCREMENT, prize TEXT NOT NULL, description TEXT, winners INTEGER NOT NULL, role_id TEXT,
  host_id TEXT NOT NULL, created_at INTEGER NOT NULL, ends_at INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'active',
  winner_ids TEXT NOT NULL DEFAULT '[]', past_ids TEXT NOT NULL DEFAULT '[]', stopped_by TEXT, channel_id TEXT, message_id TEXT);
CREATE TABLE IF NOT EXISTS entries (
  giveaway_id INTEGER NOT NULL, user_id TEXT NOT NULL, entered_at INTEGER NOT NULL, PRIMARY KEY (giveaway_id, user_id));
CREATE TABLE IF NOT EXISTS feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT, staff_id TEXT NOT NULL, reviewer_id TEXT NOT NULL, rating INTEGER NOT NULL,
  reason TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS wallets (
  user_id TEXT PRIMARY KEY, balance INTEGER NOT NULL, daily_at INTEGER NOT NULL DEFAULT 0, streak INTEGER NOT NULL DEFAULT 0,
  work_at INTEGER NOT NULL DEFAULT 0, trivia_at INTEGER NOT NULL DEFAULT 0, played INTEGER NOT NULL DEFAULT 0, won INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS stakes (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, amount INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS counters (user_id TEXT PRIMARY KEY, correct INTEGER NOT NULL DEFAULT 0, wrong INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS giveaways_due ON giveaways(status, ends_at);
CREATE INDEX IF NOT EXISTS feedback_staff ON feedback(staff_id);
`);

const cache = new Map();
const prepare = sql => cache.get(sql) ?? cache.set(sql, db.prepare(sql)).get(sql);
return {
  get: (sql, ...args) => prepare(sql).get(...args),
  all: (sql, ...args) => prepare(sql).all(...args),
  run: (sql, ...args) => prepare(sql).run(...args),
  /* Runs several changes together, so a crash can never leave only half of them saved. */
  atomic(work) {
    db.exec('BEGIN');
    try { const result = work(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; }
  },
  kvGet(key) {
    const found = prepare('SELECT value FROM kv WHERE key = ?').get(key);
    return found ? JSON.parse(found.value) : null;
  },
  kvSet: (key, value) => prepare('INSERT INTO kv VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value)),
};
})();

/* ====================================================================================================
 * DESIGN SYSTEM
 * ==================================================================================================== */
const ui = (() => {
  /*
   * The design system. Every message the bot sends is built by panel(), which wraps the content in a
   * Components V2 container with a banner on top and a footer at the bottom, both taken from .env.
   */
  const fs = require('node:fs');
  const path = require('node:path');
  const {
    ActionRowBuilder, AttachmentBuilder, ButtonBuilder, ButtonStyle, ContainerBuilder, FileBuilder,
    MediaGalleryBuilder, MediaGalleryItemBuilder, MessageFlags, SectionBuilder, SeparatorBuilder,
    SeparatorSpacingSize, StringSelectMenuBuilder, TextDisplayBuilder, ThumbnailBuilder,
  } = require('discord.js');

  const DEFAULT_COLOR = '1D5FD1'; // matches the Miami City Roleplay blue
  const envKey = key => key.toUpperCase().replaceAll('-', '_');
  const warned = new Set();

  function image(value, builtIn, slot) {
    if (/^https?:\/\//i.test(value)) return { url: value };
    const file = value && path.resolve(config.root, value);
    if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      if (value && !warned.has(value)) console.warn(`[design] Image "${value}" was not found, using the built-in one instead.`);
      warned.add(value);
      const name = `${slot}.webp`;
      return { url: `attachment://${name}`, file: new AttachmentBuilder(Buffer.from(images()[builtIn], 'base64'), { name }) };
    }
    const name = `${slot}${path.extname(file).toLowerCase()}`;
    return { url: `attachment://${name}`, file: new AttachmentBuilder(file, { name }) };
  }
  const bannerFor = key => image(config.str(`BANNER_${envKey(key)}`) || config.str('BANNER_DEFAULT'), key, 'banner');
  const footerFor = key => image(config.str(`FOOTER_${envKey(key)}`) || config.str('FOOTER_DEFAULT'), 'footer', 'footer');
  function colorFor(key) {
    const raw = (config.str(`COLOR_${envKey(key)}`) || config.str('COLOR_DEFAULT') || DEFAULT_COLOR).replace('#', '');
    return parseInt(/^[0-9a-f]{6}$/i.test(raw) ? raw : DEFAULT_COLOR, 16);
  }

  const gallery = url => new MediaGalleryBuilder().addItems(new MediaGalleryItemBuilder().setURL(url));
  const text = content => new TextDisplayBuilder().setContent(content);

  /* Blocks: a string is text, plus line(), section(), row() and file() below. */
  const line = { type: 'line' };
  const section = (content, thumbnail) => (thumbnail ? { type: 'section', content, thumbnail } : content);
  const row = (...components) => ({ type: 'row', components: components.flat().filter(Boolean) });
  const file = name => ({ type: 'file', name });

  /* Short updates and running games have no banner or footer, which also keeps every move quick. */
  const COMPACT = new Set(['notice', 'game']);

  function panel({ key = 'notice', blocks = [], ping, ephemeral = false, files = [], edit = false }) {
    const banner = COMPACT.has(key) ? null : bannerFor(key);
    const footer = COMPACT.has(key) ? null : footerFor(key);
    const box = new ContainerBuilder().setAccentColor(colorFor(key));
    if (banner) box.addMediaGalleryComponents(gallery(banner.url));
    const separator = () => new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small);

    for (const block of blocks.filter(Boolean)) {
      if (typeof block === 'string') box.addTextDisplayComponents(text(block));
      else if (block.type === 'line') box.addSeparatorComponents(separator());
      else if (block.type === 'section') {
        box.addSectionComponents(new SectionBuilder()
          .addTextDisplayComponents(text(block.content))
          .setThumbnailAccessory(new ThumbnailBuilder().setURL(block.thumbnail)));
      } else if (block.type === 'row' && block.components.length) {
        box.addActionRowComponents(new ActionRowBuilder().addComponents(block.components));
      } else if (block.type === 'file') box.addFileComponents(new FileBuilder().setURL(`attachment://${block.name}`));
    }
    if (footer) {
      box.addSeparatorComponents(separator());
      if (config.footerText) box.addTextDisplayComponents(text(`-# ${config.footerText}`));
      box.addMediaGalleryComponents(gallery(footer.url));
    }

    const components = [box];
    const roles = (ping?.roles ?? []).filter(Boolean);
    const users = (ping?.users ?? []).filter(Boolean);
    if (roles.length || users.length) {
      components.unshift(text([...users.map(u => `<@${u}>`), ...roles.map(r => `<@&${r}>`)].join(' ')));
    }
    const payload = {
      components,
      files: [banner?.file, footer?.file, ...files].filter(Boolean),
      flags: MessageFlags.IsComponentsV2 | (ephemeral ? MessageFlags.Ephemeral : 0),
      allowedMentions: edit ? { parse: [] } : { parse: [], roles: [...new Set(roles)], users: [...new Set(users)] },
    };
    if (edit) payload.attachments = []; // drop the previous banner and footer uploads
    return payload;
  }

  const notice = (title, body, extra = {}) => panel({ blocks: [`### ${title}\n${body}`], ephemeral: true, ...extra });

  const button = (customId, label, style = ButtonStyle.Secondary, disabled = false) =>
    new ButtonBuilder().setCustomId(customId).setLabel(label.slice(0, 80)).setStyle(style).setDisabled(disabled);
  /* Adds one of the custom icons to a button, when the bot can use it. */
  const withIcon = (item, name) => { const { emoji } = optionIcon(name); return emoji ? item.setEmoji(emoji) : item; };
  const linkButton = (url, label) => new ButtonBuilder().setURL(url).setLabel(label).setStyle(ButtonStyle.Link);
  /* The server logo shown beside giveaways, as { url, file }. */
  const thumbnail = () => image(config.str('GIVEAWAY_THUMBNAIL'), 'logo', 'logo');
  /* A read-only button that displays a value. */
  const stat = (label, value) => button(`stat:${label}`.slice(0, 100), `${label}: ${value}`, ButtonStyle.Secondary, true);
  const select = (customId, placeholder, options) =>
    new StringSelectMenuBuilder().setCustomId(customId).setPlaceholder(placeholder).addOptions(options);

  /* Custom icons. An icon the bot cannot access is left out rather than breaking the message. */
  let client = null;
  const parseIcon = name => /^<(a?):(\w+):(\d+)>$/.exec(config.icons[name] ?? '');
  function icon(name) {
    const match = parseIcon(name);
    return match && client?.emojis.cache.has(match[3]) ? `${match[0]} ` : '';
  }
  function optionIcon(name) {
    const match = parseIcon(name);
    return match && client?.emojis.cache.has(match[3]) ? { emoji: { id: match[3], name: match[2], animated: !!match[1] } } : {};
  }

  const time = (ms, style = 'R') => `<t:${Math.floor(ms / 1000)}:${style}>`;
  const cut = (value, max) => { const s = String(value ?? ''); return s.length > max ? `${s.slice(0, max - 1)}…` : s; };
  const code = value => `\`${String(value ?? '').replaceAll('`', "'") || 'None'}\``;
  const plain = (value, max = 300) => cut(String(value ?? '').replace(/([\\*_~`|>#[\]])/g, '\\$1'), max);
  const quote = value => String(value).split('\n').map(l => `> ${l}`).join('\n');
  const field = (label, value) => `**${label}:** ${value}`;
  const quoteFields = pairs => pairs.filter(p => p && p[1] !== undefined && p[1] !== null).map(([l, v]) => `> ${field(l, v)}`).join('\n');
  function duration(ms) {
    const minutes = Math.max(0, Math.round(ms / 60000));
    const parts = [[Math.floor(minutes / 1440), 'day'], [Math.floor(minutes / 60) % 24, 'hour'], [minutes % 60, 'minute']]
      .filter(([n]) => n).map(([n, unit]) => `${n} ${unit}${n === 1 ? '' : 's'}`);
    return parts.join(' ') || 'less than a minute';
  }

  return {
    ButtonStyle, panel, notice, line, section, row, file, button, withIcon, linkButton, thumbnail, stat, select, icon, optionIcon,
    time, cut, code, plain, quote, field, quoteFields, duration, useClient: c => { client = c; },
  };
})();

/* ====================================================================================================
 * SHARED HELPERS
 * ==================================================================================================== */
const util = (() => {
  const { PermissionFlagsBits } = require('discord.js');

  const isAdmin = member => !!member?.permissions?.has(PermissionFlagsBits.Administrator);
  const hasRole = (member, roleIds) => roleIds.some(id => member?.roles?.cache?.has(id));
  /* Administrators always pass. With no roles configured, only administrators do. */
  const allowed = (member, ...lists) => isAdmin(member) || hasRole(member, lists.flat());

  /* Message shown to the user as is. Anything else thrown is logged and shown as a generic error. */
  class UserError extends Error {
    constructor(title, body) { super(body); this.title = title; }
  }
  const deny = () => new UserError('Permission Required', 'You do not have a role that can use this.');
  function requireRoles(member, ...lists) { if (!allowed(member, ...lists)) throw deny(); }

  async function channelOf(client, id, envName) {
    if (!id) throw new UserError('Channel Not Configured', `Set \`${envName}\` in the .env file and restart the bot.`);
    const channel = await client.channels.fetch(id).catch(() => null);
    if (!channel?.isTextBased()) throw new UserError('Channel Not Found', `The channel in \`${envName}\` does not exist or the bot cannot see it.`);
    return channel;
  }
  const memberOf = (guild, id) => guild.members.fetch(id).catch(() => null);


  /* Edits a stored message, ignoring the case where someone deleted it. Returns whether it worked. */
  async function editStored(client, channelId, messageId, payload) {
    if (!channelId || !messageId) return false;
    try {
      const channel = await client.channels.fetch(channelId);
      await channel.messages.edit(messageId, payload);
      return true;
    } catch (error) {
      if (![10003, 10008].includes(error.code)) console.warn(`[discord] Could not update message ${messageId}: ${error.message}`);
      return false;
    }
  }
  const dm = (user, payload) => user.send(payload).then(() => true, () => false);

  /* Accepts "45m", "2h", "1d 12h" and "1w". Returns milliseconds, or null. */
  function parseDuration(value) {
    const text = String(value).toLowerCase().replace(/\s+/g, '');
    if (!/^(\d+(w|d|h|m)[a-z]*)+$/.test(text)) return null;
    const units = { w: 604_800_000, d: 86_400_000, h: 3_600_000, m: 60_000 };
    return [...text.matchAll(/(\d+)(w|d|h|m)/g)].reduce((sum, [, n, unit]) => sum + Number(n) * units[unit], 0);
  }
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

  return { isAdmin, hasRole, allowed, requireRoles, deny, UserError, channelOf, memberOf, editStored, dm, parseDuration, sleep };
})();

/* ====================================================================================================
 * BALANCES
 * ==================================================================================================== */
const wallet = (() => {
  /* Balances. A bet is held as a stake until its game ends, so a restart in the middle of a game gives it back. */
  const { UserError } = util;

  const fmt = n => `${Math.round(n).toLocaleString('en-US')} ${config.games.currency}`;
  function get(userId) {
    db.run('INSERT OR IGNORE INTO wallets (user_id, balance) VALUES (?, ?)', userId, config.games.start);
    return db.get('SELECT * FROM wallets WHERE user_id = ?', userId);
  }
  const add = (userId, amount) => { get(userId); db.run('UPDATE wallets SET balance = MAX(0, balance + ?) WHERE user_id = ?', Math.round(amount), userId); };
  function charge(userId, amount) {
    const { balance } = get(userId);
    const done = db.run('UPDATE wallets SET balance = balance - ? WHERE user_id = ? AND balance >= ?', amount, userId, amount);
    if (!done.changes) throw new UserError('Not Enough Funds', `You need **${fmt(amount)}** but only have **${fmt(balance)}**. Use \`/daily\` or \`/work\` to earn more.`);
  }
  /* Takes a bet and returns its stake ID. A bet of 0 returns null. */
  function stake(userId, amount) {
    if (!amount) return null;
    return db.atomic(() => { charge(userId, amount); return Number(db.run('INSERT INTO stakes (user_id, amount) VALUES (?, ?)', userId, amount).lastInsertRowid); });
  }
  const raise = (stakeId, userId, amount) => db.atomic(() => { charge(userId, amount); db.run('UPDATE stakes SET amount = amount + ? WHERE id = ?', amount, stakeId); });
  /* Ends a bet once and pays the player what they get back in total. */
  function settle(stakeId, userId, payout, won = null) {
    if (stakeId === null) return;
    db.atomic(() => {
      if (!db.run('DELETE FROM stakes WHERE id = ?', stakeId).changes) return;
      if (payout) add(userId, payout);
      if (won !== null) db.run('UPDATE wallets SET played = played + 1, won = won + ? WHERE user_id = ?', won ? 1 : 0, userId);
    });
  }
  function refundAll() {
    const open = db.all('SELECT * FROM stakes');
    for (const s of open) settle(s.id, s.user_id, s.amount);
    if (open.length) console.log(`[games] Returned ${open.length} bets from games that were interrupted.`);
  }
  function checkBet(amount) {
    const { minBet, maxBet } = config.games;
    if (amount < minBet || amount > maxBet) throw new UserError('Invalid Bet', `Bets have to be between **${fmt(minBet)}** and **${fmt(maxBet)}**.`);
  }
  return { fmt, get, add, charge, stake, raise, settle, refundAll, checkBet };
})();

/* ====================================================================================================
 * TRIVIA QUESTIONS
 * ==================================================================================================== */
const questions = (() => {
  /* Trivia questions: [question, correct answer, three wrong answers]. Answers are shuffled. Add your own in the same format. */
  const QUESTIONS = [
    ['Which ocean is Miami Beach on?', 'Atlantic', 'Pacific', 'Indian', 'Arctic'],
    ['What is the capital of Florida?', 'Tallahassee', 'Miami', 'Orlando', 'Tampa'],
    ['Which bay lies between Miami and Miami Beach?', 'Biscayne Bay', 'Tampa Bay', 'Chesapeake Bay', 'Galveston Bay'],
    ['Which state is the Kennedy Space Center in?', 'Florida', 'Texas', 'Georgia', 'Alabama'],
    ['What is Florida\'s nickname?', 'Sunshine State', 'Golden State', 'Lone Star State', 'Peach State'],
    ['Which Florida wetland is famous for its alligators?', 'The Everglades', 'Okefenokee', 'The Pantanal', 'The Bayou'],
    ['Which architecture style is Ocean Drive famous for?', 'Art Deco', 'Gothic', 'Brutalist', 'Baroque'],
    ['Which island city is at the southern end of the Florida Keys?', 'Key West', 'Key Largo', 'Marathon', 'Islamorada'],
    ['What is the police code 10-4 used to say?', 'Message received', 'Send backup', 'Officer down', 'End of shift'],
    ['What does EMS stand for?', 'Emergency Medical Services', 'Emergency Mobile Squad', 'Early Medical Support', 'Emergency Municipal Staff'],
    ['What does DOT stand for?', 'Department of Transportation', 'Division of Traffic', 'Department of Towing', 'Director of Transit'],
    ['What does K-9 refer to in policing?', 'A dog unit', 'A radio channel', 'A patrol car', 'A traffic stop'],
    ['What does SWAT stand for?', 'Special Weapons and Tactics', 'Special Warfare and Training', 'Safety Watch and Tactics', 'Special Watch and Arrest Team'],
    ['What does BOLO mean?', 'Be on the lookout', 'Back on location', 'Bring one local officer', 'Block off lane one'],
    ['Which number calls emergency services in the USA?', '911', '112', '999', '000'],
    ['What does CPR stand for?', 'Cardiopulmonary resuscitation', 'Critical patient response', 'Cardiac pulse recovery', 'Care and patient rescue'],
    ['What is the largest planet in the solar system?', 'Jupiter', 'Saturn', 'Neptune', 'Earth'],
    ['How many continents are there?', '7', '5', '6', '8'],
    ['What is the chemical symbol for gold?', 'Au', 'Ag', 'Go', 'Gd'],
    ['Which planet is known as the Red Planet?', 'Mars', 'Venus', 'Mercury', 'Jupiter'],
    ['How many sides does a hexagon have?', '6', '5', '7', '8'],
    ['What is the longest side of a right triangle called?', 'Hypotenuse', 'Adjacent', 'Radius', 'Diameter'],
    ['What is the square root of 144?', '12', '14', '11', '16'],
    ['Which country is Baku the capital of?', 'Azerbaijan', 'Georgia', 'Armenia', 'Kazakhstan'],
    ['What is the capital of Australia?', 'Canberra', 'Sydney', 'Melbourne', 'Perth'],
    ['What is the capital of Canada?', 'Ottawa', 'Toronto', 'Vancouver', 'Montreal'],
    ['What is the capital of Japan?', 'Tokyo', 'Osaka', 'Kyoto', 'Nagoya'],
    ['Which is the largest ocean?', 'Pacific', 'Atlantic', 'Indian', 'Southern'],
    ['Which desert covers much of North Africa?', 'Sahara', 'Gobi', 'Kalahari', 'Mojave'],
    ['Who painted the Mona Lisa?', 'Leonardo da Vinci', 'Michelangelo', 'Raphael', 'Vincent van Gogh'],
    ['Who wrote Romeo and Juliet?', 'William Shakespeare', 'Charles Dickens', 'Jane Austen', 'Oscar Wilde'],
    ['In which year did the Titanic sink?', '1912', '1905', '1920', '1898'],
    ['In which year did people first walk on the Moon?', '1969', '1959', '1972', '1965'],
    ['How many players does a football (soccer) team have on the pitch?', '11', '9', '10', '12'],
    ['How many minutes are in a full day?', '1,440', '1,240', '1,600', '2,400'],
    ['Which gas do plants take in for photosynthesis?', 'Carbon dioxide', 'Oxygen', 'Nitrogen', 'Hydrogen'],
    ['What is the hardest natural substance?', 'Diamond', 'Granite', 'Steel', 'Quartz'],
    ['How many bones does an adult human usually have?', '206', '186', '226', '256'],
    ['Which organ pumps blood around the body?', 'Heart', 'Liver', 'Lungs', 'Kidneys'],
    ['What is the fastest land animal?', 'Cheetah', 'Lion', 'Horse', 'Greyhound'],
    ['What is the largest animal ever known?', 'Blue whale', 'African elephant', 'Megalodon', 'Giraffe'],
    ['How many hearts does an octopus have?', '3', '1', '2', '4'],
    ['Which language is used to style web pages?', 'CSS', 'SQL', 'Python', 'C'],
    ['Which language are Roblox games scripted in?', 'Luau', 'Java', 'Ruby', 'Swift'],
    ['What does CPU stand for?', 'Central processing unit', 'Computer power unit', 'Core program utility', 'Central program user'],
    ['How many bits are in a byte?', '8', '4', '16', '32'],
    ['What colour do you get by mixing blue and yellow paint?', 'Green', 'Purple', 'Orange', 'Brown'],
    ['How many strings does a standard guitar have?', '6', '4', '5', '7'],
    ['Which metal is liquid at room temperature?', 'Mercury', 'Lead', 'Tin', 'Zinc'],
    ['What is the freezing point of water in Celsius?', '0', '32', '-10', '4'],
  ];
  return { QUESTIONS };
})();

/* ====================================================================================================
 * DAILY REWARDS, BALANCES AND LEADERBOARD
 * ==================================================================================================== */
const economy = (() => {
  const crypto = require('node:crypto');
  const { SlashCommandBuilder } = require('discord.js');
  const { hasRole, requireRoles, UserError } = util;

  const { fmt } = wallet;
  const DAY = 86_400_000;
  const JOBS = [
    'You worked a night shift with the Sheriff\'s Office', 'You towed three abandoned cars off the causeway', 'You drove the ladder truck to a rooftop fire',
    'You ran the register at the corner store', 'You repaired traffic lights with DOT', 'You gave a boat tour around the bay', 'You directed traffic after a street race',
    'You served coffee at a beachfront cafe', 'You drove a taxi from the airport to the beach', 'You trained a new group of deputies',
  ];
  function checkChannel(interaction) {
    const { channels } = config.games;
    if (channels.length && !channels.includes(interaction.channelId)) throw new UserError('Wrong Channel', `Games can only be played in ${channels.map(c => `<#${c}>`).join(' ')}.`);
  }
  const reply = (interaction, title, body, extra) => interaction.reply(ui.notice(title, body, { key: 'game', ephemeral: false, ...extra }));

  function rankFor(member) {
    if (hasRole(member, config.shrRoles)) return ['Senior High Rank', config.games.daily.shr];
    if (hasRole(member, config.hrRoles)) return ['High Rank', config.games.daily.hr];
    return ['Member', config.games.daily.member];
  }
  /* Collecting on consecutive days adds 10% per day, up to double the reward. */
  async function daily(interaction) {
    checkChannel(interaction);
    const id = interaction.user.id, now = Date.now(), w = wallet.get(id);
    if (now - w.daily_at < DAY) throw new UserError('Already Collected', `You can collect your next daily reward ${ui.time(w.daily_at + DAY)}.`);
    const streak = now - w.daily_at < 2 * DAY ? w.streak + 1 : 1;
    const [rank, base] = rankFor(interaction.member);
    const bonus = Math.round(base * Math.min(1, (streak - 1) * 0.1));
    db.run('UPDATE wallets SET balance = balance + ?, daily_at = ?, streak = ? WHERE user_id = ?', base + bonus, now, streak, id);
    await interaction.reply(ui.panel({ key: 'game', blocks: [
      `### ${ui.icon('gift')}Daily Reward Collected\nYou received **${fmt(base + bonus)}**.\n${ui.quoteFields([[`${rank} Reward`, fmt(base)], ['Streak Bonus', fmt(bonus)], ['New Balance', fmt(wallet.get(id).balance)]])}`,
      ui.row(ui.stat('Streak', `${streak} day${streak === 1 ? '' : 's'}`)), `-# Come back ${ui.time(now + DAY)} to keep your streak.`] }));
  }
  async function work(interaction) {
    checkChannel(interaction);
    const id = interaction.user.id, now = Date.now(), w = wallet.get(id), { workMin, workMax } = config.games;
    if (now - w.work_at < 3_600_000) throw new UserError('Still Resting', `You can work again ${ui.time(w.work_at + 3_600_000)}.`);
    const pay = Math.min(workMin, workMax) + crypto.randomInt(Math.abs(workMax - workMin) + 1);
    db.run('UPDATE wallets SET balance = balance + ?, work_at = ? WHERE user_id = ?', pay, now, id);
    await reply(interaction, 'Shift Complete', `${JOBS[crypto.randomInt(JOBS.length)]} and earned **${fmt(pay)}**.\n-# Balance: ${fmt(wallet.get(id).balance)}`);
  }
  async function balance(interaction) {
    const user = interaction.options.getUser('member') ?? interaction.user;
    if (user.bot) throw new UserError('Invalid Member', 'Bots do not have a balance.');
    const w = wallet.get(user.id);
    const place = db.get('SELECT COUNT(*) + 1 AS n FROM wallets WHERE balance > ?', w.balance).n;
    await interaction.reply(ui.panel({ key: 'game', blocks: [
      ui.section(`### ${ui.plain(user.globalName ?? user.username)}'s Balance\n# ${fmt(w.balance)}`, user.displayAvatarURL({ extension: 'png', size: 256 })),
      ui.row(ui.stat('Rank', `#${place}`), ui.stat('Bets Won', `${w.won} of ${w.played}`), ui.stat('Daily Streak', w.streak))] }));
  }
  async function pay(interaction) {
    checkChannel(interaction);
    const to = interaction.options.getUser('member'), amount = interaction.options.getInteger('amount');
    if (to.bot || to.id === interaction.user.id) throw new UserError('Invalid Member', 'Choose another member to pay.');
    db.atomic(() => { wallet.charge(interaction.user.id, amount); wallet.add(to.id, amount); });
    await reply(interaction, 'Payment Sent', `${interaction.user} sent **${fmt(amount)}** to ${to}.`, { ping: { users: [to.id] } });
  }
  async function coins(interaction) {
    requireRoles(interaction.member, config.shrRoles);
    const user = interaction.options.getUser('member'), amount = interaction.options.getInteger('amount'), action = interaction.options.getString('action');
    if (user.bot) throw new UserError('Invalid Member', 'Bots do not have a balance.');
    const before = wallet.get(user.id).balance;
    wallet.add(user.id, action === 'set' ? amount - before : action === 'remove' ? -amount : amount);
    await reply(interaction, 'Balance Updated', `${interaction.user} changed ${user}'s balance.\n${ui.quoteFields([['Before', fmt(before)], ['After', fmt(wallet.get(user.id).balance)]])}`);
  }
  async function leaderboard(interaction) {
    const counting = interaction.options.getString('board') === 'counting';
    const rows = counting ? db.all('SELECT user_id, correct AS value FROM counters WHERE correct > 0 ORDER BY correct DESC LIMIT 10')
      : db.all('SELECT user_id, balance AS value FROM wallets ORDER BY balance DESC LIMIT 10');
    await interaction.reply(ui.panel({ key: 'games', blocks: [
      `# ${ui.icon('trophy')}${counting ? 'Top Counters' : 'Richest Members'}`, ui.line,
      rows.map((r, i) => `${i + 1}. <@${r.user_id}> **${counting ? `${r.value.toLocaleString('en-US')} correct` : fmt(r.value)}**`).join('\n') || '> Nobody is on the board yet.'] }));
  }
  async function help(interaction) {
    const { minBet, maxBet, channels, daily: d } = config.games;
    await interaction.reply(ui.panel({ key: 'games', ephemeral: true, blocks: [
      `# ${ui.icon('controller')}Games\n> Earn ${config.games.currency}, place your bets and climb the leaderboard. Bets are from ${fmt(minBet)} to ${fmt(maxBet)}.`, ui.line,
      '### Earn\n`/daily` Collect your daily reward\n`/work` Do a shift every hour\n`/trivia` Answer a question',
      '### Play Alone\n`/blackjack` Get closer to 21 than the dealer\n`/higher-lower` Guess the next card and build your multiplier\n`/mines` Clear tiles and cash out in time\n`/slots` Spin three reels\n`/roulette` Bet on a colour, range or number\n`/dice` Roll higher than the dealer\n`/coinflip` Heads or tails',
      '### Play Someone\n`/rps` Rock, paper, scissors, shoot\n`/tictactoe` Three in a row\n`/connect-four` Four in a row',
      `### ${config.games.currency}\n\`/balance\` View a balance\n\`/pay\` Send some to a member\n\`/leaderboard\` See who is on top`,
      `-# Daily rewards: Member ${fmt(d.member)}, HR ${fmt(d.hr)}, SHR ${fmt(d.shr)}${channels.length ? `. Play in ${channels.map(c => `<#${c}>`).join(' ')}` : ''}`] }));
  }

  const member = (o, text, required) => o.setName('member').setDescription(text).setRequired(required);
  const command = (name, text, execute, build = x => x) => ({ data: build(new SlashCommandBuilder().setName(name).setDescription(text)), execute });
  return {
    checkChannel, rankFor,
    commands: [
      command('games', 'See every game and how to play', help),
      command('daily', 'Collect your daily reward', daily),
      command('work', 'Work a shift to earn some money', work),
      command('balance', 'View a balance', balance, c => c.addUserOption(o => member(o, 'Leave empty to view your own', false))),
      command('pay', 'Send money to another member', pay, c => c.addUserOption(o => member(o, 'Who to pay', true)).addIntegerOption(o => o.setName('amount').setDescription('How much').setRequired(true).setMinValue(1).setMaxValue(1_000_000_000))),
      command('leaderboard', 'See the top members', leaderboard, c => c.addStringOption(o => o.setName('board').setDescription('Which leaderboard').addChoices({ name: 'Richest members', value: 'coins' }, { name: 'Top counters', value: 'counting' }))),
      command('coins', 'Change a member\'s balance (SHR only)', coins, c => c
        .addStringOption(o => o.setName('action').setDescription('What to do').setRequired(true).addChoices({ name: 'Give', value: 'give' }, { name: 'Remove', value: 'remove' }, { name: 'Set', value: 'set' }))
        .addUserOption(o => member(o, 'Whose balance', true)).addIntegerOption(o => o.setName('amount').setDescription('How much').setRequired(true).setMinValue(0).setMaxValue(1_000_000_000))),
    ],
    ready: () => wallet.refundAll(),
  };
})();

/* ====================================================================================================
 * GAMES
 * ==================================================================================================== */
const games = (() => {
  const crypto = require('node:crypto');
  const { SlashCommandBuilder } = require('discord.js');
  const { checkChannel } = economy;
  const { QUESTIONS } = questions;
  const { UserError, sleep } = util;

  const { fmt } = wallet;
  const { Primary, Secondary, Success, Danger } = ui.ButtonStyle;
  const rand = n => crypto.randomInt(n);
  const nameOf = user => ui.plain(user.globalName ?? user.username, 40);

  /* Running games. Each one ends by itself when nobody presses a button for a while. */
  const games = new Map(), playing = new Map();
  const view = (blocks, options = {}) => ui.panel({ key: 'game', blocks, ...options });
  const box = lines => `\`\`\`\n${lines}\n\`\`\``;

  function open(type, players, data, idleSeconds, onIdle) {
    for (const p of players) if (playing.has(p.id)) throw new UserError('Game in Progress', `${p.id === players[0].id ? 'You already have' : `${p} already has`} a game running. Finish that one first.`);
    const game = { id: crypto.randomBytes(5).toString('hex'), type, players, idleSeconds, onIdle, ...data };
    games.set(game.id, game);
    for (const p of players) playing.set(p.id, game.id);
    return game;
  }
  function close(game) {
    clearTimeout(game.timer);
    games.delete(game.id);
    for (const p of game.players) if (playing.get(p.id) === game.id) playing.delete(p.id);
  }
  /* Remembers the newest interaction, which is what lets the bot update the message when time runs out. */
  function touch(game, interaction) {
    game.last = interaction;
    clearTimeout(game.timer);
    if (!games.has(game.id)) return;
    game.timer = setTimeout(() => {
      if (!games.has(game.id)) return;
      close(game);
      Promise.resolve().then(() => game.onIdle(game)).then(payload => game.last.editReply(payload)).catch(error => console.warn(`[games] ${error.message}`));
    }, game.idleSeconds * 1000);
    game.timer.unref?.();
  }
  const edit = blocks => view(blocks, { edit: true });
  /* Sends the first message. If Discord refuses it, the game is cancelled and bets are returned. */
  async function begin(game, interaction, payload) {
    try { await interaction.reply(payload); touch(game, interaction); } catch (error) { refund(game); close(game); throw error; }
  }
  const refund = game => { for (const s of game.stakes ?? []) wallet.settle(s.id, s.user, s.amount); };
  function solo(interaction, type, bet, data, idle) {
    checkChannel(interaction);
    if (bet) wallet.checkBet(bet);
    const user = interaction.user;
    const game = open(type, [user], { user, bet, ...data }, 120, idle);
    try { game.stake = wallet.stake(user.id, bet); game.stakes = game.stake ? [{ id: game.stake, user: user.id, amount: bet }] : []; } catch (error) { close(game); throw error; }
    return game;
  }
  /* Pays a finished solo game. payout is everything the player gets back, including the bet. */
  function payOut(game, payout) {
    payout = Math.floor(payout);
    wallet.settle(game.stake, game.user.id, payout, payout > game.bet);
    const net = payout - game.bet;
    return `${net > 0 ? `You won **${fmt(net)}**.` : net < 0 ? `You lost **${fmt(-net)}**.` : 'Your bet was returned.'}\n-# Balance: ${fmt(wallet.get(game.user.id).balance)}`;
  }
  function find(id, interaction) {
    const game = games.get(id);
    if (!game) throw new UserError('Game Over', 'This game has already finished.');
    if (!game.players.some(p => p.id === interaction.user.id)) throw new UserError('Not Your Game', 'Start your own game with `/games`.');
    return game;
  }

  /* Cards */
  const RANKS = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'], SUITS = ['♠', '♥', '♦', '♣'];
  function deck() {
    const cards = SUITS.flatMap(s => RANKS.map((r, i) => ({ r, s, v: i + 2 })));
    for (let i = cards.length - 1; i > 0; i--) { const j = rand(i + 1); [cards[i], cards[j]] = [cards[j], cards[i]]; }
    return cards;
  }
  function drawCards(cards, hideFrom = Infinity) {
    const face = cards.map((c, i) => (i >= hideFrom ? '??' : c.r + c.s));
    const last = cards.length - 1;
    const lineOf = (part, end) => face.map((f, i) => (i === last ? end(f) : part(f))).join('');
    return box([
      lineOf(() => '┌───', () => '┌─────┐'), lineOf(f => `│${f.padEnd(3)}`, f => `│${f.padEnd(5)}│`),
      lineOf(() => '│   ', () => '│     │'), lineOf(() => '└───', () => '└─────┘'),
    ].join('\n'));
  }
  function handTotal(cards) {
    let total = 0, aces = 0;
    for (const c of cards) { if (c.r === 'A') { aces++; total += 11; } else total += Math.min(10, c.v > 10 ? 10 : c.v); }
    while (total > 21 && aces) { total -= 10; aces--; }
    return total;
  }

  /* Blackjack: dealer stands on 17, a natural pays 3 to 2 */
  const natural = cards => cards.length === 2 && handTotal(cards) === 21;
  function blackjackView(g, result, options) {
    const done = result !== undefined;
    return view([
      `### Blackjack\n**Dealer** ${done ? handTotal(g.dealer) : `${handTotal(g.dealer.slice(0, 1))} showing`}`, drawCards(g.dealer, done ? Infinity : 1),
      `**${nameOf(g.user)}** ${handTotal(g.hand)}`, drawCards(g.hand),
      done ? result : `-# Bet: ${fmt(g.bet)}`,
      !done && ui.row(ui.button(`game:${g.id}:hit`, 'Hit', Primary), ui.button(`game:${g.id}:stand`, 'Stand'), g.hand.length === 2 && ui.button(`game:${g.id}:double`, 'Double Down', Success)),
    ], options);
  }
  function blackjackEnd(g) {
    const mine = handTotal(g.hand), blackjack = natural(g.hand);
    if (mine <= 21 && !blackjack) while (handTotal(g.dealer) < 17) g.dealer.push(g.deck.pop());
    const theirs = handTotal(g.dealer);
    let text, payout;
    if (mine > 21) [text, payout] = ['Bust! You went over 21.', 0];
    else if (blackjack && natural(g.dealer)) [text, payout] = ['You both have blackjack. Push.', g.bet];
    else if (blackjack) [text, payout] = ['Blackjack!', g.bet * 2.5];
    else if (natural(g.dealer)) [text, payout] = ['The dealer has blackjack.', 0];
    else if (theirs > 21) [text, payout] = ['The dealer went bust.', g.bet * 2];
    else if (mine === theirs) [text, payout] = ['Push. You tied with the dealer.', g.bet];
    else [text, payout] = mine > theirs ? ['You beat the dealer.', g.bet * 2] : ['The dealer wins.', 0];
    close(g);
    return `**${text}** ${payOut(g, payout)}`;
  }
  async function blackjack(interaction) {
    const cards = deck();
    const g = solo(interaction, 'blackjack', interaction.options.getInteger('bet'), { deck: cards, hand: [cards.pop(), cards.pop()], dealer: [cards.pop(), cards.pop()] },
      game => blackjackView(game, `${blackjackEnd(game)}\n-# You ran out of time, so you stood.`, { edit: true }));
    if (natural(g.hand) || natural(g.dealer)) return interaction.reply(blackjackView(g, blackjackEnd(g)));
    await begin(g, interaction, blackjackView(g));
  }
  function blackjackMove(g, move) {
    if (move === 'double') {
      if (g.hand.length !== 2) throw new UserError('Too Late', 'You can only double down on your first two cards.');
      wallet.raise(g.stake, g.user.id, g.bet);
      g.bet *= 2;
    }
    if (move !== 'stand') g.hand.push(g.deck.pop());
    return move === 'hit' && handTotal(g.hand) < 21 ? blackjackView(g, undefined, { edit: true }) : blackjackView(g, blackjackEnd(g), { edit: true });
  }

  /* Higher or lower: each correct guess multiplies the bet by slightly less than its true odds */
  const HL_CAP = 50;
  const step = chance => Math.max(1, 0.96 / chance);
  const oddsOf = (g, way) => (way === 'higher' ? 14 - g.card.v : g.card.v - 2) / 12;
  const newCard = () => { const i = rand(13); return { r: RANKS[i], s: SUITS[rand(4)], v: i + 2 }; };
  function higherView(g, result, options) {
    const guess = way => { const p = oddsOf(g, way); return ui.button(`game:${g.id}:${way}`, `${way === 'higher' ? 'Higher' : 'Lower'}${p ? ` x${step(p).toFixed(2)}` : ''}`, Primary, !p); };
    return view([`### Higher or Lower\nWill the next card be higher or lower? Aces are high.`, drawCards(g.cards.slice(-6)),
      result ?? `**Multiplier:** x${g.multiplier.toFixed(2)}\n-# Bet: ${fmt(g.bet)}`,
      result === undefined && ui.row(guess('higher'), guess('lower'), ui.button(`game:${g.id}:cash`, `Cash Out ${Math.floor(g.bet * g.multiplier).toLocaleString('en-US')}`, Success, g.streak === 0))], options);
  }
  async function higherLower(interaction) {
    const card = newCard();
    const g = solo(interaction, 'higher', interaction.options.getInteger('bet'), { card, cards: [card], multiplier: 1, streak: 0 },
      game => higherView(game, `${payOut(game, game.bet * game.multiplier)}\n-# You ran out of time, so you cashed out.`, { edit: true }));
    await begin(g, interaction, higherView(g));
  }
  function higherMove(g, move) {
    if (move === 'cash') { if (!g.streak) throw new UserError('Not Yet', 'Make one correct guess first.'); close(g); return higherView(g, `**Cashed out at x${g.multiplier.toFixed(2)}.** ${payOut(g, g.bet * g.multiplier)}`, { edit: true }); }
    const chance = oddsOf(g, move);
    if (!chance) throw new UserError('Not Possible', 'That guess can never be right.');
    let next; do next = newCard(); while (next.v === g.card.v); // the same rank is drawn again, so it is never a loss
    const right = move === 'higher' ? next.v > g.card.v : next.v < g.card.v;
    g.card = next; g.cards.push(next);
    if (!right) { close(g); return higherView(g, `**Wrong guess.** ${payOut(g, 0)}`, { edit: true }); }
    g.streak++; g.multiplier = Math.min(HL_CAP, g.multiplier * step(chance));
    if (g.multiplier >= HL_CAP) { close(g); return higherView(g, `**Maximum multiplier reached!** ${payOut(g, g.bet * g.multiplier)}`, { edit: true }); }
    return higherView(g, undefined, { edit: true });
  }

  /* Mines: 20 tiles */
  const TILES = 20, MINES_CAP = 50;
  function minesMultiplier(mines, safe) {
    let m = 0.96;
    for (let i = 0; i < safe; i++) m *= (TILES - i) / (TILES - mines - i);
    return safe ? Math.min(MINES_CAP, m) : 1;
  }
  function minesView(g, result, options) {
    const done = result !== undefined, m = minesMultiplier(g.mines.size, g.found.size);
    const tile = i => {
      const mine = g.mines.has(i), found = g.found.has(i);
      if (done && mine) return ui.button(`game:${g.id}:${i}`, '✕', g.hit === i ? Danger : Secondary, true);
      return ui.button(`game:${g.id}:${i}`, found ? '◆' : '·', found ? Success : Secondary, done || found);
    };
    return view([`### Mines\n${done ? result : `${g.mines.size} mines are hidden under 20 tiles. Clear tiles to raise your multiplier, then cash out before you hit one.`}`,
      ...[0, 1, 2, 3].map(r => ui.row([0, 1, 2, 3, 4].map(c => tile(r * 5 + c)))),
      !done && ui.row(ui.button(`game:${g.id}:cash`, `Cash Out ${Math.floor(g.bet * m).toLocaleString('en-US')}`, Success, !g.found.size), ui.stat('Now', `x${m.toFixed(2)}`), ui.stat('Next', `x${minesMultiplier(g.mines.size, g.found.size + 1).toFixed(2)}`)),
    ], options);
  }
  async function mines(interaction) {
    const amount = interaction.options.getInteger('mines') ?? 4, set = new Set();
    while (set.size < amount) set.add(rand(TILES));
    const g = solo(interaction, 'mines', interaction.options.getInteger('bet'), { mines: set, found: new Set() },
      game => minesView(game, `${payOut(game, game.bet * minesMultiplier(game.mines.size, game.found.size))}\n-# You ran out of time, so you cashed out.`, { edit: true }));
    await begin(g, interaction, minesView(g));
  }
  function minesMove(g, move) {
    const m = () => minesMultiplier(g.mines.size, g.found.size);
    const cash = text => { close(g); return minesView(g, `**${text}** ${payOut(g, g.bet * m())}`, { edit: true }); };
    if (move === 'cash') { if (!g.found.size) throw new UserError('Not Yet', 'Clear at least one tile first.'); return cash(`Cashed out at x${m().toFixed(2)}.`); }
    const i = Number(move);
    if (g.found.has(i)) throw new UserError('Already Cleared', 'Choose another tile.');
    if (g.mines.has(i)) { g.hit = i; close(g); return minesView(g, `**You hit a mine.** ${payOut(g, 0)}`, { edit: true }); }
    g.found.add(i);
    if (g.found.size === TILES - g.mines.size || m() >= MINES_CAP) return cash('You cleared the board!');
    return minesView(g, undefined, { edit: true });
  }

  /* Quick games: the result appears after a short pause */
  async function quick(interaction, title, waiting, play) {
    const g = solo(interaction, 'quick', interaction.options.getInteger('bet'), {}, () => { throw new Error('A quick game was left open'); });
    try {
      await interaction.reply(view([`### ${title}\n${waiting}`, `-# Bet: ${fmt(g.bet)}`]));
      await sleep(1300);
    } catch (error) { refund(g); close(g); throw error; }
    const { body, payout } = play();
    close(g);
    const outcome = payOut(g, g.bet * payout);
    await interaction.editReply(edit([`### ${title}\n${body}`, outcome]));
  }
  const coinflip = i => quick(i, 'Coinflip', 'The coin is in the air...', () => {
    const side = rand(2) ? 'heads' : 'tails', call = i.options.getString('side');
    return { body: `You called **${call}** and it landed on **${side}**.`, payout: side === call ? 2 : 0 };
  });
  const dice = i => quick(i, 'Dice', 'Rolling the dice...', () => {
    const roll = () => [1 + rand(6), 1 + rand(6)], [a, b] = [roll(), roll()], sum = x => x[0] + x[1];
    const die = x => `[ ${x[0]} ] [ ${x[1]} ]  = ${sum(x)}`;
    return { body: box(`You     ${die(a)}\nDealer  ${die(b)}`), payout: sum(a) > sum(b) ? 2 : sum(a) === sum(b) ? 1 : 0 };
  });
  /* [name, chance out of 19, payout for three] and any two of a kind returns the bet */
  const REEL = [['PALM', 5, 5], ['WAVE', 4, 8], ['BOAT', 4, 10], ['SUN', 3, 25], ['STAR', 2, 60], ['SEVEN', 1, 300]];
  function spin() { let n = rand(19); return REEL.find(([, w]) => (n -= w) < 0); }
  const slots = i => quick(i, 'Slots', box('|   ???   |   ???   |   ???   |'), () => {
    const reels = [spin(), spin(), spin()], names = reels.map(r => r[0]), kinds = new Set(names).size;
    const pad = s => s.padStart(Math.floor((9 + s.length) / 2)).padEnd(9);
    return { body: `${box(`|${names.map(pad).join('|')}|`)}${kinds === 1 ? `**Three of a kind! x${reels[0][2]}**` : kinds === 2 ? '**Two of a kind.**' : '**No match.**'}`, payout: kinds === 1 ? reels[0][2] : kinds === 2 ? 1 : 0 };
  });
  const RED = new Set([1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36]);
  const SPACES = {
    red: ['Red', n => RED.has(n)], black: ['Black', n => n > 0 && !RED.has(n)], even: ['Even', n => n > 0 && n % 2 === 0], odd: ['Odd', n => n % 2 === 1],
    low: ['1 to 18', n => n >= 1 && n <= 18], high: ['19 to 36', n => n >= 19],
  };
  function roulette(i) {
    const space = i.options.getString('space'), number = i.options.getInteger('number');
    if (space === 'number' && number === null) throw new UserError('Number Required', 'Fill in the `number` option with 0 to 36.');
    return quick(i, 'Roulette', 'The wheel is spinning...', () => {
      const n = rand(37), colour = n === 0 ? 'green' : RED.has(n) ? 'red' : 'black';
      const won = space === 'number' ? n === number : SPACES[space][1](n);
      return { body: `The ball landed on **${n} ${colour}**.\n-# You bet on ${space === 'number' ? `number ${number}` : SPACES[space][0].toLowerCase()}.`, payout: won ? (space === 'number' ? 36 : 2) : 0 };
    });
  }

  /* Trivia */
  async function trivia(interaction) {
    checkChannel(interaction);
    const { user } = interaction, w = wallet.get(user.id), now = Date.now();
    if (now - w.trivia_at < 30_000) throw new UserError('Please Wait', `You can answer another question ${ui.time(w.trivia_at + 30_000)}.`);
    const [question, correct, ...wrong] = QUESTIONS[rand(QUESTIONS.length)];
    const answers = [correct, ...wrong];
    for (let i = 3; i > 0; i--) { const j = rand(i + 1); [answers[i], answers[j]] = [answers[j], answers[i]]; }
    const g = open('trivia', [user], { user, question, answers, correct, picked: null }, 20, game => triviaView(game, `**Time is up.** The answer was **${correct}**.`, { edit: true }));
    db.run('UPDATE wallets SET trivia_at = ? WHERE user_id = ?', now, user.id);
    await begin(g, interaction, triviaView(g));
  }
  const triviaView = (g, result, options) => view([`### Trivia\n${g.question}`,
    ui.row(g.answers.map((a, i) => ui.button(`game:${g.id}:${i}`, a, result === undefined ? Primary : a === g.correct ? Success : g.picked === i ? Danger : Secondary, result !== undefined))),
    result ?? `-# You have 20 seconds. A correct answer earns ${fmt(config.games.trivia)}.`], options);
  function triviaMove(g, move) {
    g.picked = Number(move);
    close(g);
    if (g.answers[g.picked] !== g.correct) return triviaView(g, `**Not quite.** The answer was **${g.correct}**.`, { edit: true });
    wallet.add(g.user.id, config.games.trivia);
    return triviaView(g, `**Correct!** You earned **${fmt(config.games.trivia)}**.\n-# Balance: ${fmt(wallet.get(g.user.id).balance)}`, { edit: true });
  }

  /* Games between two members. The opponent has to accept, and both put in the same bet. */
  const VERSUS = {
    rps: { title: 'Rock, Paper, Scissors', setup: () => ({ picks: {} }) },
    tictactoe: { title: 'Tic-Tac-Toe', setup: () => ({ board: Array(9).fill(null), turn: rand(2) }) },
    connect: { title: 'Connect Four', setup: () => ({ board: Array.from({ length: 6 }, () => Array(7).fill(null)), turn: rand(2) }) },
  };
  async function challenge(interaction, type) {
    checkChannel(interaction);
    const { user } = interaction, rival = interaction.options.getUser('opponent'), bet = interaction.options.getInteger('bet') ?? 0;
    if (rival.id === user.id || rival.bot) throw new UserError('Invalid Opponent', 'Choose another member to play against.');
    if (bet) wallet.checkBet(bet);
    if (bet && wallet.get(rival.id).balance < bet) throw new UserError('Not Enough Funds', `${rival} does not have **${fmt(bet)}** to bet.`);
    if (playing.has(rival.id)) throw new UserError('Opponent Busy', `${rival} is in another game right now.`);
    const { title } = VERSUS[type];
    const g = open('challenge', [user], { versus: type, rival, bet, stakes: [] }, 90, game => { refund(game); return edit([`### ${title}\n${rival} did not answer the challenge from ${user}.`]); });
    try { if (bet) g.stakes.push({ id: wallet.stake(user.id, bet), user: user.id, amount: bet }); } catch (error) { close(g); throw error; }
    await begin(g, interaction, view([`### ${title}\n${user} challenges ${rival}${bet ? ` for **${fmt(bet)}**` : ''}!`,
      ui.row(ui.button(`game:${g.id}:accept`, 'Accept', Success), ui.button(`game:${g.id}:decline`, 'Decline', Danger))], { ping: { users: [rival.id] } }));
  }
  function answer(g, move, interaction) {
    const { user } = interaction, { title, setup } = VERSUS[g.versus];
    if (move === 'decline') {
      if (user.id !== g.rival.id && user.id !== g.players[0].id) throw new UserError('Not Your Game', 'This challenge is for someone else.');
      close(g); refund(g);
      return edit([`### ${title}\n${user.id === g.rival.id ? `${g.rival} declined the challenge.` : `${user} cancelled the challenge.`}`]);
    }
    if (user.id !== g.rival.id) throw new UserError('Not Your Game', 'Only the person who was challenged can accept.');
    if (playing.has(user.id)) throw new UserError('Game in Progress', 'Finish your current game first.');
    if (g.bet) g.stakes.push({ id: wallet.stake(user.id, g.bet), user: user.id, amount: g.bet });
    close(g);
    const match = open(g.versus, [g.players[0], g.rival], { bet: g.bet, stakes: g.stakes, title, ...setup() }, 120, versusIdle);
    touch(match, interaction);
    return versusView(match);
  }
  /* winner is 0 or 1, or null for a draw */
  function versusEnd(g, winner, text) {
    close(g);
    if (winner === null) refund(g);
    else for (const s of g.stakes) wallet.settle(s.id, s.user, s.user === g.players[winner].id ? g.bet * 2 : 0, s.user === g.players[winner].id);
    g.result = `**${text}**${g.bet ? winner === null ? ' Both bets were returned.' : ` ${g.players[winner]} wins **${fmt(g.bet * 2)}**.` : ''}`;
    return versusView(g);
  }
  function versusIdle(g) {
    if (g.type === 'rps') {
      const picked = g.players.findIndex(p => g.picks[p.id]);
      return versusEnd(g, picked < 0 ? null : picked, picked < 0 ? 'Nobody picked in time.' : `${nameOf(g.players[1 - picked])} did not pick in time.`);
    }
    return versusEnd(g, 1 - g.turn, `${nameOf(g.players[g.turn])} ran out of time.`);
  }
  const RPS = ['rock', 'paper', 'scissors'], title = s => s[0].toUpperCase() + s.slice(1);
  const beats = (a, b) => (3 + RPS.indexOf(a) - RPS.indexOf(b)) % 3; // 0 draw, 1 a wins, 2 b wins
  function versusView(g) {
    const [a, b] = g.players, done = g.result !== undefined, turn = `It is ${g.players[g.turn]}'s turn.`;
    const pot = g.bet ? `-# Winner takes ${fmt(g.bet * 2)}` : null;
    if (g.type === 'rps') {
      const line = p => `> ${p}: ${done ? `**${title(g.picks[p.id] ?? 'no pick')}**` : g.picks[p.id] ? 'Locked in' : 'Choosing'}`;
      return edit([`### Rock, Paper, Scissors${done ? ', Shoot!' : ''}\n${line(a)}\n${line(b)}`, done ? g.result : ui.row(RPS.map(r => ui.button(`game:${g.id}:${r}`, title(r), Primary))), !done && pot]);
    }
    if (g.type === 'tictactoe') {
      return edit([`### Tic-Tac-Toe\n${a} is **X** and ${b} is **O**\n${done ? g.result : turn}`,
        ...[0, 1, 2].map(r => ui.row([0, 1, 2].map(c => { const v = g.board[r * 3 + c]; return ui.button(`game:${g.id}:${r * 3 + c}`, v === null ? '·' : 'XO'[v], v === null ? Secondary : v ? Danger : Primary, done || v !== null); }))), !done && pot]);
    }
    const full = c => g.board[0][c] !== null;
    return edit([`### Connect Four\n${a} is **●** and ${b} is **○**\n${done ? g.result : turn}`,
      box(`${g.board.map(r => `| ${r.map(v => (v === null ? '·' : '●○'[v])).join(' ')} |`).join('\n')}\n+---------------+\n  1 2 3 4 5 6 7`),
      !done && ui.row([0, 1, 2, 3].map(c => ui.button(`game:${g.id}:${c}`, `${c + 1}`, Primary, full(c)))), !done && ui.row([4, 5, 6].map(c => ui.button(`game:${g.id}:${c}`, `${c + 1}`, Primary, full(c)))), !done && pot]);
  }
  const LINES = [[0, 1, 2], [3, 4, 5], [6, 7, 8], [0, 3, 6], [1, 4, 7], [2, 5, 8], [0, 4, 8], [2, 4, 6]];
  function fourInRow(board, r, c) {
    const v = board[r][c];
    return [[0, 1], [1, 0], [1, 1], [1, -1]].some(([dr, dc]) => {
      let n = 1;
      for (const d of [1, -1]) for (let y = r + dr * d, x = c + dc * d; board[y]?.[x] === v; y += dr * d, x += dc * d) n++;
      return n >= 4;
    });
  }
  function versusMove(g, move, { user }) {
    const me = g.players.findIndex(p => p.id === user.id);
    if (g.type === 'rps') {
      if (g.picks[user.id]) throw new UserError('Already Locked In', 'You have already picked. Wait for your opponent.');
      g.picks[user.id] = move;
      const [x, y] = g.players.map(p => g.picks[p.id]);
      if (!x || !y) return versusView(g);
      const r = beats(x, y);
      return versusEnd(g, r ? r - 1 : null, r ? `${title(r === 1 ? x : y)} beats ${r === 1 ? y : x}.` : 'It is a draw.');
    }
    if (me !== g.turn) throw new UserError('Not Your Turn', 'Wait for your opponent to move.');
    const spot = Number(move);
    if (g.type === 'tictactoe') {
      if (g.board[spot] !== null) throw new UserError('Spot Taken', 'Choose an empty square.');
      g.board[spot] = me;
      if (LINES.some(l => l.every(i => g.board[i] === me))) return versusEnd(g, me, `${nameOf(user)} got three in a row!`);
      if (g.board.every(v => v !== null)) return versusEnd(g, null, 'It is a draw.');
    } else {
      const row = g.board.findLastIndex(r => r[spot] === null);
      if (row < 0) throw new UserError('Column Full', 'Choose another column.');
      g.board[row][spot] = me;
      if (fourInRow(g.board, row, spot)) return versusEnd(g, me, `${nameOf(user)} connected four!`);
      if (g.board[0].every(v => v !== null)) return versusEnd(g, null, 'The board is full. It is a draw.');
    }
    g.turn = 1 - g.turn;
    return versusView(g);
  }

  /* Rock, paper, scissors against the bot when no opponent is chosen */
  async function rps(interaction) {
    if (interaction.options.getUser('opponent')) return challenge(interaction, 'rps');
    const g = solo(interaction, 'rpsbot', interaction.options.getInteger('bet') ?? 0, {}, game => { refund(game); return edit(['### Rock, Paper, Scissors\nYou did not pick in time, so the game was cancelled.']); });
    await begin(g, interaction, view(['### Rock, Paper, Scissors\nMake your pick!', ui.row(RPS.map(r => ui.button(`game:${g.id}:${r}`, title(r), Primary))), g.bet ? `-# Bet: ${fmt(g.bet)}` : null]));
  }
  function rpsBotMove(g, move) {
    const mine = RPS[rand(3)], r = beats(move, mine);
    close(g);
    return edit([`### Rock, Paper, Scissors, Shoot!\n> You: **${title(move)}**\n> Bot: **${title(mine)}**`, `**${['It is a draw.', 'You win!', 'The bot wins.'][r]}**${g.bet ? ` ${payOut(g, g.bet * [1, 2, 0][r])}` : ''}`]);
  }

  const MOVES = { blackjack: blackjackMove, higher: higherMove, mines: minesMove, trivia: triviaMove, rpsbot: rpsBotMove, challenge: answer, rps: versusMove, tictactoe: versusMove, connect: versusMove };
  async function onButton(interaction, id, move) {
    const game = games.get(id)?.type === 'challenge' ? games.get(id) : find(id, interaction);
    const payload = MOVES[game.type](game, move, interaction);
    if (games.has(game.id)) touch(game, interaction);
    await interaction.update(payload);
  }

  const bet = required => o => o.setName('bet').setDescription('How much to bet').setRequired(required).setMinValue(config.games.minBet).setMaxValue(config.games.maxBet);
  const opponent = required => o => o.setName('opponent').setDescription(required ? 'Who to play against' : 'Who to play against (the bot if empty)').setRequired(required);
  const command = (name, text, execute, build) => ({ data: build(new SlashCommandBuilder().setName(name).setDescription(text)), execute });
  return {
    handTotal, minesMultiplier, fourInRow, REEL, games, QUESTIONS,
    commands: [
      command('blackjack', 'Get closer to 21 than the dealer', blackjack, c => c.addIntegerOption(bet(true))),
      command('higher-lower', 'Guess the next card and build your multiplier', higherLower, c => c.addIntegerOption(bet(true))),
      command('mines', 'Clear tiles and cash out before you hit a mine', mines, c => c.addIntegerOption(bet(true)).addIntegerOption(o => o.setName('mines').setDescription('How many mines (4 if empty)').setMinValue(1).setMaxValue(15))),
      command('slots', 'Spin three reels', slots, c => c.addIntegerOption(bet(true))),
      command('roulette', 'Bet on the wheel', roulette, c => c.addIntegerOption(bet(true))
        .addStringOption(o => o.setName('space').setDescription('What to bet on').setRequired(true).addChoices(...Object.entries(SPACES).map(([value, [name]]) => ({ name: `${name} (x2)`, value })), { name: 'One number (x36)', value: 'number' }))
        .addIntegerOption(o => o.setName('number').setDescription('Only when betting on one number').setMinValue(0).setMaxValue(36))),
      command('dice', 'Roll two dice against the dealer', dice, c => c.addIntegerOption(bet(true))),
      command('coinflip', 'Call heads or tails', coinflip, c => c.addIntegerOption(bet(true)).addStringOption(o => o.setName('side').setDescription('Your call').setRequired(true).addChoices({ name: 'Heads', value: 'heads' }, { name: 'Tails', value: 'tails' }))),
      command('trivia', 'Answer a question to earn a reward', trivia, c => c),
      command('rps', 'Rock, paper, scissors, shoot', rps, c => c.addUserOption(opponent(false)).addIntegerOption(bet(false))),
      command('tictactoe', 'Challenge someone to tic-tac-toe', i => challenge(i, 'tictactoe'), c => c.addUserOption(opponent(true)).addIntegerOption(bet(false))),
      command('connect-four', 'Challenge someone to connect four', i => challenge(i, 'connect'), c => c.addUserOption(opponent(true)).addIntegerOption(bet(false))),
    ],
    components: { game: onButton },
  };
})();

/* ====================================================================================================
 * GIVEAWAYS
 * ==================================================================================================== */
const giveaways = (() => {
  const crypto = require('node:crypto');
  const { SlashCommandBuilder } = require('discord.js');
  const { requireRoles, UserError, channelOf, memberOf, editStored, dm, parseDuration } = util;

  const PER_PAGE = 30;
  let client, checking = false;
  const redraws = new Map();
  const find = id => db.get('SELECT * FROM giveaways WHERE id = ?', Number(id));
  const count = id => db.get('SELECT COUNT(*) AS n FROM entries WHERE giveaway_id = ?', id).n;
  const label = g => `GA-${String(g.id).padStart(3, '0')}`;
  const link = g => `https://discord.com/channels/${config.guildId}/${g.channel_id}/${g.message_id}`;
  const mentions = list => list.map(id => `<@${id}>`).join(' ');

  function giveawayPanel(g, { edit = false } = {}) {
    const active = g.status === 'active';
    const winners = JSON.parse(g.winner_ids);
    const total = count(g.id);
    const logo = ui.thumbnail();
    const intro = active ? g.description ? ui.quote(ui.cut(g.description, 700)) : '> Press the button below to enter. Good luck!'
      : g.status === 'cancelled' ? '> This giveaway was stopped and no winners were drawn.' : '> This giveaway has ended. Thank you to everyone who entered!';
    const bullet = (icon, name, value) => `- ${ui.icon(icon)}**${name}:** ${value}`;
    const { ping } = config.giveaways;
    const mention = ping === 'everyone' ? '@everyone' : ping ? `<@&${ping}>` : '';
    const payload = ui.panel({
      key: 'giveaway', edit, files: [logo.file].filter(Boolean),
      blocks: [
        ui.section(`# ${ui.icon('gift')}${ui.plain(g.prize, 150)}\n${intro}`, logo.url),
        ui.line,
        [
          bullet('gift', 'Prize', ui.plain(g.prize, 150)),
          bullet('trophy', 'Winners', active || !winners.length ? (active ? g.winners : 'None') : mentions(winners)),
          bullet('event', active ? 'Ends' : 'Ended', active ? `${ui.time(g.ends_at)} (${ui.time(g.ends_at, 'f')})` : ui.time(g.ends_at)),
          bullet('affiliations', 'Hosted By', `<@${g.host_id}>`),
          g.role_id && bullet('guidelines', 'Required Role', `<@&${g.role_id}>`),
        ].filter(Boolean).join('\n'),
        ui.line,
        `${active && mention ? `${mention} · ` : ''}**Giveaway ID:** ${ui.code(label(g))}`,
        ui.row(
          active && ui.withIcon(ui.button(`giveaway:enter:${g.id}`, 'Enter Giveaway', ui.ButtonStyle.Primary), 'giveaway'),
          g.status === 'ended' && total > winners.length && ui.button(`giveaway:reroll:${g.id}`, 'Reroll'),
          ui.stat('Entries', total)),
      ],
    });
    if (!edit && active) payload.allowedMentions = ping === 'everyone' ? { parse: ['everyone'] } : { parse: [], roles: ping ? [ping] : [] };
    return payload;
  }
  const redraw = id => { const g = find(id); return editStored(client, g.channel_id, g.message_id, giveawayPanel(g, { edit: true })); };
  /* Many people can enter within seconds, so the entry count is redrawn at most every four seconds. */
  function redrawSoon(id) {
    if (redraws.has(id)) return;
    redraws.set(id, setTimeout(() => { redraws.delete(id); redraw(id).catch(error => console.error('[giveaways]', error)); }, 4000));
  }

  async function run(interaction) {
    requireRoles(interaction.member, config.giveaways.roles);
    const { options } = interaction;
    const length = parseDuration(options.getString('duration'));
    if (!length || length < 60_000 || length > 90 * 86_400_000) throw new UserError('Invalid Duration', 'Use a time such as `30m`, `12h`, `3d` or `1d 12h`, from 1 minute up to 90 days.');
    await interaction.deferReply({ flags: 64 });
    const channel = await channelOf(client, config.giveaways.channel, 'GIVEAWAY_CHANNEL_ID');
    const now = Date.now();
    const { lastInsertRowid } = db.run('INSERT INTO giveaways (prize, description, winners, role_id, host_id, created_at, ends_at, channel_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      options.getString('prize').trim(), options.getString('description')?.trim() || null, options.getInteger('winners') ?? 1, options.getRole('required-role')?.id ?? null,
      (options.getUser('host') ?? interaction.user).id, now, now + length, channel.id);
    const id = Number(lastInsertRowid);
    try {
      const message = await channel.send(giveawayPanel(find(id)));
      db.run('UPDATE giveaways SET message_id = ? WHERE id = ?', message.id, id);
    } catch (error) { db.run('DELETE FROM giveaways WHERE id = ?', id); throw error; }
    await interaction.editReply(ui.notice('Giveaway Started', `${ui.code(label(find(id)))} is live in ${channel} and ends ${ui.time(now + length)}.`, { ephemeral: false }));
  }

  async function enter(interaction, id) {
    const g = find(id);
    if (!g || g.status !== 'active' || g.ends_at <= Date.now()) throw new UserError('Giveaway Ended', 'This giveaway is no longer accepting entries.');
    if (g.role_id && !interaction.member.roles.cache.has(g.role_id)) throw new UserError('Role Required', `You need the <@&${g.role_id}> role to enter this giveaway.`);
    const done = db.run('INSERT OR IGNORE INTO entries VALUES (?, ?, ?)', g.id, interaction.user.id, Date.now());
    if (!done.changes) {
      return interaction.reply(ui.panel({ ephemeral: true, blocks: ['### Already Entered\nYou are in this giveaway. Do you want to leave it?', ui.row(ui.button(`giveaway:leave:${g.id}`, 'Leave Giveaway', ui.ButtonStyle.Danger))] }));
    }
    redrawSoon(g.id);
    return interaction.reply(ui.notice('Entry Confirmed', `You have entered the giveaway for **${ui.plain(g.prize)}**. Good luck!`));
  }
  async function leave(interaction, id) {
    const g = find(id);
    if (g?.status !== 'active') throw new UserError('Giveaway Ended', 'This giveaway has already ended.');
    db.run('DELETE FROM entries WHERE giveaway_id = ? AND user_id = ?', g.id, interaction.user.id);
    redrawSoon(g.id);
    return interaction.update(ui.notice('Entry Removed', `You have left the giveaway for **${ui.plain(g.prize)}**.`, { ephemeral: false, edit: true }));
  }

  /* Draws at random from entrants who are still in the server and still have the required role. */
  async function draw(g, amount, excluded = []) {
    const pool = db.all('SELECT user_id FROM entries WHERE giveaway_id = ?', g.id).map(e => e.user_id).filter(id => !excluded.includes(id));
    const guild = await client.guilds.fetch(config.guildId);
    const picked = [];
    while (pool.length && picked.length < amount) {
      const [id] = pool.splice(crypto.randomInt(pool.length), 1);
      const member = await memberOf(guild, id);
      if (member && (!g.role_id || member.roles.cache.has(g.role_id))) picked.push(id);
    }
    return picked;
  }
  async function announce(g, winners, title) {
    const body = winners.length ? `Congratulations ${mentions(winners)}! You won **${ui.plain(g.prize)}**. ${config.giveaways.claimText}` : `Nobody who entered could win **${ui.plain(g.prize)}**.`;
    const payload = ui.notice(title, body, { ephemeral: false });
    payload.allowedMentions = { parse: [], users: winners };
    const channel = await client.channels.fetch(g.channel_id).catch(() => null);
    await channel?.send({ ...payload, reply: { messageReference: g.message_id, failIfNotExists: false } }).catch(error => console.warn(`[giveaways] Could not announce ${label(g)}: ${error.message}`));
    for (const id of winners) {
      const user = await client.users.fetch(id).catch(() => null);
      if (user) await dm(user, ui.notice('You Won a Giveaway', `You won **${ui.plain(g.prize)}** in ${config.serverName}! ${config.giveaways.claimText}\n[View the giveaway](${link(g)})`, { ephemeral: false }));
    }
  }
  async function finish(id, stoppedBy = null) {
    // Claiming the giveaway first means it can never be drawn twice.
    if (!db.run("UPDATE giveaways SET status = 'drawing', stopped_by = ? WHERE id = ? AND status = 'active'", stoppedBy, id).changes) return null;
    const g = find(id);
    let winners;
    try { winners = await draw(g, g.winners); } catch (error) { db.run("UPDATE giveaways SET status = 'active' WHERE id = ?", id); throw error; }
    db.run("UPDATE giveaways SET status = 'ended', winner_ids = ?, past_ids = ?, ends_at = MIN(ends_at, ?) WHERE id = ?", JSON.stringify(winners), JSON.stringify(winners), Date.now(), id);
    await redraw(id);
    await announce(g, winners, 'Giveaway Ended');
    return winners;
  }

  async function stop(interaction) {
    requireRoles(interaction.member, config.giveaways.roles);
    const g = choice(interaction);
    if (g.status !== 'active') throw new UserError('Already Ended', `${ui.code(label(g))} is not running.`);
    await interaction.deferReply({ flags: 64 });
    if (interaction.options.getString('action') === 'cancel') {
      db.run("UPDATE giveaways SET status = 'cancelled', stopped_by = ?, ends_at = ? WHERE id = ? AND status = 'active'", interaction.user.id, Date.now(), g.id);
      await redraw(g.id);
      return interaction.editReply(ui.notice('Giveaway Cancelled', `${ui.code(label(g))} was stopped without drawing winners.`, { ephemeral: false }));
    }
    const winners = await finish(g.id, interaction.user.id);
    return interaction.editReply(ui.notice('Giveaway Ended', winners?.length ? `Winners: ${mentions(winners)}` : 'There was nobody eligible to win.', { ephemeral: false }));
  }

  async function view(interaction) {
    const rows = db.all("SELECT * FROM giveaways WHERE status = 'active' ORDER BY ends_at LIMIT 10");
    const total = db.get("SELECT COUNT(*) AS n FROM giveaways WHERE status = 'active'").n;
    await interaction.reply(ui.panel({
      key: 'giveaway', ephemeral: true,
      blocks: [`# ${ui.icon('giveaway')}Current Giveaways`, ui.line,
        ...(rows.length ? rows.map(g => `**[${ui.plain(g.prize, 150)}](${link(g)})** ${ui.code(label(g))}\n${ui.quoteFields([['Ends', ui.time(g.ends_at)], ['Winners', g.winners], ['Entries', count(g.id)], ['Hosted By', `<@${g.host_id}>`]])}`) : ['> There are no giveaways running right now.']),
        total > rows.length && `-# And ${total - rows.length} more`],
    }));
  }

  function entriesPanel(g, page, edit) {
    const total = count(g.id), pages = Math.max(1, Math.ceil(total / PER_PAGE)), at = Math.min(Math.max(0, page), pages - 1);
    const rows = db.all('SELECT * FROM entries WHERE giveaway_id = ? ORDER BY entered_at LIMIT ? OFFSET ?', g.id, PER_PAGE, at * PER_PAGE);
    return ui.panel({
      key: 'giveaway', ephemeral: !edit, edit,
      blocks: [`# ${ui.icon('giveaway')}Giveaway Entries\n${ui.quoteFields([['Prize', ui.plain(g.prize, 150)], ['Giveaway ID', ui.code(label(g))], ['Status', g.status === 'active' ? `Ends ${ui.time(g.ends_at)}` : g.status === 'cancelled' ? 'Cancelled' : 'Ended'], ['Total Entries', total]])}`,
        ui.line, rows.length ? rows.map((e, i) => `${at * PER_PAGE + i + 1}. <@${e.user_id}> ${ui.time(e.entered_at)}`).join('\n') : '> Nobody has entered yet.',
        pages > 1 && ui.row(ui.button(`giveaway:page:${g.id}:${at - 1}:prev`, 'Previous', ui.ButtonStyle.Secondary, at === 0), ui.stat('Page', `${at + 1} of ${pages}`), ui.button(`giveaway:page:${g.id}:${at + 1}:next`, 'Next', ui.ButtonStyle.Secondary, at >= pages - 1))],
    });
  }
  async function entries(interaction) {
    requireRoles(interaction.member, config.giveaways.roles);
    await interaction.reply(entriesPanel(choice(interaction), 0, false));
  }

  async function reroll(interaction, id, chosen) {
    requireRoles(interaction.member, config.giveaways.roles);
    const g = find(id);
    const winners = JSON.parse(g?.winner_ids ?? '[]');
    if (g?.status !== 'ended') throw new UserError('Not Available', 'Only a giveaway that has ended can be rerolled.');
    if (winners.length > 1 && !chosen) {
      const options = [];
      for (const w of winners.slice(0, 25)) options.push({ label: ui.cut((await client.users.fetch(w).catch(() => null))?.username ?? w, 100), value: w });
      return interaction.reply(ui.panel({ ephemeral: true, blocks: ['### Reroll Giveaway\nChoose the winner to replace.', ui.row(ui.select(`giveaway:replace:${g.id}`, 'Select a winner', options))] }));
    }
    await interaction.deferReply({ flags: 64 });
    const old = chosen ?? winners[0];
    if (old && !winners.includes(old)) throw new UserError('Already Replaced', 'That winner has already been replaced.');
    const past = JSON.parse(g.past_ids);
    const [next] = await draw(g, 1, past);
    if (!next) throw new UserError('Nobody Left', 'There is nobody else eligible to win this giveaway.');
    if (find(id).past_ids !== g.past_ids) throw new UserError('Already Rerolled', 'Someone else has just rerolled this giveaway.');
    db.run('UPDATE giveaways SET winner_ids = ?, past_ids = ? WHERE id = ?', JSON.stringify([...winners.filter(w => w !== old), next]), JSON.stringify([...past, next]), g.id);
    await redraw(g.id);
    await announce(g, [next], 'Giveaway Rerolled');
    return interaction.editReply(ui.notice('Giveaway Rerolled', `<@${next}> is the new winner${old ? `, replacing <@${old}>` : ''}.`, { ephemeral: false }));
  }

  function choice(interaction) {
    const typed = interaction.options.getString('giveaway').trim();
    const g = /^(GA-)?\d{1,9}$/i.test(typed) ? find(typed.replace(/\D/g, '')) : null;
    if (!g) throw new UserError('Giveaway Not Found', 'Choose a giveaway from the list that appears as you type.');
    return g;
  }
  async function autocomplete(interaction) {
    const typed = interaction.options.getFocused().toLowerCase();
    const all = interaction.commandName === 'giveaway-entries' ? "status != 'drawing'" : "status = 'active'";
    await interaction.respond(db.all(`SELECT * FROM giveaways WHERE ${all} ORDER BY id DESC LIMIT 200`)
      .map(g => ({ name: ui.cut(`${label(g)} ${g.prize}${g.status === 'active' ? '' : ' (ended)'}`, 100), value: label(g) }))
      .filter(o => o.name.toLowerCase().includes(typed)).slice(0, 25));
  }

  /* End times are stored, so giveaways that ran out while the bot was offline are drawn on start. */
  async function check() {
    if (checking) return;
    checking = true;
    try {
      for (const g of db.all("SELECT id FROM giveaways WHERE status = 'active' AND message_id IS NOT NULL AND ends_at <= ?", Date.now())) await finish(g.id).catch(error => console.error('[giveaways]', error));
    } finally { checking = false; }
  }

  const pick = o => o.setName('giveaway').setDescription('Which giveaway').setRequired(true).setAutocomplete(true);
  return {
    check,
    commands: [
      {
        data: new SlashCommandBuilder().setName('giveaway-run').setDescription('Start a giveaway')
          .addStringOption(o => o.setName('prize').setDescription('What the winners get').setRequired(true).setMaxLength(100))
          .addStringOption(o => o.setName('duration').setDescription('For example 12h, 3d or 1d 12h').setRequired(true).setMaxLength(30))
          .addIntegerOption(o => o.setName('winners').setDescription('How many winners (1 if empty)').setMinValue(1).setMaxValue(20))
          .addStringOption(o => o.setName('description').setDescription('Extra details or requirements').setMaxLength(700))
          .addRoleOption(o => o.setName('required-role').setDescription('Only members with this role can enter and win'))
          .addUserOption(o => o.setName('host').setDescription('Who is giving the prize (you if empty)')),
        execute: run,
      },
      { data: new SlashCommandBuilder().setName('giveaway-view').setDescription('View all current giveaways'), execute: view },
      {
        data: new SlashCommandBuilder().setName('giveaway-stop').setDescription('Stop a giveaway').addStringOption(pick)
          .addStringOption(o => o.setName('action').setDescription('What to do with it').setRequired(true).addChoices({ name: 'End now and draw winners', value: 'draw' }, { name: 'Cancel without winners', value: 'cancel' })),
        execute: stop, autocomplete,
      },
      { data: new SlashCommandBuilder().setName('giveaway-entries').setDescription('View who entered a giveaway').addStringOption(pick), execute: entries, autocomplete },
    ],
    components: {
      giveaway(interaction, action, id, page) {
        if (action === 'enter') return enter(interaction, id);
        if (action === 'leave') return leave(interaction, id);
        if (action === 'reroll') return reroll(interaction, id);
        if (action === 'replace') return reroll(interaction, id, interaction.values[0]);
        requireRoles(interaction.member, config.giveaways.roles);
        return interaction.update(entriesPanel(find(id), Number(page), true));
      },
    },
    ready(c) {
      client = c;
      db.run("UPDATE giveaways SET status = 'active' WHERE status = 'drawing'");
      check();
      setInterval(check, 5000).unref();
    },
  };
})();

/* ====================================================================================================
 * STAFF FEEDBACK
 * ==================================================================================================== */
const feedback = (() => {
  const { SlashCommandBuilder } = require('discord.js');
  const { hasRole, UserError, channelOf, memberOf } = util;

  async function execute(interaction) {
    const { user, guild, options } = interaction;
    const staff = options.getUser('staff-member');
    if (staff.id === user.id) throw new UserError('Invalid Member', 'You cannot leave feedback for yourself.');
    if (staff.bot) throw new UserError('Invalid Member', 'You cannot leave feedback for a bot.');
    await interaction.deferReply({ flags: 64 });
    const channel = await channelOf(interaction.client, config.feedback.channel, 'STAFF_FEEDBACK_CHANNEL_ID');
    const member = await memberOf(guild, staff.id);
    if (!member) throw new UserError('Member Not Found', 'That user is not in the server.');
    if (config.feedback.staffRoles.length && !hasRole(member, config.feedback.staffRoles)) throw new UserError('Not a Staff Member', `${staff} is not on the staff team.`);
    const last = db.get('SELECT created_at FROM feedback WHERE staff_id = ? AND reviewer_id = ? ORDER BY id DESC LIMIT 1', staff.id, user.id);
    const ready = (last?.created_at ?? 0) + config.feedback.cooldownHours * 3_600_000;
    if (ready > Date.now()) throw new UserError('Please Wait', `You can leave more feedback for ${staff} ${ui.time(ready)}.`);

    const rating = options.getInteger('rating');
    const reason = options.getString('feedback').trim();
    const { lastInsertRowid: id } = db.run('INSERT INTO feedback (staff_id, reviewer_id, rating, reason, created_at) VALUES (?, ?, ?, ?, ?)', staff.id, user.id, rating, reason, Date.now());
    const { average, total } = db.get('SELECT AVG(rating) AS average, COUNT(*) AS total FROM feedback WHERE staff_id = ?', staff.id);
    try {
      await channel.send(ui.panel({
        key: 'feedback', ping: { users: [staff.id] },
        blocks: [
          ui.section(`# ${ui.icon('affiliations')}Staff Feedback\n${ui.quoteFields([['Staff Member', `${staff}`], ['Rating', `**${rating}/10**`], ['Reviewed By', `${user}`]])}`, staff.displayAvatarURL({ extension: 'png', size: 256 })),
          ui.line,
          `**Feedback**\n${ui.quote(ui.plain(reason, 1000))}`,
          ui.row(ui.stat('Average', `${average.toFixed(1)}/10`), ui.stat('Total Reviews', total)),
          `-# Submitted ${ui.time(Date.now(), 'f')}`,
        ],
      }));
    } catch (error) { db.run('DELETE FROM feedback WHERE id = ?', id); throw error; }
    await interaction.editReply(ui.notice('Feedback Sent', `Thank you! Your feedback for ${staff} was posted in ${channel}.`, { ephemeral: false }));
  }

  return {
    commands: [{
      data: new SlashCommandBuilder().setName('staff-feedback').setDescription('Leave feedback for a staff member')
        .addUserOption(o => o.setName('staff-member').setDescription('Who helped you').setRequired(true))
        .addIntegerOption(o => o.setName('rating').setDescription('From 1 to 10').setRequired(true).setMinValue(1).setMaxValue(10))
        .addStringOption(o => o.setName('feedback').setDescription('What went well, or what could be better').setRequired(true).setMaxLength(800)),
      execute,
    }],
  };
})();

/* ====================================================================================================
 * COUNTING
 * ==================================================================================================== */
const counting = (() => {
  const { SlashCommandBuilder } = require('discord.js');
  const { requireRoles, UserError, channelOf } = util;

  const state = () => db.kvGet('count') ?? { current: 0, record: 0, lastUser: null, lastMessage: null };
  const score = (userId, column) => db.run(`INSERT INTO counters (user_id, ${column}) VALUES (?, 1) ON CONFLICT(user_id) DO UPDATE SET ${column} = ${column} + 1`, userId);
  const react = (message, emoji) => message.react(emoji).catch(() => {});
  const post = (channel, title, body) => channel.send(ui.notice(title, body, { ephemeral: false })).catch(error => console.warn(`[counting] ${error.message}`));

  /* Only messages that are a plain number count. Everything else in the channel is ignored. */
  async function onMessage(message) {
    if (message.channelId !== config.counting.channel || !/^\d{1,12}$/.test(message.content.trim())) return;
    const s = state(), userId = message.author.id, number = Number(message.content.trim()), next = s.current + 1;
    if (userId === s.lastUser) {
      react(message, config.counting.wrong);
      return post(message.channel, 'One at a Time', `${message.author}, let someone else count first. The next number is still **${next}**.`);
    }
    if (number === next) {
      db.kvSet('count', { current: next, record: Math.max(s.record, next), lastUser: userId, lastMessage: message.id });
      score(userId, 'correct');
      if (config.counting.reward) wallet.add(userId, config.counting.reward);
      react(message, config.counting.right);
      if (next % 100 === 0) await post(message.channel, `${next.toLocaleString('en-US')} Reached`, `Great counting! ${message.author} got us there.`);
      return;
    }
    react(message, config.counting.wrong);
    if (s.current === 0) return;
    score(userId, 'wrong');
    if (!config.counting.reset) return post(message.channel, 'Wrong Number', `${message.author}, the next number is **${next}**.`);
    db.kvSet('count', { ...s, current: 0, lastUser: null, lastMessage: null });
    return post(message.channel, 'Count Ruined', `${message.author} said **${number}** instead of **${next}**, so we are back to the start. The next number is **1**.\n-# Best count: ${s.record.toLocaleString('en-US')}`);
  }
  /* Deleting or editing the latest number would leave everyone guessing, so the bot says where the count is. */
  async function onChange(message, content) {
    const s = state();
    if (message.id !== s.lastMessage || (content !== undefined && content.trim() === String(s.current))) return;
    db.kvSet('count', { ...s, lastMessage: null });
    await post(message.channel, 'Number Removed', `<@${s.lastUser}> changed or deleted their message. The count is **${s.current}**, so the next number is **${s.current + 1}**.`);
  }

  async function setCount(interaction) {
    requireRoles(interaction.member, config.shrRoles);
    const amount = interaction.options.getInteger('number');
    await interaction.deferReply({ flags: 64 });
    const channel = await channelOf(interaction.client, config.counting.channel, 'COUNTING_CHANNEL_ID');
    const s = state();
    db.kvSet('count', { current: amount, record: Math.max(s.record, amount), lastUser: null, lastMessage: null });
    await post(channel, 'Count Updated', `${interaction.user} set the count to **${amount}**. The next number is **${amount + 1}**.`);
    await interaction.editReply(ui.notice('Count Updated', `The count in ${channel} is now **${amount}**.`, { ephemeral: false }));
  }
  async function info(interaction) {
    if (!config.counting.channel) throw new UserError('Channel Not Configured', 'Set `COUNTING_CHANNEL_ID` in the .env file and restart the bot.');
    const s = state();
    const mine = db.get('SELECT * FROM counters WHERE user_id = ?', interaction.user.id) ?? { correct: 0, wrong: 0 };
    await interaction.reply(ui.panel({
      blocks: [`### Counting\n${ui.quoteFields([['Channel', `<#${config.counting.channel}>`], ['Your Correct Counts', mine.correct], ['Your Mistakes', mine.wrong]])}`,
        ui.row(ui.stat('Current', s.current), ui.stat('Next', s.current + 1), ui.stat('Best', s.record))],
    }));
  }

  return {
    onMessage, onChange,
    commands: [
      { data: new SlashCommandBuilder().setName('count').setDescription('View the current count and your counting stats'), execute: info },
      { data: new SlashCommandBuilder().setName('set-count').setDescription('Set the count (SHR only)').addIntegerOption(o => o.setName('number').setDescription('The number we are on').setRequired(true).setMinValue(0).setMaxValue(1_000_000_000)), execute: setCount },
    ],
  };
})();

/* ====================================================================================================
 * JOIN ROLES
 * ==================================================================================================== */
const join = (() => {
  const { ActionRowBuilder } = require('discord.js');

  /* A plain text message with a link to the verification channel and the member count. */
  function welcomeMessage(member) {
    const { verifyChannel, message } = config.welcome;
    const total = member.guild.memberCount.toLocaleString('en-US');
    const values = { user: `<@${member.id}>`, server: config.serverName, count: total };
    const row = new ActionRowBuilder();
    if (verifyChannel) row.addComponents(ui.linkButton(`https://discord.com/channels/${config.guildId}/${verifyChannel}`, 'Verify'));
    row.addComponents(ui.stat('Members', total));
    return {
      content: ui.cut(message.replace(/\{(user|server|count)\}/g, (_, key) => values[key]), 2000),
      components: [row], allowedMentions: { parse: [], users: [member.id] },
    };
  }
  async function welcome(member) {
    if (!config.welcome.channel) return;
    const channel = await member.client.channels.fetch(config.welcome.channel);
    await channel.send(welcomeMessage(member));
  }

  /* Welcomes new members and gives them the roles from JOIN_ROLE_IDS. Bots are skipped. */
  async function onJoin(member) {
    if (member.guild.id !== config.guildId || member.user.bot) return;
    await welcome(member).catch(error => console.warn(`[welcome] Could not welcome ${member.user.username}: ${error.message}`));
    for (const id of config.joinRoles) {
      await member.roles.add(id, 'Joined the server')
        .catch(error => console.warn(`[join] Could not give role ${id} to ${member.user.username}: ${error.message}`));
    }
  }
  /* Warns at startup about roles that could never be given, instead of failing when someone joins. */
  async function ready(client) {
    const { channel, verifyChannel } = config.welcome;
    for (const [name, id] of [['WELCOME_CHANNEL_ID', channel], ['VERIFICATION_CHANNEL_ID', verifyChannel]]) {
      if (channel && id && !await client.channels.fetch(id).catch(() => null)) console.warn(`[welcome] The bot cannot see the channel in ${name}.`);
    }
    if (channel && !verifyChannel) console.warn('[welcome] VERIFICATION_CHANNEL_ID is empty, so the Verify button is left out.');
    if (!config.joinRoles.length) return;
    const guild = await client.guilds.fetch(config.guildId);
    const me = await guild.members.fetchMe();
    if (!me.permissions.has('ManageRoles')) console.warn('[join] The bot needs the Manage Roles permission to give join roles.');
    for (const id of config.joinRoles) {
      const role = guild.roles.cache.get(id);
      if (!role) console.warn(`[join] JOIN_ROLE_IDS has a role that does not exist: ${id}`);
      else if (role.managed || me.roles.highest.comparePositionTo(role) <= 0) console.warn(`[join] The bot cannot give "${role.name}". Move the bot's role above it in Server Settings.`);
    }
  }
  return { onJoin, commands: [], ready: client => ready(client).catch(error => console.warn(`[join] ${error.message}`)) };
})();

/* ====================================================================================================
 * START
 * ==================================================================================================== */
const { Client, Events, GatewayIntentBits, Options, Partials } = require('discord.js');
const { UserError } = util;

const features = [economy, games, giveaways, feedback, counting, join];
const commands = new Map(features.flatMap(f => f.commands).map(c => [c.data.name, c]));
const components = Object.assign({}, ...features.map(f => f.components ?? {}));

function explain(error) {
  if (error instanceof UserError) return [error.title, error.message];
  console.error(error);
  if (error?.code === 50013 || error?.code === 50001) return ['Bot Permission Missing', 'The bot does not have the Discord permissions it needs for this. Check its role and channel access.'];
  return ['Something Went Wrong', 'That could not be completed. Please try again.'];
}

async function onInteraction(interaction) {
  if (interaction.guildId !== config.guildId) return;
  try {
    if (interaction.isAutocomplete()) return await commands.get(interaction.commandName)?.autocomplete?.(interaction);
    if (interaction.isChatInputCommand()) return await commands.get(interaction.commandName)?.execute(interaction);
    if (interaction.isMessageComponent() || interaction.isModalSubmit()) {
      const [group, ...args] = interaction.customId.split(':');
      return await components[group]?.(interaction, ...args);
    }
  } catch (error) {
    if (interaction.isAutocomplete()) return interaction.respond([]).catch(() => {});
    const [title, body] = explain(error);
    // A deferred command is answered in place. A deferred button gets a separate private reply.
    const send = interaction.deferred && !interaction.replied && !(interaction.isMessageComponent() && !interaction.ephemeral)
      ? interaction.editReply(ui.notice(title, body, { ephemeral: false }))
      : interaction.deferred || interaction.replied ? interaction.followUp(ui.notice(title, body)) : interaction.reply(ui.notice(title, body));
    await send.catch(e => console.error('[bot] Could not report an error:', e.message));
  }
}

const safely = work => Promise.resolve().then(work).catch(error => console.error('[counting]', error));
const onMessage = message => (message.author?.bot || message.webhookId || message.guildId !== config.guildId ? undefined : safely(() => counting.onMessage(message)));

/* Lists settings that are still empty, so nothing fails silently. */
function missingSettings() {
  return Object.entries({
    HR_ROLE_IDS: config.hrRoles, SHR_ROLE_IDS: config.shrRoles, GIVEAWAY_CHANNEL_ID: config.giveaways.channel, GIVEAWAY_ROLE_IDS: config.giveaways.roles,
    STAFF_FEEDBACK_CHANNEL_ID: config.feedback.channel, STAFF_ROLE_IDS: config.feedback.staffRoles, COUNTING_CHANNEL_ID: config.counting.channel,
  }).filter(([, value]) => !value || value.length === 0).map(([key]) => key);
}

async function onReady(client) {
  ui.useClient(client);
  const guild = await client.guilds.fetch(config.guildId).catch(() => null);
  if (!guild) { console.error('[bot] The bot is not in the server set as GUILD_ID. Invite it, then restart.'); process.exit(1); }
  await guild.commands.set([...commands.values()].map(c => c.data.toJSON()));
  for (const feature of features) feature.ready?.(client);
  console.log(`[bot] ${client.user.tag} is online in ${guild.name} with ${commands.size} commands.`);
  const missing = missingSettings();
  if (missing.length) console.warn(`[setup] These settings are still empty in .env:\n  - ${missing.join('\n  - ')}`);
  const lost = Object.entries(config.icons).filter(([name, value]) => value && !ui.icon(name)).map(([name]) => name);
  if (lost.length) console.warn(`[setup] The bot cannot see these icons, so they are left out: ${lost.join(', ')}. It has to be in the server that owns them.`);
}

function createClient() {
  const client = new Client({
    // Server Members Intent is only asked for when welcomes or join roles are used, since Discord refuses the login if it is off.
    intents: [...(config.joinRoles.length || config.welcome.channel ? [GatewayIntentBits.GuildMembers] : []), GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.GuildExpressions],
    partials: [Partials.Channel, Partials.Message],
    allowedMentions: { parse: [] },
    makeCache: Options.cacheWithLimits({ ...Options.DefaultMakeCacheSettings, MessageManager: 50 }),
  });
  client.once(Events.ClientReady, c => onReady(c).catch(error => { console.error('[bot] Startup failed:', error); process.exit(1); }));
  client.on(Events.InteractionCreate, onInteraction);
  client.on(Events.MessageCreate, onMessage);
  client.on(Events.GuildMemberAdd, member => join.onJoin(member).catch(error => console.error('[join]', error)));
  client.on(Events.MessageDelete, message => safely(() => counting.onChange(message)));
  client.on(Events.MessageUpdate, (_, message) => typeof message.content === 'string' && safely(() => counting.onChange(message, message.content ?? undefined)));
  client.on(Events.Error, error => console.error('[bot]', error));
  return client;
}

module.exports = { onInteraction, onMessage, onReady, db, wallet, economy, games, giveaways, counting, join };

if (require.main === module) {
  process.on('unhandledRejection', error => console.error('[bot] Unhandled error:', error));
  if (!config.token || !config.guildId) {
    console.error('[setup] Fill in DISCORD_TOKEN and GUILD_ID in the .env file.');
    process.exit(1);
  }
  createClient().login(config.token).catch(error => {
    console.error(/disallowed intents/i.test(error.message)
      ? '[setup] Turn on "Message Content Intent" and "Server Members Intent" in the Discord Developer Portal under Bot, then restart.'
      : `[bot] Could not log in: ${error.message}`);
    process.exit(1);
  });
}

/* ====================================================================================================
 * BUILT-IN BANNERS AND LOGO (image data, nothing to edit here; change banners in .env)
 * ==================================================================================================== */
function images() { return IMAGES; }
var IMAGES = {
  'feedback': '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',
  'footer': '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',
  'games': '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',
  'giveaway': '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',
  'logo': 'UklGRiBHAABXRUJQVlA4WAoAAAAQAAAAKwEAKwEAQUxQSARFAAABDMltJEmS5DT9ta7Mrp7Z4x0RE7B/ez/u8F37WL7DRzbZ4IRtZXMyIcpumSjz2EZSdldS7Eo6qlClp+KhdJVz7NnTY7jEjro6bpseHmUbHbVoR5WlKFuoUN2KoZnzVrTxgW2sbBvbYW2bj9fmgbDaOOwpaFs059w6LMbM2lXb9GJLRe6PhRsEsZvTxiUdRFHEpq3L4vRyaNotbehjbMlNbH3xzWTzxZF9KtNrZC+SL/Zmil6S9xPaNWTvTEFbUPZlVZ7FfhAR9t/br7aG7f95udHz+X7/ZzxxshOjm2mS2rYxSW3btpu6Tcps17WNNGvVtm3byMzvxfn7nD192YiYAH/Yti2bkv3ffp7Hdd0zw8AAEoKk0iDYxUPZLW2hhD5i+2Dno2IryiM2j/jYraBiYKKgoqTSYWAMCNIMMHNfx3nsf9wxNwi+758RMQHWaGtbNrV55vuIO1Kn7i7xSrzuGq/G3d09dW/j7q5EaVbjTlwoFoolhSGTQb73uq/z43uf5/0YGH52RcQE8Iv/f/H//18qIuL1c8J5EfH6lEJ2czc1fjIRh6wW1SHX/Mz7bh1wcJt2qt3VyMmd6trtDzvzrtN7BtchoKzP5+SG5247c+NuAW4NmtyBpoUHP/LxT5vJ91ZrpV4fP4vVX91/7rr9Qa7GSw4M2eB3T/zIzCn/QN12o+24ClYGkpz0py+klNp9f6+cANHR434jSa3kuhERvNUrcDjkG4YQNIDH77h6SvI3yglQ98JvSQYNwfhpZ0BQz+UouZ9UMgQ8u8dqcH4n1NTfUP3xQN2rfiBNjVTqzR6Rw05egIGrqARC8PzZgOx81DmhE9UZCeILfiY1kGTCX46D89j5O0G7r6gGCMFJ+wL+LyUpG1TmHYlipBhJqikD3aaSGkjSAic1Q+SwS4xQ+iQddEdgxfUe8heQububka+wFcciZADW5FTLvNpUA07z3WlqYGYgH4gh2FV64JoguqCSH7aAlErmLpKtY1RHNkTTtgPl0DFh/gXHdDVr2Mg2UipyU6mc+e4hlVmV286B89h1Oo/vvIZqaAl/ORauspgb1e0TVt7qsBmX3nbfGy+eMVzKhLHkdjByww0XHdYq0AIXvvjSnbdefPr+m604rpVqdyuLjE0/Cokxq/K3XhCHXabco2YctJyWBURnV4jbAZwXAKi93zkPfLRsE7POvWw5kasqRzPtoPmNRF/1xhC/YfEH9w7pVArAid8R+lrpMBD15tx2KIpE9P8isc4HZtkIczO8215OAEjnS17/Kc3MkCbL7xoHKBfnqH/vLpBiBEye9VEIVcbMyiXP/bMDACdue/W10h+IoN4eH2OXqqX23X2brQcP639dwtwW74N328ULgINvm1FJkpqoJuQvN+0B3MjXOf58ZKR0h4lnfUimVRMlyS1Trt8HgLjtolY6k8rkF11/xjlDB59z+eULof8LjNz/4ZDdyvsgrnBOgHrDpwSSqsFoSv563e6AGPm3IjKaw9g7VpNqtKBKsuqTwbUAcYWTpTOo6OG0cwbXE8ncI3f33nuRKHIzJQArXLqBTEI+WMKbIYVyAux5928kk2AkqeQf/24IiEOhIrs5aHrfOlJJ0oKS/OHmZoAUzPkdlYsiIf8cewjylJlHkbv33otEkbtJJZK5G/mauwC5oP3dv5CmlqMpz0dUGA80G72eVDXmrHigGSAO1VUGkasEaPtkoDGrqZKr72wIWD7OUVQmbwGX3rwX4ESAuRv5mrupOLkb1a0jFlp3l0NPvfDiF8aPf+GpMSNHbL3s2A4AcwPcgPrnTyMpZ2ghfSwkD0E8opxMjDmN7+8HxB75i6jdMuTuY6D7VFoWkiEhfx7u8DycrYNMNgSMP7sMEA/IXAAd45bf9qBTLrzkxfFvvDDuwZFX7rzOAsNbqTY3FVPdNv82p93w1Affhcyfv3jj8WsNBxQZeAHk2FcqQFHHwPKWsEzO49AvSTXmDnwaBRT9hlYoo3tkugkMOUhT8qMFcWUyFvqiL6iPgPnnbpIA8YCPAMZMPfmWl74Imb99/8mrTtp0UgtFR2Om3fPpWuY794fKqnSiqhrUzn7vii4AvABOAHS6/zeSlgVxz0riquFTOngRlSlf9cljw5YdhKqkKmOecaKsTXoMHzd5FS0PCLHpYsBXw/lacxmoNeSPt7UGnDg48UB7vcPvnEu3Q5KSdFVllWYk/vHxnSfu4bdH186/f+7psY+MGTP22Wvn/O+R1z/vCySDGgkOyZBVU0a0AiAOrk5jQM7+wpiz4iRIfoLRV0DQy76PH9mkXxQBGMYSS5NNOYj+O7+zeDMLKvKpmpD8BP+lMlt93B/AHnUBJwA63fhwACGFASwjybDh18fvvOPay/8wa9bjTz33/BND60D5ZfUB45fY/I5JvzNvq5Jc//IxHoh87UETnrvyhO7Dv6fVONQdPh9BuyeRaWghCWTfa+f2s0FjJ80/WjgLbIfI6OTbtNhlE34jGZJg1cCUU/eA5CPoR2VW89ieR59y1Wuvn1TmIqC4/9tbCJIp/nXiyNMO2LNuhfLKJLs3E/H1T3qm3HJBmirJL88uBhwOeItMlq9kzmBuqXe5BPssp6LcQUmmp92+fBvVTYMX2XQynUd1ZqsMGwzKVl37qFGzAkkN+ZEJ57WAT3KuwW8M2WDWDJLPtIcD6l40h6SGKbQm/+3o3ZBdZubx3m2fjJKZiwdwwFpzAUlTI78/txgO6P0j8xZvheTw2Pt3iuIQ5NbJV+/nAC5iB+6z0lpTMTJH4xdux7KZCAA55OZpaZJqeTHh/GawBMFYKvP+rgcAlF2+jAxqLLanfSABXsR7J2rZCdzZi8xoHAL5/SBBjD3eplouh80d4LN4tPyRSmkEVF9d0xEAxESsDDvl5sjIc+jaE7BMAE4EgNvv5lkkQ5Qw4Yy6shhHDw2Wy8EztRGj9OIfSQ2stmPCDwBx+IvLgYPeZ4GDkpOPAODuolkG5YRszpd8yYSFYXj+5HUd4MQ7pDUGLYvyEE0bL4ulkSSyOi8Aou4P/kzCBUw4wVxVFn9FZc5A+8MD/WaTGljgNzsD8tdyaPzgNqbTGiJsR0g1WDYyBPKZlvC4yOgMQzgaAkDwMBPmf9ePVksJ4rHDCnZdEYuRiXiH7F4A7DbkQcoTHoMDziAG5gwGf5Q8Oo0nNTCnQ1KE7QipU3HjbXXg/F8J7fZOKFbmqgs9MCixM8qp4hxa6duIQtuckwAUxSZylOWEFJ3ajcAMaOqa2D1xbP9KApykioDWT17ABQ7tCg/najzrnLHiWGClw/qJYMm+tAVINeMbPRXC24/986Jj99623zHdu3U/8cxLbn3ui5W0XKDkhx2A4ch1DOwNca21JxJFyeDS0gg7vDFlViQ5DF97hw2XW6CrsyIyptZY4xcuITizyEPwT0S9hcq+wIH/BlG8fPKzN51/xkm9evQ84bRzL7/jpTuf/SiEB9akVjVw/zkzN1xqmJOx5tFv5kdTrjsfOAZllFPFSToOUa5rF0+fcPsZE1tKhXNuj4mFTjy1Z2RE1hodz7534qyJ8xZTrrwIkauxwDnlcETXbUGm1LzUK4VqtoxeYdvfz9lniFQTtA8gVh5FlqXpCbd99Aerr+TLjdJFqI6Bx8G9/TW7Qe5zXaXSOpfTcdY1KwNISlXyHAsb7Oe6DmcxqFeORvv3SdH8l7dvPGL3LBJFnvhfDaRm5W4SQGW3Q899ZlYVSSZJsGrQlEu/2H6OqFO+73EsoqFpmtSPth4myizG/mOh/0035CLzHsMmG9mRG1B5MYqmU3XiF+i3konR0JFWkqz4+r9n7183AiDJIxe1K5I7lxjy4HOvTfjwmx/XMzOoi0jl4l3XG7RraFVdUlMcDVTJdU8eBpDME82kwtqe/X57ZACSmSeacwB6Pr8ZFA2CzcGxNGrNqjYjSWX+VtC9/sevP3jrzRceGnZwGXJLNZPWI2SVem17XTJuTgWJoogB/vQ7R53yzq4EpZbJH27aE4gqZLbITUVELx5KRbLIRVYXR0Dbk6ZARBHNuoyj1kXc8zxDYN4h4I0nnri0Z7v6HpkuljxqXeYusjYb9OqrQJTQwbSg3vjrJ3aJgK+G1kZW7z96wRXXWq+nZ721Vl50bH+n2tyUDzCRSiSqK4MmLL7aOj3Tpq635nLzNa7pkHXUbk+CVcSpq2h1aDWVeRuYeeHWb0/VdeKmmnMiyKzT6kvb7HbAYceecOR1lw/vv399YM1tbu3QMOi1gOs3B1Da8rhLH7zpsSlzK7LRP+WJG0/eaaNRKQEirhCunbrftMnuv791wisDJrt4zsSHrz5pl83eUQSg32TSyjUOGm4ZP6AU0qTrT3Y76OjjTzvxqEP22G7T966dukXcX8iJAKjRZfijX/y8mWJdt3zaPw/40a534yJc4sgZdMHH0ohDr3px3nrmdkSETXb6rUd1LQUgvjpekNKoLU7610yydkSEyb82a9wl+wKHTgAXhEtMsas7Lxly3XOzyitY/vrk8X86p1MRAPF/EScA6vf77+I0Mx3KB2af+aIZinH5ph/e/rLpRpKmiSJssnaEJLoXjzk8BsTn4z1Q69vnTgOwKoVt6m1HSDIk9adnB7T+2jiGZDVpPbOH8mG6K+c9clIdAOJ2PAkQHfP07ySpqsEoNgsqBUPRnn38IXd2AKoGY8EtkeTs61oA4rN5AdrfuQSwZHruoEqSFTfsffqgveSAqhrMWO6QlCR/fqw7ANnRHNQ891uSQYOx4PYQgP6ZgBTG7R4SI9c80h4QAE6AA5/dRIaCJW5BlTBtAUPRxoJbSAJpk09LwcmOJKNy7jzS1LgzVJihGpTc8ngrAAJ0fiFNamComoJloamR008DxJXGYd0HSQ3cKdoMaVNy1a2lHvXuqyDVuEN7WUAyBPKLXoCXQ87oy0MIgTt7VYoSZyNDmh+X4vQfSTXmdEmoUs+WnSFQH2uAqwStlLaeTgTDo6nlYNBgJAM5Eru/QKoxq6kG5jQ1Do8yL58I57abpFX+CGKZb5IH7n7tR5JqGVv/JMmgCTecjl4/MQSSNNVAkmuTDFOSiy49+e/DAFTYHR6ynQTv/TcRNLedDmFXArVPeH4zqTT7s/vJo75eR/LnQ3BpFRPSNDGSXP35PccMqDIzJdc8cXhpSr8hlj1uRhjfrQfZLhH+MYWK5kGZt2NpcARV1WCWsfFkAOj46BZaUL4EuGZ9H5nYBqNIVQ0kueqz209oDOBzhkD+eUcLwKdfEWTNgqpqCPZXCBehaIQl/L4jou0Q4eSNiG5LuaDkiqqcxVIeUhgIXNHUxR7o8jKZKIfAI/NZVgWS/POj245vBACCG5kokyf2AiTGJwdswEE18C8u5wZng5yxZLqVK7siyi3CgCoGOGTypuTS4X2q7K4QzDh/Ph5qC6c/Pe3TDz+btnBlFd0KU/mWE3gBTviOQX/f3UuEeDxJrvx45DFNAMCJRK7jpjT5eVdAnPNFDxBYInNb+YJpn0z65Kv5K7ftaGb62f0gd9n9Wx40FeSabldBUrm+B6KcBH2qGLAAZtxz1lyMRS6+sBamMoAQvHL0By+PYKiP333DUgAoadzle0deOxlAg3IQBPCC0juryEcgrsFk/vr+jUftDgBOxAHwbqJxw5UC8YDgaioJ8OLXru2z9+5FAFC32z/fZ1+5iM5fPvz7uaAAxJVpzMHTQMZM/ed9swFTo3LtYXgugu6bGUwQDx2z6VvSZm9ECH69siZwKxVC8PIho9N1BOCIoUQMLnrn9gEtkHWtLx553yJSk5/qwAEQoNtsbuns3OCHD28AAE7EIavgGPKLzoAH4F2LNR3DwJ0HbFCKTN/ujHve/3lrEljiCNN9XnrPqbNAAcHOKY05YS4o/Nqn0tu2Ou1pkmrKVZPxHDzarKAqw4ezlnKg3RqmyZW3lKDMH7otWAjkvAvrY/XxVA4ZWDg/hk79vPtO2rQWsna+YQbJSxEByOl3frgaE6DIRUpxd5jehAvAOSkw+fyytsg68mu/ffQNhrj6O4AVTjhR0PSGn8kQQljTNipDg4c2kWn+1ABA8ZHPbiJVubAhfLXkyuYwbVx7ymggijqmkfzjtro48Mm9anzHtJHTBxcDzR5hUQBMuvmMM5/3EHJIAbBw1GEAIiA64ukti2PEO2z/bjdyF+mdVT7pAaNaDPzog/8cBCACWpv8bRJASOGh43jy/PPumAGglfy0AVDn0vlkSPNTd+DYVtjzyUoGvhWlIgAdHt3GkOYHsbjqOJ5jJflcG3BTxB/ITfe1QLP/8nqMYUJO6S9w2GsewLxxR+245/nPLGbIOwRpU87bDUg5oOPVdaAY5Cw5PyKzWHIBXCSMPWIU4FNAg4seBKwwQ37hhHP3+/kp9y0kya/3AFA6dCaZ5g34j/6nMTq+pOQtiJwIsN9EspJ3Q6rhXMhKLj0FcIGzR9j2ZFug80q+hWNJfnQcEEXovoaz/nXyJmM+eezTAB5y3SEh+cvNTYGUIH8ndyd9FAN73VNOXAVLowEeOfTjY3s/Onsjy7sgBorOmEpWHYhpXHN3bRw0kTwZAngBBv/BytAbkpcx3wbjiw0hHjDW7bvpYCDlRvGXRo3W6/juwEWji9Fx4r0njk3psxcuBsssraZKrrq9MRBLXpjykZHaI2CvMRtJDZZaCxg8e2+gw2njJrZ1XgDf+0P+WNJ+A7ni+hjHfr2lCzwA77HXB7TyJs7nIYv+xcoRgAAgjblsfSAe8cxwSvzG650RXTiPV0Jqx0Da/DZAZukOCfnr5UUQl1cpzal102pSjUt3CPh2VwBlDQA4AdBz8iO42KrIZRcA/3yknnMAEEHuIl+G5OHsEZYfAe+QfUgT5uHRQadh971RdsNycn0LeAD7XGYss/SbkjOOBaRcDhsuINX417fI5Ol2yC0OOLAullGVnH8K6uyGLPAOAzewDyTBNPzrJ9siQr4OIBjOH/dEgztWklX6DkRQdnsFFstIU9qj9eAlkjHi0kA17iSVXH99CSSLQ9vr66LLGjOGhOmOyNNFOOTX8lKvBG58eChOSgkAjzfI5TfPAYUY4gVHzSXFMjTMC1vA+R3FA72XMwTLUMFDG8O5DJea9efE32kEOuzRNyIJIsa/PAOPMVa9tQMns8PufzAQZML9zRDfqVRjSVrI5iEDorrJQXYMQWoUqRyydl1sFywWXgN4AILzSRoz5atTKw0RXbdOQVXSch0Y2QUn0hhkcLA/mn9ECyygC4zULEM6zAkNIDuCoOmnDIE7fAezPNwMBF+pAwE8Wm3UwKzBlLWS0uAMXTquWuRyD5WZDg5Mhy5nYiygySt5xyQGzGMzcbOIHuGE37WHbL8IB/zAxFhguVnw7BM24ty/kJoL9wArZ7WBAM5/Ts2GtUmyVIiUEjk6yNfZLPZOX93AhIUdUF3CVf3qrKLh2GtqDwKiRzBheQ9E2yvCieuZsNAB7sH9exMEz7fP3UzNtmAuvU34836IIBiZhzgyeTqkpHw9Wm2gkVgcmr71BpWFDE/+RacrzE/a4Woqg+e+1Glk5u/7MJGLBlRW9EZUjODsNJXVjIzNuMM7bmJmbPgqJtgeB81iMNLM2nq+3QsmLN8P4nEkLY/bkjIULTiNgSQVf0pfHiCwoOJX62IQ3BWh5nwGihM/SCPEoa2/IdcYN2BgZX94ERHODRZYTeMam+PTH1GzwbedjwjujlE2llQav+tk1BMqf+8AQf3fGLKZmW/ByjWGSlLcnNadS7CgZvbKX8KumPFtRL4/A83xkY/2wH79XekEBJg97iIaMLDqFKL8IpwdQmA1xUUnEeCIXdNnZDdb9OYtCLC6i8OQDVSjD717Ec6FyqVNEWECNRtmc7xMzn+eEZj85pEvIXqrfB3L9vX2hb/9mhGtvrsQ4pc40KqHGAXcQSUDe9X/jaEaBIM9IYVqp292HFQz8Lt4OJWm3COl8xHNBvcqXsZA5asQwb6zqFbRFjMYekPF+OII1+UhDiqVYY/VNJpWW6QbED272036PPSeGOHt9EUZxMvQZVsB7JUNHZ6iMvA0nKhqDQhWtYcvTDutP5+goYWN++NKKhPem1rve93uwdw9cR+VZts6wUcoe4JcXh/jqD2i4hG4o8zyuAIrkaOnmTHw12k/Knp3Ldrf/mAdMFrpKoRZ3xLN1xUA8TJEJV9RA/s7jKY2QZzf0PlCWHrvFIKmyn/B/YuqHO9WSCchejBtNxycmDHhwxAIcHbF3AijCod4Khr/QcsWPNuGyjSCymBLV/3YQLiJnbProL0nEwlPn1pkI8bD1fqpIDYjFuy5yhL2RVR7kUWX5QzKd7246slWvR+RNc0S+EUUYwTTXFrf9a0zxdEseFScfMNAs7XNnIMTdD8PuN9y2U3CVjbxH5lmM4PzYuUxPJXBAekORM+r+DgiMMDSGQiC0yFuKrV6WOiFFAYyYR8UoQ9rAGeY8BZE1XPOoCJrzGqh8iCkMIJJZTek0jYEzcW1iHE1lVSOhAAQQDCeVZkeKp/DIIZsBNPw0gj5lkE5BT9ENDQz+jFkCPzjRJgZYHpPv42ZWR8RxhVE+TgkwliyL0QwEWGmnxU4YxqOhlTH2YGKrLHihS0klY9DIlxG3oLIp+usnpyEFNpvMWOw8nrOAfDe46z1lAEzr78RVbvFcy3UiaNKVa+cIdgRqeccTcSRlyCo5Est4Ih1TkYgzoOPcGFBAn+tC+9rL7E+EI99FtjBs2l7yXUM/LmB8+mMSZ+FMxY2H15jLc1sdVPnBRfxyyLxGDsP9yD4ASLnPqaSyhEQZHXo8A4IxG//ajXiVAxiHpdgpTEOSphwKoYQZF1nPrkPCuMPpwMesaZhM2wIvuvE48CE1hVFNJ4E8TiR/SAQ/BUFU0enI1CGyhcgqeT+ryCyyqFos4GmvB4CwRW2L7y4XyFKHV1m4P3wgoszgi0qdS4LBNhpJhHiR18n6pxh4DHxIkZN8FCEyuJsTQQ/bD3hguzBFrpuIWHvb4ZiRrzgCioZ+GsdOIfSHxiAoFz5GATCbbvgmFqsNWV5A+8/peag8lRIPoLLqMypfAF+r42c2/fqQBPOWb/HMa5xGQSSgbMjOI9Wm2gQbJ3adZgx5qoQ5n43ucZKWpY8lZ/gSqrGvDu0TEfQYdKKWxJkLdEM5U2ov4LfrQFOonM1Flsglf+DBzxeokLF+PuIFIHzi+Cc5l8JA8cdTLiiPtC5IhhJNTLY8vrO5fJur/XBSFOSZquaOuy1iXPD7jiIdUdKYtB/iYLghseppPJBCODwARXEv0f0ZcBhs5fDc214nJqRTucyS7rstg7X/bAwVhbjXBbxm3QZygT+ewoDzTa0BCY8VIqLZMGZDCQDezsBBIOpVNzx2elFxvS+8EiUa7jC+Hs9RLiHykwjlaPhAS8iAo/XqGRgpnIEYrTcwL6nWyUSnTUxRRPWnU9l4EkZgksysLdM7STMGHbtn8DBaTMqXxpNzUblg3gJdRFhGl4WMR553ZH9uM7cUOd2KpWPQ1AGOGmdfEUljeV14QCPlhvZ4bYVT0SkVQ6HAMUguIb8oRa8a/C7BbtgFKm0sK0LvEOmx3GmpDJ9881MbH4N79F0LcPWOLGqOp6qBLHTbnOY5soGcIBH6woaxLWplQIcOvF4l0rlWa0Ss2yBy1MnETUK+5VGdLwMz/XtQNBtxGfQyyyEjW2cB7wjreBIM5LKF+ABwLkPlGtWfcurjqKET2UkOlf3Z5sTwQmuYpq9ccoKKpUT4NH52mtvuLZWNJNK5bKeuIhpDoI4NPjdHm42xQHGrago/J/ixlOpL8EDgMNkCuyFn+zzNEgg6KYaWNEGk6i0DBp7lc7CdeeUxhg315yZrrS6DE4OQ9lSVvFmeMAhf49XqSQDz4BkCC7heSulYxHFgd8KXBIEI/gZAOfqLjfeIOiwiMqgR+KCTSS/90OoTPhtE8gD5Owi7xxKFnBznGTR+QpRRHAh6r7P0yAZEa7KQPwxpQMBj3Gs4mTBKQykZSjH4FpUdy1WmsUUbL/CDKKLWYN84iM8pPym2DtU16PdFjPSuK4JfIbHvg+10ujpdplxbdO8nKv95zvwgOAq8j8oQovvqIGf4xxWpZMjo2UWlFPrI4XnyTMhcMCcpRUphTHpO9zAC2uh5qPN4DI8ulTaYGa/GaUDeF//B4ZrIMXf29rlNJKBc7Fv7t+oJM5q0HnH+tjgmLPDAP2RwnH8uRU8qi24i0pS+Q48crfSIYgmegB8CgjuGYsI8K7ecj4JETRfRA08Et+RX+E8BuU3dSEO79nsYucAj8mX4aR01g9Bw+A/ka+LphOA2BvPBI/DKngAUriIvwyqyjBua/Q53BXh8Qoqy6YwMe2LIJWXHszvmmV0/W0hjMwOtX9hyHIRJJe31plmN6ByICSNNHx+BDhHh0sxnIlvhDQ/wXDyFL+Qac7fvcYmiDvDLjggVhmC0h0Q1GxhiZdcznTU5cebpEw4U2c3YRr8dpj3HAaSgX2LVtFIGn9vuOMcDLelc7sCF8oAno9TbWQXDGYgadzSDj6PdACi2dX5pTR1fXc9Bs5in5rqIaXrl0o/JixvjwlvNcFjH/WXyNM5PRuBZyOvFcIA9tp4NgwDnFPC8p3lFkjlnZjOkGVrR/gd5Vz4c7q/xk7GDWtrSVVGjk4+p5IM/Foccooxkxw9GFUdKQbj6juqiJga0nwZ//03PrNkS088wU/GwTMzcWJNWS7NQW1WqXM5RNuLBCCuwXLAAExjv9+ec5nlVbxCzWKH7SjG5bBX31QC5WvAuPvg5C04KDGSVN4CyeV8laAHT1cn2bT2n2KIuJ5hU9Om9TsngWfjFqbDVHTjIrK4rMYdORi5P3wOnDNcAeaLCVgOCMC4+lhFk6kMnIXbstB4DGRHuRG+MWoQO2xsA3dPa6cCRlNJGq0rfC5p9GRHD96GzwfaFiL5CfJ64EHjSJxBTcKRVBZycr8rh2CzSpzLQ98jABQOJcoj1rT0EeDgqmCBv7h/ZgvsvaOIv8P6HzIW/w0XNUXhhTq/MJAMXFIDLheejkU9+Agur0Rjif2iz/hdquwnvowem8003ICRt4geDdFIeREEuY23voZrHqmgvMC6JXiYalxXszdDttN3FHQP/uhnsVhUWlYCuMI5TmUgSeVYCPK09O75uNkn20Exzpk/lzb6bU3qZH5Ts8lyBobwZITl1/xUtrAV9eHyQOlGBNDXuwKeH+Bcw3JTVjXtRstQnruDiMqjLH73Rl19MbIMHoU3vGGaEXhGfrTSeQjwUIk3ruQLOP4uvLWpdepzKmnh6+4iWp5OZ0AcBUG+Udqn7qcwqxABwT+pZLv9mFV56Q5TupDbmvyDCSfhkhlwKLzxznkYcPhiHJZK3GGJsZrKD7eXQ8lC47+B5pt6p7MRgPEkSOEqT6QD7G8mYakMByaWEbi8DlzhAM7HUxjYcZ9ch5WmbCm3NulK3bZ33Q3vwG8HZ3cCQOF/Eumd/4Qa+NyZRMFE+GI82m2lhtPcxTdhT+SuhDcWDnRvUMb+y0xbXI2RWiiez0CSgX0h2wWCQ6vyO7o8y1jV8iDyXvyH4yDbQXYHqjsJzyDoz6D82u9RwfOQYgQDGdJ8yh2QcrdYdCvfhC+YMSeFOPDnVI6V8HQInqRmqD0Lv30geIxJ2wNo2Y4pTZ0faZ3a88fSAyvt8e1hdC/AXe5bLZNzJfONT6QHi+7ffrdS1d4FIPcTNYE/1IIr3BWpbkzj8D0mMp3FkBFYXg9u+3i3+0pt2CvXsWVij8bWH5+RD22PiL0RQPDuYJQBgks5t9Y603HBVdVQSp898m9TaXz7gfs/IGus2ttHPrvLt8qZmSJ4fsV3zebHeBaPNltoJBnYF7J9ILi0KtWPIdtxpam9jDy1/v9wKqs4enuIO+rEbIyszjUpPxrrqyDw1Lxk5LmYgdUO7IOCSlUHhSpj5r8/7TZtFZQFTqYzZCif2m7O1XpRLqRmO740ZUvJa1BWa6lVcdR2MEZ8gusOxjMBvqO4rQnyelA+gihqau2ss1ujps1btu3UeZ99D9h34FYaSVXVAuWLB+6/T5e9O3Vo07JZk0b169Ypq1GcSoFw1g2RwXy1b5WPpxwFDzLJCPyxJlwxAOrjwVzHlWcZbc4e8jiD8l5EBXM2CwFgYlksByDCqVQZ4+pGcAlS0++eePzp519Z/vuqtes3bqlKJxqUhbYkSVdVbavYsG7NqvJfl/+0dNG8ebNHYsakb3FG7JPaqTf9GTJo1hNSlKD5EoZsx5YpmDYBoxwD2Q5PUF3B5H4oDzOuRZnAr71Ddid9FzJ0jYWdXheC0iVEwZMQXwiPPTfSMhLeur0cGk2agak7ujSliwmDQfl84RyK5zO6xBUYeYqWZ4hwTcJHIdmc4Ld0orsvfaFo1Q2ZaU5KecEbqMam/AIOhXRwXzFkBH7iXFFNKggyh5am6HuCCLrGwxfKY580Xbc3US7GxEFEfeCZuSKMQAZQ1kQzk5DFtOCBJBOOQ+yuzkBleX24QiDCaGqGcX0zWCEeLdfYuX1K478hqFVOgiuUYDiVbscGWC7OmojnZmFo3NgCPkuEs01maTaSTHgX3CHCYP7zI4MdBF8QQX+GDAb2hRfUuZKCHUsCh09Q7vPCebyaLZi6FsrpUPOfjzxLQLVP4VyG4JQqM2Bzz5y//XXOHbNvuv61V15+8flnn3r0oTGjH7z9UwYa1z1w96j7R495+PH/Pfv8iy+98urrE957/4NJH378/lwGkqa8DiXPEBDce+Ba42mQgni02EDLUD643Q4zsr1hi7J4vJULnC5whXGo/StDl7gpiZwu4n+fGvUGhsoREACIcOhGBoCKo1POp1EZOB0Fr/UplaQph+GPCMx0f2xVuLdAQDSDmhE4J6VCBEfSmb7QU54XSpbVLJTgKDPWHZ48H3S/v52+ZMC4uRU8AI/WvzIQEBeklkmyeMmZigZnmRlLJLl9VpcpaL6cgWTgn7XWs7teb4ML+Q58YQSPZTOr7IIV04dRsHpZBE/kjCsbFW40NYv5co9E17d7p9ZPCFBOgAfgsfs8KgniodVbLfIUnJ3Nw6GwgkMrgpFUDkpPOsD08Bi9qgQup8EMGVReQVTMkFwOYdnyTC/Z0hG+IA5FcxkyjOubwXJxVj8PKVxJJXvDNByU1r4fAaE3vDcRI6dtiiJiZ2qGfZz2QiC2JdJFi2G5eHRJ03V3oiIiXE3lvpsPK8s+ORp7FUhwmNIyAr8RR65ieLOL8BCVoe+JFgnZSjdSAfT1/rgaTq0QcQ8T0iz5+Mg5NuJIKgwYgXJxqPUTo8sM/BorQPBoPh+MQGXZnMgEng4p0EgqM5WPQvKJdXgnI+yGg7MTFYDnhr2JqB2Zm0gllWem0xHiD7jI3WMC1YXYCy/AY3yuCM93lGdV8soRiAri4hkMOc4vnOTgZzIEe6FdAulfoS6FC3HVEObqLWSgWf/b3zbPFn9DSHkJbmGVmYPyc8CUXAr3qCzGfAtxbjSkEB77pc0yzOww+LzAYbffaMqdcTC6BzAQ/KfJRFGPFIJH57VmVP6cTkLBY47IXdCHUWO+GIcVULKQkbsFo5xiyCsl4+ELIbiRyixcWR8OJDNPa2YSeHTYxoQzm03gHIAAe+4EjNpChEuptBh4/8jpFm8NLMKj3VbcRYRd8QL2XE/nZuGlsUeIusBvPVwBnExjyKL8HBK5yNUsxlE0tWMxQPyzRlyFU9yjBXnXcA2N4tK0ExXfTcLyc0gtIGrUNxvLTdDV8jmoNBhXozrjykaFMHSuNMuS8L/I7OiaZ4meHS65/Jprr7360nM2WnnBicNbARjGKr7gKiaM7m8wEPxcpfBi4PE2lURsme6mCqvh+cHjTVTj8NloLL/TGaiPsFF5nNNK9AD46kXpUESt8kL0G/nX256bOVBRvGhg5pNXXnIXbmJY2RSZgssowPS/C75gzsVuaJbvYued2w6C4Vl4epWPDihsXUjE9AyB50IKN5Ka4aclsPLslGNgH0j11L6PqCMPrl3Beofqw9R/gbGBg9C3TyMH5z7LIsYl7+Cyey+5vXfIPCPLTGR13nvJ03uXHR7tttJAnJT2oveIQpxNiTq1CfCF8ng+l/loJCrPVjijvLkAxic7uMa4se4hlkhhm1LbjkUahY/5DAaT5ZObocNWumb/dso7FFhK6jW4mkrjks5N65XGKLjzEn9JBcfi9dJl4YJCjPkW4xrjumZwhXEomslQFzzVXB7jPf049yp8NcycQxG1gd/jIio9FteifH6NDhtCmj/WxJVUwLz+jpTpUzXqNGzW4ZAjTxow+IIrb7pv7EtvffjlrAU//1HJrNvW/Lrku2mffTDh+cfuvuGycwf1P/Hof3Rp3WS3WiWxR+bFGYgL05g3/oUKEP2nZBg4FFIYj5YbaXXiBoyyipUmEHWBs1NwaeQQ+f055Tt4pHDBqbWX7F30LVXtdsjnWWDwrL+/8NZHX86cv/SXlWu3csdOb/7z9x+XzJsx9YPxLz02kQYE00elFR9oQ/kh7kB1am/CF0ZwNI25E/HSYOkqVGfc0AI+SQ4TTu3sXohzt+Gjghnvt0cvjKPStKvruIVW09hCUNUkSVQ1ZFo2C5mqqkmiqiEEY2GDH7RYakAhzt9yxj8bwRXoKmqOYPMyeTohR+OJkASHUcd/8jgHInL9o3KGXtldgUuoDJxdhH9RWa9KVTXkq3kGsxCyqTEEzTNkWsiuqpqEbJXPSxHFOnvmGDgQUhCPV3OZzkJYmX5IZJS35DAx4Mi3QjiMf+SMtl/TKlqPCKb3vzEJRuUd8B/lAbQsLLRlKXgIqsq8zfSReFFb4YzyqcI4lCxmyBZM7IfKY2i3hZbrLfgMgT97AZlol9024tya0sNDoiEEM6teblsPcW0raKSFkCWxcuOf5T8vnTf9o9efeWz0nTdedcGpx3U/7j0aaXyye7djT7vomlvufvCJZ9/4eMaCZb+sXLu5inmHYCQZeEpRxkcW4rrAZaVwOXh03krLpnwDo7xCyTyGbIHL68ABDq3fJlW51PdjUB/4PUYwtwVVDZZXhAzBrBQuZBI0kAykhe8u2GWbjdZaumPLRvXq1CzyyL/GEgblJFTTF9eq26BJq727njBw6MUvGo0MJFUDlU8WJdaYSNTRQjdIDhGGMTDX9XiJ8HiZmo2mXeHhcM4fDIFJeBpjqYzyHZz31XtTZy5evmJDwuymGixbvbgVmKhGcvO0H2kMvTuS0UsURVEcx7FIjFeoypEu5SWO4yiKIhGHav6HSuPCOVUkmejP/VAhKN2JMsprEeXgMY6azYxHl0twRR7KKxF53EQmQUPgUMxnZBKOQgpwqbL6jfY68ISh1zz81vTVzAwaLJc7B6MzWTFrzMA2breXqPxkqFfcK/FRJN4hT3HPZlyHCHk6L1GcU6TId6cF3lmjaJ/znl2iJHvwYiydX/QuXDaH4nkMObiqMSpX12B5vA8neE23kaQtatSyks4oL4DAIe+4xYm3vDE/IUkNNcEzNdD3pbPaxAAEe1YYv56EkVWKa+/esksHQPA/JsqLESG1X6fm9WumPKor6M+Ey2I4AKX7X/Jy+UVFeTqaKhP4e10ok8e+Vcyp/BQqlUPZjwzZjGuaIsY/yW1znzr3kPo4i4Gs8VgXe5fVexERh8yaBw8fN1tJyxAxAfAAEEXeufg7JmF9HF+u5/RhF4y48e6Hn3vn02mzFy5ftUGXlSHCExnnIEanyqp15T/Mn/XVx289O+b260ZceM7Ak/bNuIaVfAPeSSQAUG8yBXvajsjQrBssk+Ayah63wSm1x4vUbAwchBgtp4/erwYA5/7DJGNu64BqOy/iAaD4H/fNAyTgEniJosgB8HiRleFQIvq/Ewq4sgFijGESOAgxDmQhP4YXPMVK3uoiAC6OY4/CPW2Kc8qL4ZmcezcPs2N2tAjnMeRQexoCxICLI8BNphaU1y45pM1uksV5yR3FcQSgxncvnA68dOHpEnkAaBwjwnWsDBcRoTt705o7hBAs2KpGiHFnxkDEOMzMLIQQNHc6PILIua+Y8CQIUg0BwEeRCrL0wUFc8Gz1DI3/pGULLK8Plcuj41ZatmBiGRwQASmNXXP1qUQmOA9n8cPBteBFHKrtBECjCy7tUQfdo7c89q7VPRHjRCacLhA8QdHQ3NgSMa6hBp6CGIdjmiovQoyGK8iKtojxjZnjDt9kZEqAF++2g1B7OUOO4MEWyuB9WxPUK9+Co9zOydcM2bCPgcChdreDxk151/sX44z4KbqeVAzvAaBWh6P6Dr74yqsvv2Bo/54dmjcqhhNB1tEbHzbuvwAvRQqtK8jfdkOMfxViS1vEuDDjOMQ4nmhk7IUYh1ng/CJEOAVg6jX7HVQKACKucDI7DzPrTZksXYIKLoGUDIKR1BziMYjHFcsC/G+FbxAUPI3sDU64f9LiLcw3mXXDHhI5AMUHXPzqFABrsf0XEVJzGar2QYyj6GbpzohxLtXYEzH6NTNu2hMxzmQV34L3uMGLZSAsefbcvQWAE+8KgcMn1Dyqz2DpxJtm4jrjtk7w5eseLEewvA5i3ETt6LG0Byq5HTFQb9AbvzDTglZVkdw87YHjGnsAaN7/4TlpEiRDcJqD4GVW8TTEaLkRN9L9EeMsKnkYYpzRLPC7GBHuYCVvRISS5wmwRJLbZj7cvwkAiLhsHs/kQfBDPF2k7QjqlV9GDmV3KF3MUEewt4vRYoNVXJH+XHYh4sOf+pmkqQZTJfnHGxd3EgDY7chbP1tH0qqSoNZc0xgxrmcl/40YpYuJBpCHIMYAKu0gxBiCmignwHtMYJq9EaPdAky3BVWSXPPxDYeWAFBkShfhznzEwVmMq1DBzZAdDoKHqBnxGXiPCVzEqemmkuCpeNbIoEaSgVz10plNACDa+/xXl5NkujJhnia7I8bxTPN1iMd7qInZPxDj6JCEqn2Qwnmumt2JCKl5tIq2iNGXoFQr0yTDwnGnNgVwV6pL8/tbBmPUa7jOmD7wr3EsLWOuaowYvVmxS3qcyJndi9cxHZjVOG14UwAo6zly2laSWpkmyRVvr8Y1KIcjRosN5HSHCP9B2BFSJSnCxiMRoyfJ0A4pXEY4QrVhG+XpiNFiI7m4BBFupSrZSpLpykBy7T8OWaIZcEsQDGLI53aUytmNoF45I4bb8RzKljHqCByBCDUWweYrz8I5rFOzrWbMGuymFIB6Jz++iCSrqozk+ql3HNew5m8l/4UgmkWu3gMRhqljytPbjkCETosWLp5SFzEu7yyiPDR9EGJ0NeWb8B5volzgVUeMnl5BMlSmGULvEzNWbQMlHUPLFTzXgtLI/4cKboLgL+jMDCqYXeQijGS6fSvNw2xpfABzKp8GfK/Hl5MMlQlJnfvE6S0AYCADswd+5Z3HC5pmD8ToRTJZ+/P3k9966r7rLxp0co/9OqQAoEaNGkUAUKvTvj17n3XxDfc99fbUBcvXBXJTQ8S4mFv1FkQoXsyQS/kMIN3bXfRcCCGkqwLJRfcfjOweBwTmNrO7Unl0TexM+GFhrBaM5X5yhmZHI0bbbZvrdaMxj1VFpzBkM+vm671NMqkKJFdP/NeBKQCQGC9Qs1miKxoixo1k1QBEqHPBwMP3aVIrwg6ZKmt2wDFDBjoI7jJyIGK02Zio5Qhc1Ugc0LrMYX/5hKRWKslnaziXpfVmWg7Qoliqxynq5/bd6aIWpaaHiYzyBXiPVzZjEEOu4CcMo2YJXNEI51DTRoYFj/VuAgAiHg51f6fRgqqR5OGI0Ona4zrXQL5OoijOGklmFEWRZEZRFMdxHIlH3nUO7H/d7ohwKkmaajCSgQMg5g4weuC4JSRD2ngiBIBDo9X5BOvjSQ67r6RzYT+8JnAORhnjhpYQ16QPbqbmMx9XUoNqCIkuKMPIkDA95YYDSwD4yDsAENebiQZmrp/x7JWN4JDT+VQqFceROGx/L1EUx6lU5JDbocU1//t2LTNVQ2LPQACZG0DN7ndMJ5MwIkfdX/IRO6cRXMJAvcPHo7HaMMbMxXVU/hsCAE/mNwN3acLs5bVxB23K/gAg4pDTYyxJbpn74hVHN/fIdD5OpSLvkKcvrt2gaZvOB/c44oTe/QYMGjz47NP79zn5+CO6H9Bhrz3q10o55Om8RHEcOWR1TY68/KUFW0lSf64DESsRAP4fi42X5yhdwpDP8UQJzpV8n4fCZRg1alyIMoFLy5xzESbmI77AE+Syd287c0C/y+6pievIByGRd8jTofHGzdMePqN9CplRKooEOUubdDly0Ig7xk74YuaCn1au25I2Vj9s27SmfNncbz585dGRl512eOcmNZDTRyKxILOo4+DHZ28jT4fHATgfObxNnpMjmp3fpXiCYAADs+5bHa8VZ6twhoFDIQ5uGkM+7+KeV4/eDdkjnE3OjB3yd2g6tJUHAEmlYo+stTsee94dz09euqaK1TUL+ZuxulV/Lv70xXsuOKFLPYesUZyKBQCijoPfvBmWAnAo+4HsnQXAFGo+f0MJXj6l5ggeaZZqBa34sFUwPeU8av6U30soA+Ak0wsOJzfuCZ9f9igVCzJrd+p9/XNTf6lkTtOsIQQzMxbQMkMImhmMOdO/T3/9tjMPaOgBwEVxHAFACuk9DkiY3h8+w2NSPsGDQjGCHmrMKfbFqVlPu5PDfCuJi6ZQ8/kdkot4Y/wm8kxIdXwc+5RSWuMzP//NHZMXU2tVUtgMdTukSqY2Zj549v5bjk3dURwLqhnhYob3hqK4m9P9WDNHK12NMsY/ulDtWBo1zc6Ie0e4CH0Y8jmHiJSiZSE5rhpOBABGfumwqyZ26A5JNku7HVJQ+7/7/rx1+xiAi8Tl5TCB4V5TjHN1GrO+ebZ22qhjZ5RjMGq4nY5DGYLvI3IylZrHmXgajDfJJSVwOZx4AMUHjpj4Ct2SwixTHZIBtn4/dlBrABBxORzq/8FwIU7cZel0P/iMVroBUW+2rXNttfreNdcueDD2gmNCyOOUDM41TEJXSIYTAbB730fmBxIqhVlGO6ogyc1TbutZCkC8yxB3CtNhtxR/SIPZCwJA0uYKssrXYdR0K/0FZQgGQjzeoOamZzqCCW/K8AKg4akvryRJVbOst6CBJJc8fmwtAOIAwRPUuYtiCbNSBQdm8e07US6EI+C19rFBOyPmlHhBp4rgHomGq8mp4kSA4uP/t4Jk0MBdpQU1kkvHHB4BIqixhHyxDcVEnJ9KvDRD8A0HWeUn4qnxVroQZQheAvG4j8qclAFhEm1LWwe0+vdckkGNu9igRnLW1S0B1ysor8VIuCBVxdsgcL7oYQqCHQupvU8tsHNW3siJa1hu152SJcINrOK5OPz5jaSpcZcc1Mj1/+uGO1jF3fE45zcZHodAcD4iG/iJ967W4PEUNYPyAYjgAmq2M7J42hzx7I2AgmE8BNw0FS+eH0v6UyrxeYh39X91ZCzoERDUnutYYc5Y2NwR3ssn1CxnZ1G79QwBlhnmLSC4F1fSlRlOhwjupcgqJziPnaDHKEaGyoneC/bZEizj/CykdSfZIZYLZfvF+Uk0rk8j3oET7FsRnLGw7QDsFJxr+JsjQ+UwiOBGasafMqjl2AWY5UjzxcFNihFzUjjmtYf46DMGssqn4LFTFFyGcsHKmzjxxd8wUHlNOmcmNsuVDmE6HvefFGIfeMF5VGYd1u7ldhLO13yGyFD5PERwwJZgytlYuu0tljPn9m4SI+yB0BsnbmmLuGZ/WMgl/huCnaTH9whnqNYbIricqvwPSoOix63lC4W7TMQ0P50QzHl3EsErVOYMlpR5t7OA9F2HcoE/NnBe3Him+YBQGmd7Yvkiwnp4XOdLCWLr1BYMpjK3OBWCnaah7XqzHAQXQDyarCSfbEonlcxj+DuhvNNMcbv9RstIOBYi6UOv2rnA9zDVDwTXUHNZDIZ49NHwQkc6HMP+XgSuhxPXaHUW5awy72WFuxFZCxs7YdRR50tmMuQgvLY9vOBGvjowg1zJPAt/H5RTTMR6tNqUEWxNB3jBsYi88lo4dVXQMx0sB8EvisSLe/+7IRkQDOHfiMCT8aR9EhpNeQZE0GORnAv8tsSrvkDwADUXylGIPBo9syCWzrnieRb+Lii/ioykrjQy4Z0Qj4ZLCbIWth0CT511vmweQ87UzoQ4LDUOpYNgGPXvQuDJ8ATBCQxMOMF7L9G7FHnlbRDUXY8eaXWGZuv3hXdkd650EcPfA+VU8UoxiEH5bV3nBfcyIR/4bQ3vdj4Q3MUqx8B59Zw3ZYLg/L8LgacgUjUQ4WJW8ceW8IIzqZazsPUAeOyEZc13M+RCXJnaDtV3ruZSC8sDgV9HHtm9xLiNtmYftNtp3fk2uX8KR+DUZWPSWgu5qDgliaseYlzIvwn9gFRRFMcemWO59QRIK42dSJDXMNtc9QnnTGoeFvshqp6Dq7XUYvhTTovR67vvZs+ePf3z11/sj/c5AOL61nqAIB/45kiMeh1hDDUXVvRGVB2Pg2NcyuWAwL6QL5n7Diy7EuJ860oq8hbSq+PUbfkaX1JzYW/ogSi/CP3W7+Pq/OQY7pTTUjiBScjUquTM6Fx4J/gzFXlTXkFEHffosJohF8E1+yPKJ8Kx6/kMcCUa7gL7I5pMZVazwwHnBLcgCpUvwlXPIDglqOUi8NfOkBxyTtjEULW/q/eKY3gLfpvC8RaYNXBjE4iLcBXlAuXsOs6o74KrqZaj8qeWkCyC7bcyKF8CDkHD3amQT6hZgnE4vItwHoPJB65oB0+dd4KxTAoQE96R2gAc3F0ksBd+pq/+rxZ2ZcrpRTgqSauRDAzD0OobkbbthMmbbTkSgrrvfOpDVgWIx8cmgXNlHzEYEOcnXEfdlQWeitS3JGmacMtpkL522r6DyZvamRDsAj0azkEFiOc+hAiu6H5aAPYbH3UNys12XYGzi33pkIvumrya5K/dEbl22sc2hcobIdglClpPRgVUTOmCCMCFigDxT+Bm6q7sDMTIbH7c3eNaQZxLh2NTWPEJiNs1QPC5OUQBYkU3iBP0mY/AHujg9lhttqsKNqfIA5JKeWR6D5yGTGHFG5F32FVK2uR1ogBx4wCIE6z7HDJiLHAndZfFwUCHVg6AFxEnKHkGmcKK20udw65zRPrmAqKAQB0B5yW9+VocdkV73+xPC7umYPNK0G3T+q+fuO0kOCBCo48pSiseGgmPXemI9P2Oo4DBeJ+HtFPf0UbiGOAO6q5JOQT+Qxq56nDnEaHjHCaUVjz29uSxa41wZtpCARbXjE7iHU78hUnYsJdvstpsOAqcW4IjLU2+2giur5W+PhORb8Lpe0CwqxWcUcUoADHhMxAnaPY2zUYDd1OHp7Ph31duuQLwPqX9FyNKE37VEB673ggDthIliP7TARHgXxu5vrVrscY8/AT7vsQdGvjVQXBesPr5EJQqJ9eFYFcc4bh+VELAUcUQ77DPB3Y5cD81DHEo8F64uxiR9+j8IDKlCSfVhseuOcJmc1AJNk7pDO8F2LchXPN19nATbGFNnDC/O+AFOG8totQSTqwJj111lNabRFUCleuGAuIBQDAKDTscDunZEOIF9Z8hRakFvlAMj113O33wMVREJZ/ZHd57B+9azFMML1VYWuocIAIcv4jBKA3kHYDHrrydRl2DXEIL/GEAIAAEpxMaRiw4DAInHg3GBCrzVm4bAuewazei80JfyAcEzzeH83Cu1rNG012EKVn+L+/hBPjBSzgo/il8uBYu7OpN7P8TNS8iuGI4IA7A4e+RFnYBpuTK2xsDEGCvF0Gm1OaGpxbCaQBl9Kyi5gVKTjoYEO+BIz8gTW3nFpRcd1dzQMSj5PKVdFAcQrhtGE5j6Oz9NYPlRQvc9sgeQCQO6DOZpNrOKwRy7aOtAREPnDyTVMqVPNFxGkVHzTGk5kUq+fsVNQERB3fM+DSpYadkauRPt7YCRATY701SjcWmXNEfGY2jB05fycSKaErOG1oMiADY/9FVJOVlTVCS0/5ZHxARoMPYbbTA/IPx09Zw0Ug6QbvPyCgiTck5Q1JAFHmgyWVfE0JedkRlcv0rJ8aARALs9dAGUllNZfq2GEKjGSF1exq5iAxKfjOoGIgiAaTHGTMAyfUgZGD29a0ARJED2o9aQ6ox/zB+3wvwaDwNVplNan4QAY/vWhfwUQSg0eA31pAMGuyvZKokufChI2LARxGQPnfGfJApN2Xfef1x0YjKKbu/imr5QQT8dPOeAKJIADQfNmE1SaoG+ytY0EDS5o85riaAKBJAjr56Icg0DOSCdcBpVB3o8RWpVgYhcv3zxxYDPoo9gCb9H5ubkKSq2g5kQTWQ5MbPbupaAkDiCECz86cSZBqaMn1/XVw0rs6j6Ko/yWgAQUnOuaYVAB9HHkDRgRe/sriSmaoa9pJxUNXAzPXTHhzYCgCiOAKQOuqpP0jKNDQlv+kOOI2tAK2fDUQ0IE2NXDd+SBMAPo4jACjtMmTMl78FZnVIVa5SUL953usjT2rpALgojgDIgbfMJKmBjUX+eXUJxNHoOgGOvg/kBiSDklz10mmNASCKY0FmvUOG3vPao68MsETnLZ38wo192xYjM0rFAsDtc83XadLUWO0wybjWgODvsPdYYaeXQG5CmgaSK9++pGMEABLHkUPmiFHv3+onO+x3/KmnnjljxoyZ1TNmzDjr9FNPPvGQn/9ok3fVRFaJU7EHgNo975xWSVIDqx8BN3cFxOFvsqQ08siZIDchaRpIVswYdWJzDwA+SqViSUveRXEqFmTW7XrJKz+RpAZj9SPg3u8keI+/z3IYPf39QLVqAZYA5j5wxq8+t0aqdVGcSqXiOMqUnFFmHKdSqViQ1b1z80OunGQAhelh6A3hoc0jZDTWchh/2p+khuoBDhmgemncKTtu8q7VkbdzPqtD3lK343EX/e/b1+iWgl6aGsOjOzSD03jLoeW9K8gQrFm3Q0Ht3Jc+f/K2y07r3qFZ/ZqCfKWkrEGztof1u+iOl6f/upWZlsL01JTk1zu2gYuG3Bxocu1CknIvuh1SmOzWdb8tmf7lFx9NfPOVl195c9KUGQt++H1tRWB2Uw2m10HJbeNPiMBFw+4FqDV4cgDJPal3qKoGFjyoagjGwgclWf6ffQG4aOidAK7bX2cCCvcqbxYyNWcIIZiZcfuaGhkmX9AI8OJo+J0A6e17jF8EKLxE/oLWQHLZI90cIB7/R/TtlNKnj3hIgORlhEMBueq53nUAiMP/IeVAZelbp24laRrsL2amSpK/XbPtSMBN/MyUOcB1vuy9VSQZVO0vYkGVJHXuI6c0ANzFz1KZAECTkx/4djMzVdVsR7KgGpj561tXHFwCwFz8jHVeHICozYBRn68wZgZVjbCXhB2CqhozKxa8clWP+gAg4vj560SQ2fAf5z/yxa9p5gz1Okx28/w3Rw7sWAIAXrzD/5WdF0HW+vv3vfrxSROmDbAkNW/5jFfvueDItiXI9OId/s/tvAiyrzT6/V/84W5HnTr68edeffu9Dz6YNGnSpA/effOls/9wzJ7bf2v9d9eNkNWLeIf/szvnRcSlIehFxDv8v6Bk5rFmpmQzjzWT+MX/v/j//4YFVlA4IPYBAADQLACdASosASwBPjEWiUMiISEUr2QAIAMEtLdwue8AfwBhgPwA/QD+AI7eth+AP4B+AH6AfwD9/e/wT6GQgJYIdlQyEBLBDsqGQgJYIdWa/kG0b166uBywGLGrxtVje6EujSgsubq+TvrwLu7I/KHBLCV2+ThXivgK6pLzed1SZ9SNW+zVF1K6M7MNnQ7KYN+CvDki0DcyoZCAlgh2RWmg8YYWKLuDD52uXnxUsEM5qwgq07KGuoV0SVh0+xSbd9E+eYgPA/KKxvCl1KqUeap9B67lJ+n9FChkv3IVFuGXm1tK9pvbFgd+hlQcBIbhdXdIXDsqGQf+PAaS72adASzkw6tOyqGQgJYHxHfpdT4LqZUMg70GHyAPPAk7Uw7KWB6IYDShogIs3GK8UyAlgh2RIwf9fmi6mRRm2pAM7dYXcGP6K6xJzcyoZB4cLxcxXEgczC/s1evTFzKhkICV/l9MwouDIQEsEOyoZCAlghmAAP7rjgCR/JQh/JTX+Ssn5MO/JSzlYYtkPrS0e3laDfffkok/+r7S+ScaP5Naf9ILgP//7hH///b+wqTI///7UR2vk638lGH5M6P5NJvybDfJqX3+7c9mn/Jl+u2fNfyb2/JlRNfkypf+7P2f+TyPyZYd+TyPyZYv+TyPyZYv+Tn/sfgAAAAA',
};
