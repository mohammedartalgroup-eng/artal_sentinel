/**
 * waInbound.js — استقبال ردود واتساب (المرحلة 1 من وكيل التوظيف).
 *
 * القناتان ترسلان لنا كل رسالة عبر webhook موقّع:
 *   • OpenWA:   X-OpenWA-Signature = sha256=HMAC(السر، جسم الطلب الخام)
 *               + X-OpenWA-Idempotency-Key يطابق idempotencyKey داخل الجسم
 *   • Chatwoot: X-Chatwoot-Signature = sha256=HMAC(السر، "<timestamp>.<الجسم>")
 *               + X-Chatwoot-Timestamp (نرفض ما مضى عليه أكثر من 15 دقيقة)
 * هنا: التحقق، وتوحيد الصيغتين في صف واحد، والحفظ بلا تكرار، وتسجيل الـ webhook
 * لدى المزوّدين من صفحة الإعدادات.
 *
 * ⚠️ الميزة مطفأة افتراضياً (wa_inbound_enabled). وهي لا ترسل أي رسالة لأحد:
 *    تقرأ وتحفظ وتعرض فقط، ثم تسلّم الرسالة لمحرّك الحملات (engine.js) الذي
 *    يقرر بمفاتيحه هو إن كان سيفعل شيئاً.
 * ⚠️ لا يرمي عند التحميل — كل تحقق كسول.
 */

const crypto = require('crypto');
const schema = require('./schema');
const S = require('./settings');
const db = schema.db;

const CHATWOOT_MAX_SKEW_S = 15 * 60;
const KEEP_UNMATCHED_DAYS = 30;     // رسائل أرقام ليست لمتقدمين: تُحذف بعدها
const KEEP_SESSION_EVENTS_DAYS = 90;

// الأحداث التي نطلبها من OpenWA — لا نطلب إيصالات القراءة (لا حاجة لها هنا)
const OPENWA_EVENTS = ['message.received', 'message.sent', 'session.status', 'session.disconnected', 'session.restriction'];
const SESSION_EVENTS = ['session.status', 'session.disconnected', 'session.restriction'];

const SECRET_SETTING = { openwa: 'wa_inbound_owa_secret', chatwoot: 'wa_inbound_cw_secret' };
const SECRET_ENV     = { openwa: 'OPENWA_WEBHOOK_SECRET', chatwoot: 'CHATWOOT_WEBHOOK_SECRET' };
// مفاتيح لا تُمرَّر إلى أي قالب
const PRIVATE_SETTINGS = S.PRIVATE;

// ─── الإعدادات (مخبأة لحظات: الـ webhook قد يصل عشرات المرات في الدقيقة) ─────
const settings = () => S.get();
const invalidate = () => S.invalidate();

async function featureOn() {
  if (!schema.state.ok) return false;
  return (await settings()).wa_inbound_enabled === 'true';
}

/** كل الأسرار المعروفة للقناة: متغير البيئة (إن وُجد) ثم المحفوظ من زر التسجيل */
async function secretsFor(channel) {
  const out = [];
  const env = String(process.env[SECRET_ENV[channel]] || '').trim();
  if (env) out.push(env);
  const saved = String((await settings())[SECRET_SETTING[channel]] || '').trim();
  if (saved && saved !== env) out.push(saved);
  return out.filter(s => s.length >= 16);
}

