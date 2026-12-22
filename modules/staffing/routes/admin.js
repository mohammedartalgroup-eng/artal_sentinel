/**
 * admin.js — صفحات وحدة «وكيل التوظيف» في لوحة التحكم: /admin/campaigns
 *
 * يُركَّب من modules/staffing/index.js (mountAdmin) داخل routes/admin.js بعد requireAuth.
 *   /admin/campaigns            الحملات (كل موظف يرى ويتابع)
 *   /admin/campaigns/settings   إعدادات الوحدة كلها (للمدير) — لا تُعدَّل من صفحة الإعدادات العامة
 *
 * الإنشاء والاعتماد والإرسال والإيقاف والإغلاق للمدير؛ تحديث حالة مرشح بعد مقابلته،
 * وعرض المواعيد، وإعادة رابط المرفقات لأي موظف.
 *
 * ⚠️ والحملات مطفأة: الصفحات تعرض تنبيهاً، ولا يُنشأ شيء ولا يُرسل شيء. تجهيز بيانات
 *    الأحياء وضبط الإعدادات متاحان للمدير قبل التفعيل — لا يرسلان أي رسالة.
 */

const path           = require('path');
const express        = require('express');
const rateLimit      = require('express-rate-limit');
const requireManager = require('../../../middleware/requireManager');
const db             = require('../../../database/db');
const C              = require('../engine');
const geo            = require('../geo');
const S              = require('../settings');
const T              = require('../texts');
const booking        = require('../booking');

const router = express.Router();
const VIEWS = path.join(__dirname, '..', 'views');
const view = (name) => path.join(VIEWS, `${name}.ejs`);

const actor = (req) => req.session.adminName || req.session.adminUser || 'موظف';
const isManager = (req) => req.session.adminRole === 'manager';
const idOf = (v) => { const n = Number.parseInt(v, 10); return Number.isInteger(n) && n > 0 ? n : null; };

const importLimiter = rateLimit({
  windowMs: 60 * 1000, max: 2, standardHeaders: true, legacyHeaders: false,
  message: { error: 'انتظر دقيقة قبل إعادة الاستيراد' },
});

async function requireEnabled(req, res, next) {
  if (await C.enabled()) return next();
  return res.status(409).json({ error: 'حملات التوظيف مطفأة — فعّلها من إعدادات الوحدة أولاً' });
}

const inbound = () => require('../inbound');
const link = () => require('../link');

async function activeUsers() {
  return db.all('SELECT username, full_name FROM admin_users WHERE is_active = 1 ORDER BY COALESCE(full_name, username)').catch(() => []);
}

// ═══ إعدادات الوحدة ═════════════════════════════════════════════════════════
router.get('/settings', requireManager, async (req, res) => {
  try {
    const s = await S.get();
    const [inboundView, campaignsView, linkView, users] = await Promise.all([
      inbound().settingsView(req).catch(e => ({ ready: false, error: e.message })),
      C.settingsView().catch(e => ({ ready: false, error: e.message })),
      link().view().catch(e => ({ error: e.message })),
      activeUsers(),
    ]);
    let ai = { configured: false, provider: '', model: '' };
    try { const x = require('../../../utils/aiExtract'); ai = { configured: x.isConfigured(), provider: x.provider(), model: x.model() }; } catch { /* اختياري */ }
    let booking0 = { ok: false, reason: '' };
    try { booking0 = await booking.available(null, s); } catch (e) { booking0 = { ok: false, reason: e.message }; }
    const settings = { ...s };
    for (const k of S.PRIVATE) delete settings[k];
    // صناديق Chatwoot لقائمة «قناة الحملات» — تعذّرها لا يمنع فتح الصفحة
    let waInboxes = [];
    try {
      const cw = require('../../../utils/chatwoot');
      if (cw.isConfigured()) waInboxes = await cw.listWhatsAppInboxes().catch(() => []);
    } catch { /* اختياري */ }
    res.render(view('settings'), {
      s: settings, inboundView, campaignsView, linkView, ai, bookingState: { ok: booking0.ok, reason: booking0.reason || '' }, waInboxes,
      users, TEXTS: T.DEFAULT_TEXTS, TEXT_LABELS: T.LABELS, saved: req.query.saved || '', error: req.query.err || '',
    });
  } catch (e) {
    console.error('[Staffing] settings:', e.message);
    res.status(500).send('خطأ في تحميل إعدادات وكيل التوظيف');
  }
});

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const checkbox = (body, k) => (body[k] === undefined ? 'false' : 'true');

