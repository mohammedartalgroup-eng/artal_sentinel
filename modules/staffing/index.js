/**
 * وحدة «وكيل التوظيف» (modules/staffing) — نقطة الدخول الوحيدة من بقية النظام.
 *
 * ما يعرفه بقية الموقع عن الوحدة هو هذه الدوال الخمس فقط، وكلها لا ترمي:
 *   mountPublic(app)       webhooks الردود + طلبات النقص (في server.js قبل محلّل JSON العام)
 *   mountAdmin(router)     /admin/campaigns وإعداداتها (في routes/admin.js بعد تسجيل الدخول)
 *   sidebarOn()            هل يظهر رابط «حملات التوظيف» في القائمة الجانبية؟
 *   applicantThread(phone) محادثة واتساب للمتقدم (بطاقة في ملفه، تظهر إن وُجدت رسائل)
 *   settingsCard()         سطر حالة لبطاقة الرابط في صفحة الإعدادات العامة
 *
 * حذف المجلد كله، أو فشل تحميله، يعني: لا webhooks، ولا صفحات، ولا رابط، ولا بطاقة —
 * وبقية الموقع يعمل كما كان. والوحدة نفسها مطفأة افتراضياً بثلاثة مفاتيح في صفحتها.
 */

const schema = require('./schema');

let started = false;
function start() {
  if (started) return;
  started = true;
  schema.start();
}

function mountPublic(app) {
  try {
    start();
    app.use('/api/hooks/inbound', require('./routes/inbound'));
    app.use('/api/hooks/staffing-need', require('./routes/need'));
    return true;
  } catch (e) {
    console.error('[Staffing] تعذّر تركيب مسارات الوحدة العامة — الموقع يعمل طبيعياً:', e.message);
    return false;
  }
}

function mountAdmin(router) {
  try {
    start();
    // رابط القائمة الجانبية: يظهر فقط والحملات مفعّلة (إعداد مخبأ لحظات)
    router.use(async (req, res, next) => {
      try { res.locals.campaignsOn = await sidebarOn(); } catch { res.locals.campaignsOn = false; }
      next();
    });
    router.use('/campaigns', require('./routes/admin'));
    return true;
  } catch (e) {
    console.error('[Staffing] تعذّر تركيب صفحات الوحدة — بقية اللوحة تعمل:', e.message);
    return false;
  }
}

async function sidebarOn() {
  try { return await require('./engine').enabled(); } catch { return false; }
}

async function applicantThread(phone) {
  try { return await require('./inbound').thread(phone); } catch { return []; }
}

/** حالة الوحدة لسطر في صفحة الإعدادات العامة — بلا أي سرّ */
async function settingsCard() {
  try {
    const s = await require('./settings').get();
    return {
      ready: schema.state.ok, error: schema.state.error,
      inbound: s.wa_inbound_enabled === 'true', campaigns: s.wa_campaigns_enabled === 'true', link: s.staffing_link_enabled === 'true',
    };
  } catch (e) {
    return { ready: false, error: e.message };
  }
}

// أسرار الوحدة — تُحذف من أي صفحة تعرض جدول الإعدادات العام
const PRIVATE_SETTINGS = require('./settings').PRIVATE;

module.exports = { mountPublic, mountAdmin, sidebarOn, applicantThread, settingsCard, PRIVATE_SETTINGS, state: schema.state };