// ─── التحقق من التوقيع ───────────────────────────────────────────────────────
function safeEqualHex(a, b) {
  const x = Buffer.from(String(a), 'utf8');
  const y = Buffer.from(String(b), 'utf8');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

const sigHex = (header) => {
  const m = /^sha256=([a-f0-9]{64})$/i.exec(String(header || '').trim());
  return m ? m[1].toLowerCase() : null;
};

function verifyOpenwa(raw, signature, secret) {
  const got = sigHex(signature);
  if (!got || !secret) return false;
  return safeEqualHex(got, crypto.createHmac('sha256', secret).update(raw).digest('hex'));
}

function verifyChatwoot(raw, timestamp, signature, secret, nowMs = Date.now()) {
  const got = sigHex(signature);
  const ts = String(timestamp || '').trim();
  if (!got || !secret || !/^\d{9,11}$/.test(ts)) return false;
  if (Math.abs(nowMs / 1000 - Number(ts)) > CHATWOOT_MAX_SKEW_S) return false;
  const mac = crypto.createHmac('sha256', secret).update(`${ts}.`).update(raw).digest('hex');
  return safeEqualHex(got, mac);
}

/** هل الطلب موقّع بأحد أسرار القناة؟ headers بأسماء صغيرة كما في Express */
async function verify(channel, raw, headers) {
  const secrets = await secretsFor(channel);
  if (!secrets.length) return false;
  if (channel === 'openwa') {
    return secrets.some(s => verifyOpenwa(raw, headers['x-openwa-signature'], s));
  }
  return secrets.some(s => verifyChatwoot(raw, headers['x-chatwoot-timestamp'], headers['x-chatwoot-signature'], s));
}

// ─── الأرقام ومعرّفات المحادثة ───────────────────────────────────────────────
/** أي صيغة لجوال سعودي → 05XXXXXXXX، وغيره → null */
function localPhone(value) {
  let d = String(value || '').replace(/\D+/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (/^9665\d{8}$/.test(d)) return '0' + d.slice(3);
  if (/^05\d{8}$/.test(d)) return d;
  if (/^5\d{8}$/.test(d)) return '0' + d;
  return null;
}

/** معرّف محادثة واتساب ويب → نوعه: رقم، أو @lid مخفي، أو ما نتجاهله (مجموعة، بث) */
function parseChat(chatId) {
  const s = String(chatId || '').trim();
  if (!s) return { kind: 'none' };
  if (/@(g\.us|broadcast|newsletter)$/.test(s)) return { kind: 'skip' };
  const lid = /^(\d{6,25})(?::\d+)?@lid$/.exec(s);
  if (lid) return { kind: 'lid', lid: lid[1], chat: `${lid[1]}@lid` };
  const user = /^(\d{6,20})(?::\d+)?@(c\.us|s\.whatsapp\.net)$/.exec(s);
  if (user) return { kind: 'phone', phone: localPhone(user[1]), chat: `${user[1]}@c.us` };
  return { kind: 'unknown', chat: s.slice(0, 120) };
}

const str = (v, max) => (typeof v === 'string' && v.trim() ? v.slice(0, max) : null);

function toDate(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  const d = Number.isFinite(n) && n > 0 ? new Date(n > 1e12 ? n : n * 1000) : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

// ─── توحيد الصيغتين ──────────────────────────────────────────────────────────
/**
 * حدث OpenWA → صف للحفظ، أو null لما لا يخصنا (مجموعات، إيصالات، أحداث أخرى).
 * الصيغة كما يستقبلها iSender (isender360-api/app/Services/ISender/ISenderWebhookService.php).
 */
function normalizeOpenwa(envelope, idemKey = null) {
  const event = String(envelope?.event || '');
  const data = envelope && typeof envelope.data === 'object' && envelope.data ? envelope.data : {};
  const session = str(envelope?.sessionId, 64);
  const key = str(idemKey, 191) || str(envelope?.idempotencyKey, 191);

  if (SESSION_EVENTS.includes(event)) {
    if (!key) return null;
    const status = str(data.status, 40) || (event === 'session.disconnected' ? 'disconnected' : null);
    const detail = [status, str(data.reason, 200), str(data.message, 200)].filter(Boolean).join(' — ');
    return {
      channel: 'openwa', event, direction: 'sys', session_ref: session, chat_id: null, phone: null,
      msg_type: null, body: detail || null, provider_msg_id: key, sent_at: toDate(data.timestamp),
    };
  }
  if (event !== 'message.received' && event !== 'message.sent') return null;

  // رسالة كُتبت من جوال الرقم نفسه: fromMe أو isFromMe أو message.sent، ومحادثتها في "to"
  const fromMe = Boolean(data.fromMe || data.isFromMe || (data.id && typeof data.id === 'object' && data.id.fromMe))
    || event === 'message.sent';
  let chat = str(data.chatId, 160);
  if (!chat) {
    let c = fromMe ? data.to : data.from;
    if (c && typeof c === 'object') c = c._serialized || c.id;
    chat = str(c, 160);
  }
  const p = parseChat(chat);
  if (p.kind === 'skip' || p.kind === 'none') return null;

  const msgId = [data.messageId, data.waMessageId, typeof data.id === 'object' ? data.id?._serialized : data.id]
    .map(v => (v == null ? '' : String(v).trim())).find(Boolean) || key;
  if (!msgId) return null;

  const body = str(data.body, 4000) || str(data.text, 4000) || str(data.caption, 4000);
  return {
    channel: 'openwa', event: 'message', direction: fromMe ? 'out' : 'in', session_ref: session,
    chat_id: p.chat || null, phone: p.kind === 'phone' ? p.phone : null, lid: p.kind === 'lid' ? p.lid : null,
    msg_type: str(data.type, 20) || 'text', body, provider_msg_id: msgId.slice(0, 191), sent_at: toDate(data.timestamp),
  };
}

/** حدث Chatwoot (message_created) → صف للحفظ أو null */
function normalizeChatwoot(payload) {
  if (!payload || payload.event !== 'message_created' || payload.private) return null;
  const mt = payload.message_type;
  const direction = (mt === 'incoming' || mt === 0) ? 'in'
    : (['outgoing', 'template', 1, 3].includes(mt) ? 'out' : null);
  if (!direction || payload.id == null) return null;

  const conv = payload.conversation && typeof payload.conversation === 'object' ? payload.conversation : {};
  // صناديق واتساب فقط (الرسمي وTwilio) — لا بريد ولا محادثة موقع
  const channelType = String(conv.channel || '');
  if (channelType && !/whatsapp|twilio/i.test(channelType)) return null;

  const contactPhone = conv.meta?.sender?.phone_number || (direction === 'in' ? payload.sender?.phone_number : null);
  const attachType = Array.isArray(payload.attachments) && payload.attachments[0]?.file_type;
  const body = str(payload.content, 4000);
  return {
    channel: 'chatwoot', event: 'message', direction,
    session_ref: payload.inbox?.id != null ? String(payload.inbox.id) : (conv.inbox_id != null ? String(conv.inbox_id) : null),
    chat_id: conv.id != null ? String(conv.id) : null,
    phone: localPhone(contactPhone),
    msg_type: (body ? 'text' : str(attachType, 20)) || 'text',
    body, provider_msg_id: `msg:${payload.id}`, sent_at: toDate(payload.created_at),
  };
}

// ─── الحفظ ───────────────────────────────────────────────────────────────────
async function store(row) {
  const r = await db.run(
    `INSERT IGNORE INTO wa_inbound
       (channel, event, direction, session_ref, chat_id, phone, msg_type, body, provider_msg_id, sent_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [row.channel, row.event, row.direction, row.session_ref, row.chat_id, row.phone,
     row.msg_type, row.body, row.provider_msg_id, row.sent_at]
  );
  return { inserted: r.affectedRows === 1, id: r.insertId };
}

// ─── @lid: رقم مخفي ──────────────────────────────────────────────────────────
//  يُحل بعد الرد على المزوّد (لا يؤخر الـ webhook): أولاً من صف سابق للمحادثة
//  نفسها، ثم بسؤال الجلسة. النجاح يُحفظ يوماً، والفشل عشر دقائق.
const lidCache = new Map();
let openwaClient = null;
const openwa = () => (openwaClient ||= require('../../utils/openwa'));

async function resolveLid(rowId, sessionRef, lid) {
  const hit = lidCache.get(lid);
  let phone = hit && Date.now() < hit.until ? hit.phone : undefined;
  if (phone === undefined) {
    const prev = await db.get(
      'SELECT phone FROM wa_inbound WHERE chat_id = ? AND phone IS NOT NULL ORDER BY id DESC LIMIT 1', [`${lid}@lid`]
    );
    phone = prev?.phone || null;
    if (!phone && sessionRef) {
      try { phone = localPhone(await openwa().lidPhone(sessionRef, lid)); }
      catch (e) { console.warn(`[Inbound] lid lookup failed (${e.code || 'ERR'}): ${e.message}`); }
    }
    lidCache.set(lid, { phone, until: Date.now() + (phone ? 24 * 3600e3 : 10 * 60e3) });
  }
  if (phone) await db.run('UPDATE wa_inbound SET phone = ? WHERE id = ? AND phone IS NULL', [phone, rowId]);
  return phone;
}

// الرسالة (أو حدث الجلسة) تُسلَّم لمحرّك الحملات — فشله لا يمس الاستقبال
function toCampaigns(row) {
  let engine = null;
  try { engine = require('./engine'); } catch { return; }
  engine.onInbound(row).catch(e => console.error('[Inbound] campaigns:', e.message));
}

/**
 * يُستدعى بعد التحقق من التوقيع. يعيد { stored, ignored } — ولا يرمي إلا لخطأ
 * قاعدة (فيرد المسار 500 ويعيد المزوّد الإرسال، والتفرّد يمنع التكرار).
 */
async function ingest(channel, payload, { idem = null } = {}) {
  const row = channel === 'openwa' ? normalizeOpenwa(payload, idem) : normalizeChatwoot(payload);
  if (!row) return { stored: false, ignored: true };
  const { inserted, id } = await store(row);
  if (inserted && row.lid && !row.phone) {
    setImmediate(() => resolveLid(id, row.session_ref, row.lid)
      .then(phone => { if (phone) toCampaigns({ ...row, id, phone }); })
      .catch(e => console.error('[Inbound] lid:', e.message)));
  } else if (inserted && ((row.phone && row.event === 'message') || row.direction === 'sys')) {
    setImmediate(() => toCampaigns({ ...row, id }));
  }
  return { stored: inserted, ignored: false, id: inserted ? id : null };
}

// ─── العرض ───────────────────────────────────────────────────────────────────
/** محادثة رقم واحد، الأحدث أولاً — لملف المتقدم */
async function thread(phone, limit = 60) {
  if (!schema.state.ok || !/^05\d{8}$/.test(String(phone || ''))) return [];
  const n = Math.max(1, Math.min(200, Number(limit) || 60));
  return db.all(
    `SELECT id, channel, direction, msg_type, body, COALESCE(sent_at, created_at) AS at
       FROM wa_inbound WHERE phone = ? AND event = 'message'
      ORDER BY id DESC LIMIT ${n}`,
    [phone]
  );
}

function baseUrl(req) {
  return String(process.env.PUBLIC_BASE_URL || (req ? `${req.protocol}://${req.get('host')}` : '')).replace(/\/+$/, '');
}

const hookUrl = (base, channel) => `${base}/api/hooks/inbound/${channel}`;

/** ما تعرضه بطاقة الإعدادات — بلا أي سرّ */
async function settingsView(req) {
  const s = await settings();
  const base = baseUrl(req);
  const view = {
    ready: schema.state.ok, error: schema.state.error,
    enabled: s.wa_inbound_enabled === 'true',
    urls: { openwa: hookUrl(base, 'openwa'), chatwoot: hookUrl(base, 'chatwoot') },
    secrets: { openwa: (await secretsFor('openwa')).length > 0, chatwoot: (await secretsFor('chatwoot')).length > 0 },
    registered: {
      openwa: (() => { try { return JSON.parse(s.wa_inbound_owa_hooks || 'null'); } catch { return null; } })(),
      openwaAt: s.wa_inbound_owa_registered_at || '',
      chatwoot: s.wa_inbound_cw_hook_id || '',
      chatwootAt: s.wa_inbound_cw_registered_at || '',
    },
    day: [], lastIn: [], sessionEvents: [],
  };
  if (!schema.state.ok) return view;
  [view.day, view.lastIn, view.sessionEvents] = await Promise.all([
    db.all(`SELECT channel, direction, COUNT(*) AS c FROM wa_inbound
             WHERE event = 'message' AND created_at >= NOW() - INTERVAL 1 DAY GROUP BY channel, direction`),
    db.all(`SELECT channel, MAX(created_at) AS at FROM wa_inbound
             WHERE event = 'message' AND direction = 'in' GROUP BY channel`),
    db.all(`SELECT channel, event, session_ref, body, created_at FROM wa_inbound
             WHERE direction = 'sys' ORDER BY id DESC LIMIT 5`),
  ]);
  return view;
}

// ─── التسجيل لدى المزوّدين (زر في الإعدادات) ─────────────────────────────────
function requireHttps(url) {
  if (!/^https:\/\//.test(url)) throw new Error(`عنوان الـ webhook يجب أن يبدأ بـ https — راجع PUBLIC_BASE_URL (الحالي: ${url})`);
}

/**
 * يسجّل webhook على كل جلسات المتقدمين (رقم التوظيف والاحتياطي) بسرّ نولّده مرة
 * ونحفظه. يحذف أي webhook سابق بالعنوان نفسه ثم ينشئه — فيتطابق السر دائماً.
 */
async function registerOpenwa(req) {
  const ow = openwa();
  if (!ow.isConfigured()) throw new Error('OpenWA غير مهيأ — OPENWA_API_KEY و OPENWA_SESSION_ID');
  const url = hookUrl(baseUrl(req), 'openwa');
  requireHttps(url);

  let secret = String(process.env.OPENWA_WEBHOOK_SECRET || '').trim();
  if (secret.length < 16) {
    secret = String((await settings())[SECRET_SETTING.openwa] || '');
    if (secret.length < 16) {
      secret = crypto.randomBytes(32).toString('hex');
      await db.setSettings({ [SECRET_SETTING.openwa]: secret });
    }
  }

  // جلسات المتقدمين، وجلسة الحملات المخصصة إن ضُبطت — كل رقم يُراسل منه يُسمع منه
  const campaignSession = String((await settings()).wa_campaign_session || '').trim();
  const sessions = [...new Set([...ow.applicantSessions(), campaignSession].filter(Boolean))];
  const results = [];
  for (const sid of sessions) {
    try {
      const mine = (await ow.listWebhooks(sid)).filter(h => h.url === url && h.id);
      for (const h of mine) await ow.deleteWebhook(sid, h.id).catch(e => console.warn('[Inbound] old hook delete:', e.message));
      const id = await ow.createWebhook(sid, { url, secret, events: OPENWA_EVENTS });
      results.push({ session: sid, ok: true, id, replaced: mine.length });
    } catch (e) {
      results.push({ session: sid, ok: false, error: String(e.message).slice(0, 200) });
    }
  }
  await db.setSettings({
    wa_inbound_owa_hooks: JSON.stringify(results),
    wa_inbound_owa_registered_at: new Date().toISOString(),
  });
  invalidate();
  return { url, results };
}

/** webhook واحد على حساب Chatwoot لحدث message_created. Chatwoot يولّد السر ويعيده. */
async function registerChatwoot(req) {
  const cw = require('../../utils/chatwoot');
  if (!cw.isConfigured()) throw new Error('Chatwoot غير مهيأ');
  const url = hookUrl(baseUrl(req), 'chatwoot');
  requireHttps(url);

  const existing = (await cw.listWebhooks()).find(h => h.url === url);
  let id; let secret; let reused = false;
  if (existing?.id && existing?.secret) {
    ({ id, secret } = existing); reused = true;
  } else {
    ({ id, secret } = await cw.createWebhook({ url, subscriptions: ['message_created'] }));
  }
  await db.setSettings({
    [SECRET_SETTING.chatwoot]: secret,
    wa_inbound_cw_hook_id: String(id),
    wa_inbound_cw_registered_at: new Date().toISOString(),
  });
  invalidate();
  return { url, id, reused };
}

// ─── تنظيف دوري ──────────────────────────────────────────────────────────────
//  رسائل أرقام ليست لمتقدمين لا مبرر لبقائها: تُحذف بعد 30 يوماً. ورسائل
//  المتقدمين تبقى في ملفهم كبقية سجلهم. الحذف على دفعات حتى لا يطول القفل.
async function cleanup() {
  if (!schema.state.ok) return;
  try {
    const a = await db.run(
      `DELETE FROM wa_inbound
        WHERE event = 'message' AND created_at < NOW() - INTERVAL ${KEEP_UNMATCHED_DAYS} DAY
          AND (phone IS NULL OR NOT EXISTS (SELECT 1 FROM applicants ap WHERE ap.phone = wa_inbound.phone))
        LIMIT 5000`
    );
    const b = await db.run(
      `DELETE FROM wa_inbound WHERE direction = 'sys' AND created_at < NOW() - INTERVAL ${KEEP_SESSION_EVENTS_DAYS} DAY LIMIT 5000`
    );
    if (a.affectedRows || b.affectedRows) console.log(`[Inbound] cleanup: ${a.affectedRows} messages, ${b.affectedRows} session events`);
  } catch (e) {
    console.error('[Inbound] cleanup:', e.message);
  }
}

module.exports = {
  featureOn, verify, ingest, thread, settingsView, registerOpenwa, registerChatwoot, cleanup, invalidate,
  PRIVATE_SETTINGS, OPENWA_EVENTS,
  // للاختبار
  _internal: { verifyOpenwa, verifyChatwoot, normalizeOpenwa, normalizeChatwoot, localPhone, parseChat, resolveLid, lidCache },
};