function readSection(section, b) {
  const u = {};
  const intIn = (k, v, lo, hi, label) => {
    const n = Number.parseInt(v, 10);
    if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(`${label} بين ${lo} و${hi}`);
    u[k] = String(n);
  };
  if (section === 'switches') {
    for (const k of ['wa_inbound_enabled', 'wa_campaigns_enabled', 'staffing_link_enabled']) u[k] = checkbox(b, k);
  } else if (section === 'channel') {
    const ch = String(b.campaign_channel || '');
    const m = /^chatwoot:(\d+)$/.exec(ch);
    if (!(ch === '' || ch === 'openwa' || ch === 'chatwoot' || m)) throw new Error('قناة الحملات غير معروفة');
    const sess = String(b.wa_campaign_session || '').trim();
    if (sess && !/^[\w-]{3,64}$/.test(sess)) throw new Error('معرّف جلسة OpenWA غير صالح');
    intIn('campaign_daily_cap', b.campaign_daily_cap, 1, 1000, 'السقف اليومي');
    if (!HHMM.test(String(b.campaign_send_from || '')) || !HHMM.test(String(b.campaign_send_to || ''))) throw new Error('ساعات الإرسال بصيغة 09:00');
    Object.assign(u, {
      wa_campaign_provider: m ? 'chatwoot' : ch, wa_campaign_inbox_id: m ? m[1] : '', wa_campaign_session: sess,
      campaign_send_from: b.campaign_send_from, campaign_send_to: b.campaign_send_to,
    });
  } else if (section === 'automation') {
    for (const k of ['campaign_auto_approve', 'campaign_auto_waves', 'campaign_reminders', 'campaign_booking', 'campaign_docs_on_pass',
      'campaign_replies', 'campaign_close_msg', 'campaign_handoff_detect']) u[k] = checkbox(b, k);
    intIn('campaign_wave_wait_h', b.campaign_wave_wait_h, 1, 168, 'الانتظار قبل الموجة التالية (ساعات)');
    intIn('campaign_no_reply_h', b.campaign_no_reply_h, 1, 168, 'مهلة الرد (ساعات)');
    const emails = booking.emailList(Array.isArray(b.campaign_interviewers) ? b.campaign_interviewers.join(',') : b.campaign_interviewers);
    u.campaign_interviewers = emails.slice(0, 5).join(',');
  } else if (section === 'ai') {
    u.campaign_ai_enabled = checkbox(b, 'campaign_ai_enabled');
    const conf = Number(b.campaign_ai_min_conf);
    if (!Number.isFinite(conf) || conf < 0.5 || conf > 0.95) throw new Error('حد الثقة بين 0.5 و0.95');
    u.campaign_ai_min_conf = String(conf);
    intIn('campaign_ai_daily_cap', b.campaign_ai_daily_cap, 1, 10000, 'سقف نداءات النموذج اليومي');
  } else if (section === 'group') {
    const chat = String(b.campaign_group_chat || '').trim();
    if (chat && !/^\d{10,}@g\.us$/.test(chat)) throw new Error('معرّف الجروب بصيغة 1203…@g.us');
    if (!HHMM.test(String(b.campaign_digest_at || ''))) throw new Error('وقت الملخص بصيغة 08:00');
    Object.assign(u, {
      campaign_group_chat: chat, campaign_digest_at: b.campaign_digest_at,
      campaign_digest_enabled: checkbox(b, 'campaign_digest_enabled'), campaign_alerts_enabled: checkbox(b, 'campaign_alerts_enabled'),
    });
  } else if (section === 'texts') {
    for (const k of T.KEYS) {
      const v = String(b[`campaign_txt_${k}`] ?? '').replace(/\r\n/g, '\n').trim();
      if (v.length > T.MAX_LEN) throw new Error(`نص «${T.LABELS[k]}» أطول من ${T.MAX_LEN} حرف`);
      // النص الافتراضي نفسه يُحفظ فارغاً — فيتبع أي تحسين لاحق للافتراضي
      u[`campaign_txt_${k}`] = v === T.DEFAULT_TEXTS[k] ? '' : v;
    }
  } else {
    throw new Error('قسم غير معروف');
  }
  return u;
}

