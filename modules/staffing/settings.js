/**
 * settings.js — كل إعدادات وحدة «وكيل التوظيف» في مكان واحد.
 *
 * تُحفظ في جدول settings العام (مفتاح/قيمة) لكن بأسماء تخص الوحدة وحدها، ولا
 * تقرأ الوحدة من إعدادات غيرها إلا ما يلزم للإرسال (اسم الشركة، قوالب القائمة).
 * وتُعدَّل من صفحة الوحدة فقط (/admin/campaigns/settings) — لا من صفحة الإعدادات العامة.
 *
 * القاعدة: كل مفتاح تشغيل مطفأ افتراضياً. ثلاثة مفاتيح رئيسية مستقلة:
 *   wa_inbound_enabled    استقبال ردود واتساب (قراءة وحفظ فقط)
 *   wa_campaigns_enabled  الحملات (الإرسال للمتقدمين)
 *   staffing_link_enabled الربط مع النظام الرئيسي (استقبال طلبات النقص وإبلاغه بالتقدم)
 * وتحت الحملات مفاتيح فرعية لكل أتمتة، كلها مطفأة حتى يشغّلها المدير.
 */

const DEFAULTS = {
  // المفاتيح الرئيسية
  wa_inbound_enabled: 'false',
  wa_campaigns_enabled: 'false',
  staffing_link_enabled: 'false',

  // قناة الحملات — مستقلة عن «مزوّد الإرسال» للإشعارات
  wa_campaign_provider: '',       // '' = نفس مزوّد الإشعارات | openwa | chatwoot
  wa_campaign_inbox_id: '',       // صندوق Chatwoot للحملات ('' = صندوق الإشعارات)
  wa_campaign_session: '',        // جلسة OpenWA مخصصة للحملات ('' = أرقام المتقدمين بالترتيب)
  campaign_daily_cap: '150',      // رسائل جماعية (أولى وتذكير) في كل 24 ساعة لكل الحملات
  campaign_send_from: '09:00',
  campaign_send_to: '21:00',
  campaign_last_send_ms: '0',     // قفل المباعدة بين الرسائل (يتقاسمه أكثر من نسخة)

  // الأتمتة — كلها مطفأة
  campaign_auto_approve: 'false', // حملة من النظام الرئيسي ترسل موجتها الأولى بلا اعتماد
  campaign_auto_waves: 'false',   // موجة تالية تلقائياً إن لم يكتمل العدد
  campaign_wave_wait_h: '24',
  campaign_reminders: 'false',    // تذكير واحد لمن لم يرد
  campaign_no_reply_h: '24',
  campaign_booking: 'false',      // عرض 3 مواعيد للمهتم وحجز ما يختاره
  campaign_interviewers: '',      // المقابِلون الافتراضيون (بريد، بفواصل)
  campaign_docs_on_pass: 'false', // رابط المرفقات الأساسية لمن نجح في المقابلة
  campaign_replies: 'false',      // ردود قصيرة معتمدة (شكر، تأكيد إيقاف، تحويل لموظف)
  campaign_close_msg: 'false',    // رسالة «اكتمل العدد» لمن بقي في منتصف الطريق
  campaign_handoff_detect: 'true',// رسالة يدوية من رقمنا = موظف تولّى المحادثة فيتوقف الوكيل عنه

  // الذكاء الاصطناعي — يصنّف النص الحر فقط، ولا يكتب للمتقدم شيئاً
  campaign_ai_enabled: 'false',
  campaign_ai_min_conf: '0.7',
  campaign_ai_daily_cap: '300',

  // جروب الإدارة على OpenWA: ملخص يومي وإنذار انفصال الرقم
  campaign_group_chat: '',        // …@g.us
  campaign_digest_enabled: 'false',
  campaign_digest_at: '08:00',
  campaign_digest_last: '',
  campaign_alerts_enabled: 'false',

  // نصوص الرسائل — فارغ = النص الافتراضي في texts.js
  campaign_txt_first: '', campaign_txt_reminder: '', campaign_txt_slots: '', campaign_txt_booked: '',
  campaign_txt_answer: '', campaign_txt_handoff: '', campaign_txt_declined: '', campaign_txt_optout: '',
  campaign_txt_closed: '', campaign_txt_noslots: '',
};

// أسرار لا تُعرض في أي صفحة ولا تُمرَّر لقالب
const PRIVATE = ['wa_inbound_owa_secret', 'wa_inbound_cw_secret'];

const db = require('../../database/db');

let cache = { at: 0, value: null };
/** إعدادات الموقع كلها (مخبأة 15 ثانية) مع الافتراضي لما لم يُحفظ بعد */
async function get() {
  if (cache.value && Date.now() - cache.at < 15000) return cache.value;
  const s = await db.getSettings();
  cache = { at: Date.now(), value: { ...DEFAULTS, ...s } };
  return cache.value;
}
/** قراءة طازجة بلا مخبأ — للدورة التي تقرر الإرسال */
async function fresh() {
  const s = await db.getSettings();
  cache = { at: Date.now(), value: { ...DEFAULTS, ...s } };
  return cache.value;
}
function invalidate() { cache.at = 0; }

const on = (s, k) => s[k] === 'true';
const int = (s, k, min, max) => {
  const n = Number.parseInt(s[k], 10);
  const d = Number.parseInt(DEFAULTS[k], 10);
  const v = Number.isInteger(n) ? n : d;
  return Math.min(max, Math.max(min, v));
};
const num = (s, k, min, max) => {
  const n = Number(s[k]);
  const v = Number.isFinite(n) ? n : Number(DEFAULTS[k]);
  return Math.min(max, Math.max(min, v));
};

module.exports = { DEFAULTS, PRIVATE, get, fresh, invalidate, on, int, num };
