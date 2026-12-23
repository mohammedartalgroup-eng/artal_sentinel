/**
 * need.js — طلبات «بدء البحث» من النظام الرئيسي: /api/hooks/staffing-need
 *
 * يُركَّب من modules/staffing/index.js (mountPublic). له محلّل JSON خاص به فلا
 * يعتمد على ترتيب المحللات العامة في server.js.
 *
 * ضمانات:
 *  • مطفأ افتراضياً: ما دام staffing_link_enabled ليس true يرد 404 ولا يحفظ شيئاً.
 *  • سرّ من متغيرات البيئة وحدها (link.js) — بلا سرّ مضبوط يرفض كل شيء.
 *  • آمن للتكرار: need_id فريد، وإعادة الطلب تعدّل الحملة نفسها ولا تنشئ ثانية.
 *  • الحملة تصل «مسودة بانتظار الاعتماد» — لا رسالة قبل أن يعتمدها مدير
 *    (إلا إن فعّل المدير «الاعتماد التلقائي»).
 */

const express   = require('express');
const rateLimit = require('express-rate-limit');
const L         = require('../link');

const router = express.Router();

const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 300, standardHeaders: true, legacyHeaders: false,
  message: { ok: false, error: 'rate_limited' },
});

router.use(limiter, express.json({ limit: '256kb' }));

router.use(async (req, res, next) => {
  try {
    if (!await L.featureOn()) return res.status(404).json({ ok: false, error: 'disabled' });
    if (!L.secretOk(req.get('X-Secret'))) {
      console.warn('[Staffing] staffing-need: سرّ غير مطابق', req.ip);
      return res.status(401).json({ ok: false, error: 'unauthorized' });
    }
    next();
  } catch (e) {
    res.status(500).json({ ok: false, error: 'internal_error' });
  }
});

const engine = () => require('../engine');
const fail = (res, scope, e) => {
  console.error(`[Staffing] ${scope}:`, e?.message || e);
  res.status(e?.code === 422 ? 422 : 500).json({ ok: false, error: e?.code === 422 ? 'invalid_update' : 'internal_error', message: String(e?.message || '').slice(0, 200) });
};

router.post('/', async (req, res) => {
  try {
    const v = L.validateNeed(req.body);
    if (v.error) return res.status(422).json({ ok: false, error: v.error });
    const r = await engine().upsertNeed(v.value);
    const c = r.campaign;
    const base = String(process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
    res.status(r.created ? 201 : 200).json({
      ok: true, created: r.created, campaign_id: c.id, status: c.status,
      candidates_found: c.pool_summary?.pool ?? 0, city: c.city || null, city_source: c.city_source || null,
      needs_city: !c.city, url: `${base}/admin/campaigns/${c.id}`,
    });
  } catch (e) { fail(res, 'staffing-need', e); }
});

router.post('/cancel', async (req, res) => {
  try {
    const needId = Number.parseInt(req.body?.need_id, 10);
    if (!Number.isInteger(needId) || needId <= 0) return res.status(422).json({ ok: false, error: 'need_id مطلوب' });
    const r = await engine().cancelNeed(needId, req.body?.reason);
    if (!r) return res.status(404).json({ ok: false, error: 'not_found' });
    res.json({ ok: true, stopped_candidates: r.stopped_candidates, already_closed: Boolean(r.already) });
  } catch (e) { fail(res, 'staffing-need cancel', e); }
});

router.get('/:needId', async (req, res) => {
  try {
    const needId = Number.parseInt(req.params.needId, 10);
    if (!Number.isInteger(needId) || needId <= 0) return res.status(422).json({ ok: false, error: 'need_id' });
    const r = await engine().needSummary(needId);
    if (!r) return res.status(404).json({ ok: false, error: 'not_found' });
    res.json({ ok: true, ...r });
  } catch (e) { fail(res, 'staffing-need get', e); }
});

module.exports = router;