router.post('/settings', requireManager, async (req, res) => {
  const section = String(req.body?.form_section || '');
  try {
    const updates = readSection(section, req.body || {});
    await db.setSettings(updates);
    S.invalidate();
    const on = Object.entries(updates).filter(([, v]) => v === 'true').map(([k]) => k);
    await db.audit(req.session.adminId, req.session.adminUser, 'staffing_settings', 'settings', null, null,
      `وكيل التوظيف — ${section} (${Object.keys(updates).length} مفتاحاً)${on.length ? ` · مفعّل: ${on.join('، ')}` : ''}`.slice(0, 500), req.ip);
    res.redirect(`/admin/campaigns/settings?saved=1#${section}`);
  } catch (e) {
    res.redirect(`/admin/campaigns/settings?err=${encodeURIComponent(e.message)}#${section}`);
  }
});

// تسجيل webhook الردود لدى المزوّد — لا يرسل رسالة لأحد، ولا يفعّل الاستقبال
router.post('/settings/register', requireManager, async (req, res) => {
  const ch = req.body?.channel === 'chatwoot' ? 'chatwoot' : (req.body?.channel === 'openwa' ? 'openwa' : null);
  if (!ch) return res.status(400).json({ error: 'قناة غير معروفة' });
  try {
    const out = ch === 'openwa' ? await inbound().registerOpenwa(req) : await inbound().registerChatwoot(req);
    const okCount = ch === 'openwa' ? out.results.filter(r => r.ok).length : 1;
    await db.audit(req.session.adminId, req.session.adminUser, 'wa_inbound_register', 'settings', null, null,
      `${ch} → ${out.url}${ch === 'openwa' ? ` (${okCount}/${out.results.length} جلسة)` : (out.reused ? ' (موجود مسبقاً)' : '')}`, req.ip);
    res.json({ ok: true, ...out });
  } catch (e) {
    console.error('[Staffing] register', ch, e.message);
    res.status(502).json({ error: String(e.message).slice(0, 300) });
  }
});

