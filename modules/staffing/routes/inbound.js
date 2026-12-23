/**
 * inbound.js — webhooks ردود واتساب الواردة: /api/hooks/inbound/{openwa,chatwoot}
 *
 * يُركَّب من modules/staffing/index.js (mountPublic) قبل express.json عمداً: التحقق من التوقيع يحتاج جسم
 * الطلب الخام كما وصل بايتاً ببايت، وأي إعادة ترميز بعد التحليل تكسر الـ HMAC.
 * لذلك له محلّله الخاص (express.raw) ولا يمر بمحلّل JSON العام ولا بالجلسة.
 *
 * ضمانات:
 *  • مطفأ افتراضياً: ما دام wa_inbound_enabled ليس true يرد 404 ولا يحفظ شيئاً.
 *  • لا يقبل إلا طلباً موقّعاً بسرّ القناة — بلا سرّ مضبوط يرفض كل شيء (401).
 *  • لا يرسل أي رسالة لأي أحد: يحفظ فقط.
 *  • إعادة إرسال المزوّد للحدث نفسه لا تُنشئ صفاً ثانياً (قيد التفرّد).
 */

const express   = require('express');
const rateLimit = require('express-rate-limit');
const W         = require('../inbound');

const router = express.Router();

// المزوّدان يرسلان دفعات عند عودة الاتصال — حد واسع يمنع الإغراق فقط
const limiter = rateLimit({
  windowMs: 60 * 1000,
  max: 600,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: 'rate_limited' },
});

const rawBody = express.raw({ type: () => true, limit: '1mb' });

function handler(channel) {
  return async (req, res) => {
    try {
      if (!await W.featureOn()) return res.status(404).json({ ok: false, error: 'disabled' });

      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (!await W.verify(channel, raw, req.headers)) {
        console.warn(`[Inbound] ${channel}: توقيع غير صالح — رُفض الطلب`, req.ip);
        return res.status(401).json({ ok: false, error: 'invalid_signature' });
      }

      let payload;
      try { payload = JSON.parse(raw.toString('utf8')); } catch { payload = null; }
      if (!payload || typeof payload !== 'object') return res.status(422).json({ ok: false, error: 'invalid_json' });

      // OpenWA: مفتاح منع التكرار في الترويسة يجب أن يطابق ما في الجسم الموقّع
      const idem = channel === 'openwa' ? req.get('X-OpenWA-Idempotency-Key') || null : null;
      if (idem && payload.idempotencyKey && String(payload.idempotencyKey) !== idem) {
        return res.status(422).json({ ok: false, error: 'idempotency_mismatch' });
      }

      const r = await W.ingest(channel, payload, { idem });
      res.json({ ok: true, stored: r.stored, ignored: r.ignored });
    } catch (err) {
      console.error(`[Inbound] ${channel}:`, err?.message || err);
      // 500 = يعيد المزوّد الإرسال لاحقاً، والتفرّد يمنع الحفظ مرتين
      res.status(500).json({ ok: false, error: 'internal_error' });
    }
  };
}

router.post('/openwa',   limiter, rawBody, handler('openwa'));
router.post('/chatwoot', limiter, rawBody, handler('chatwoot'));

module.exports = router;
