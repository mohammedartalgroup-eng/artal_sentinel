/**
 * campaigns.js — صفحات «حملات التوظيف» في لوحة التحكم: /admin/campaigns
 *
 * يُركَّب داخل routes/admin.js بعد requireAuth (كل الصفحات لموظف مسجّل).
 * العرض وتحديث حالة مرشح (بعد مقابلته مثلاً) لكل موظف؛ الإنشاء والاعتماد
 * والإرسال والإيقاف والإغلاق للمدير وحده.
 *
 * ⚠️ الميزة مطفأة افتراضياً: ما دام wa_campaigns_enabled ليس true تعرض الصفحة
 *    تنبيهاً فقط، ولا يُنشأ شيء ولا يُرسل شيء. استيراد بيانات الأحياء متاح
 *    للمدير قبل التفعيل (تجهيز) — لا يرسل أي رسالة.
 */

const express        = require('express');
const rateLimit      = require('express-rate-limit');
const requireManager = require('../middleware/requireManager');
const db             = require('../database/db');
const C              = require('../utils/campaigns');
const geo            = require('../utils/geo');

const router = express.Router();

const actor = (req) => req.session.adminName || req.session.adminUser || 'موظف';

const importLimiter = rateLimit({
  windowMs: 60 * 1000, max: 2, standardHeaders: true, legacyHeaders: false,
  message: { error: 'انتظر دقيقة قبل إعادة الاستيراد' },
});

async function requireEnabled(req, res, next) {
  if (await C.enabled()) return next();
  return res.status(409).json({ error: 'حملات التوظيف مطفأة — فعّلها من الإعدادات أولاً' });
}

const idOf = (v) => { const n = Number.parseInt(v, 10); return Number.isInteger(n) && n > 0 ? n : null; };

// ─── بيانات الأحياء (قبل /:id) ───────────────────────────────────────────────
router.post('/geo/import', requireManager, importLimiter, async (req, res) => {
  try {
    const r = await geo.importDistricts();
    await db.audit(req.session.adminId, req.session.adminUser, 'geo_import', 'settings', null, null,
      `بيانات الأحياء: ${r.count} حياً في ${r.cities} مدينة (${Math.round(r.ms / 1000)} ث)`, req.ip);
    res.json({ ok: true, ...r });
  } catch (e) {
    console.error('[Campaigns] geo import:', e.message);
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

// ─── القائمة والإنشاء ────────────────────────────────────────────────────────
router.get('/', async (req, res) => {
  try {
    const on = await C.enabled();
    const [campaigns, view] = await Promise.all([on ? C.list() : [], C.settingsView()]);
    res.render('campaigns', {
      enabled: on, campaigns, view, cities: C.cityList(), STATUS_LABELS: C.STATUS_LABELS,
      error: req.query.err || '', isManager: req.session.adminRole === 'manager',
    });
  } catch (e) {
    console.error('[Campaigns] list:', e.message);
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
    console.error('[Campaigns] create:', e.message);
    res.redirect('/admin/campaigns?err=' + encodeURIComponent(`تعذّر الإنشاء — ${e.message}`.slice(0, 200)));
  }
});

// ─── صفحة الحملة ─────────────────────────────────────────────────────────────
router.get('/:id', async (req, res) => {
  try {
    const id = idOf(req.params.id);
    const d = id ? await C.detail(id) : null;
    if (!d) return res.status(404).send('الحملة غير موجودة');
    res.render('campaign', {
      ...d, enabled: await C.enabled(), view: await C.settingsView(),
      STATE_LABELS: C.STATE_LABELS, STATUS_LABELS: C.STATUS_LABELS, STAFF_STATES: C.STAFF_STATES,
      isManager: req.session.adminRole === 'manager',
    });
  } catch (e) {
    console.error('[Campaigns] detail:', e.message);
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
        await db.audit(req.session.adminId, req.session.adminUser, audit, 'campaign', id, null,
          JSON.stringify(out).slice(0, 250), req.ip);
      }
      res.json({ ok: true, ...out });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  };
}

router.post('/:id/rebuild', requireManager, requireEnabled, action((id, req) => C.buildPool(id, actor(req)), { audit: 'campaign_rebuild' }));
router.post('/:id/wave', requireManager, requireEnabled, action((id, req) => C.queueWave(id, actor(req)), { audit: 'campaign_wave' }));
router.post('/:id/status', requireManager, action((id, req) => C.setStatus(id, String(req.body?.status || ''), actor(req)), { audit: 'campaign_status' }));
router.post('/:id/candidates/:cid/state', action((id, req) => {
  const next = String(req.body?.state || '');
  // تشكيل القائمة قبل الإرسال (إزالة وإرجاع) جزء من الاعتماد — للمدير
  if (['removed', 'pool'].includes(next) && req.session.adminRole !== 'manager') {
    throw new Error('إزالة المرشحين من القائمة للمدير فقط');
  }
  return C.setCandidateState(id, idOf(req.params.cid), next, actor(req));
}));

module.exports = router;