// معاينة الملخص اليومي — نص فقط، لا يُرسل
router.post('/settings/digest-preview', requireManager, async (req, res) => {
  try { res.json({ ok: true, text: (await C.digestText()) || 'لا حملات قائمة الآن' }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ═══ بيانات الأحياء (قبل /:id) ══════════════════════════════════════════════
router.post('/geo/import', requireManager, importLimiter, async (req, res) => {
  try {
    const r = await geo.importDistricts();
    await db.audit(req.session.adminId, req.session.adminUser, 'geo_import', 'settings', null, null,
      `بيانات الأحياء: ${r.count} حياً في ${r.cities} مدينة (${Math.round(r.ms / 1000)} ث)`, req.ip);
    res.json({ ok: true, ...r });
  } catch (e) {
    console.error('[Staffing] geo import:', e.message);
    res.status(502).json({ error: String(e.message).slice(0, 300) });
  }
});

router.post('/geo/manual', requireManager, async (req, res) => {
  try {
    const point = geo.parseLatLng(req.body?.location);
    if (!point) return res.status(400).json({ error: 'إحداثيات غير مفهومة' });
    await geo.setManual(String(req.body?.city || ''), String(req.body?.neighborhood || ''), point);
    await db.audit(req.session.adminId, req.session.adminUser, 'geo_manual', 'settings', null, null,
      `تصحيح حي: ${req.body?.neighborhood} — ${req.body?.city}`, req.ip);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ═══ الحملات ════════════════════════════════════════════════════════════════
router.get('/', async (req, res) => {
  try {
    const on = await C.enabled();
    const [campaigns, sv, users] = await Promise.all([C.list().catch(() => []), C.settingsView(), activeUsers()]);
    res.render(view('campaigns'), {
      enabled: on, campaigns, view: sv, cities: C.cityList(), STATUS_LABELS: C.STATUS_LABELS, users,
      error: req.query.err || '', isManager: isManager(req),
    });
  } catch (e) {
    console.error('[Staffing] list:', e.message);
    res.status(500).send('خطأ في تحميل الحملات');
  }
});

router.post('/', requireManager, requireEnabled, async (req, res) => {
  try {
    const r = await C.createCampaign(req.body || {}, actor(req));
    if (r.error) return res.redirect('/admin/campaigns?err=' + encodeURIComponent(r.error));
    await db.audit(req.session.adminId, req.session.adminUser, 'campaign_create', 'campaign', r.id, String(req.body.title || '').slice(0, 100),
      `قائمة: ${r.pool.pool} مرشحاً`, req.ip);
    res.redirect(`/admin/campaigns/${r.id}`);
  } catch (e) {
    console.error('[Staffing] create:', e.message);
    res.redirect('/admin/campaigns?err=' + encodeURIComponent(`تعذّر الإنشاء — ${e.message}`.slice(0, 200)));
  }
});

router.get('/:id', async (req, res) => {
  try {
    const id = idOf(req.params.id);
    const d = id ? await C.detail(id) : null;
    if (!d) return res.status(404).send('الحملة غير موجودة');
    const s = await S.get();
    const [sv, users] = await Promise.all([C.settingsView(), activeUsers()]);
    const bk = await booking.available(d.campaign, s).catch(e => ({ ok: false, reason: e.message }));
    res.render(view('campaign'), {
      ...d, enabled: await C.enabled(), view: sv, users, cities: C.cityList(),
      bookingState: { ok: bk.ok, reason: bk.reason || '' },
      flags: {
        booking: S.on(s, 'campaign_booking'), docs: S.on(s, 'campaign_docs_on_pass'), autoWaves: S.on(s, 'campaign_auto_waves'),
        reminders: S.on(s, 'campaign_reminders'), ai: S.on(s, 'campaign_ai_enabled'), link: S.on(s, 'staffing_link_enabled'),
      },
      STATE_LABELS: C.STATE_LABELS, STATUS_LABELS: C.STATUS_LABELS, STAFF_STATES: C.STAFF_STATES,
      isManager: isManager(req),
    });
  } catch (e) {
    console.error('[Staffing] detail:', e.message);
    res.status(500).send('خطأ في تحميل الحملة');
  }
});

function action(fn, { audit } = {}) {
  return async (req, res) => {
    const id = idOf(req.params.id);
    if (!id) return res.status(404).json({ error: 'الحملة غير موجودة' });
    try {
      const out = await fn(id, req);
      if (audit) {
        await db.audit(req.session.adminId, req.session.adminUser, audit, 'campaign', id, null, JSON.stringify(out).slice(0, 250), req.ip);
      }
      res.json({ ok: true, ...out });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  };
}

router.post('/:id/edit', requireManager, action((id, req) => C.editCampaign(id, req.body || {}, actor(req)), { audit: 'campaign_edit' }));
router.post('/:id/rebuild', requireManager, requireEnabled, action((id, req) => C.buildPool(id, actor(req)), { audit: 'campaign_rebuild' }));
router.post('/:id/wave', requireManager, requireEnabled, action((id, req) => C.queueWave(id, actor(req)), { audit: 'campaign_wave' }));
router.post('/:id/status', requireManager, action((id, req) => C.setStatus(id, String(req.body?.status || ''), actor(req)), { audit: 'campaign_status' }));
router.post('/:id/outbox/retry', requireManager, action((id) => link().retryFailed(id), { audit: 'campaign_outbox_retry' }));
router.post('/:id/candidates/:cid/state', action((id, req) => {
  const next = String(req.body?.state || '');
  // تشكيل القائمة قبل الإرسال (إزالة وإرجاع) جزء من الاعتماد — للمدير
  if (['removed', 'pool'].includes(next) && !isManager(req)) throw new Error('إزالة المرشحين من القائمة للمدير فقط');
  return C.setCandidateState(id, idOf(req.params.cid), next, actor(req));
}));
router.post('/:id/candidates/:cid/slots', requireEnabled, action((id, req) => C.offerSlotsNow(id, idOf(req.params.cid), actor(req)), { audit: 'campaign_offer_slots' }));
router.post('/:id/candidates/:cid/docs', requireEnabled, action((id, req) => C.retryDocs(id, idOf(req.params.cid), actor(req)), { audit: 'campaign_docs_link' }));
router.post('/:id/candidates/:cid/retry', requireManager, requireEnabled, action((id, req) => C.retrySend(id, idOf(req.params.cid), actor(req)), { audit: 'campaign_retry_send' }));

module.exports = router;
