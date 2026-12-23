/**
 * texts.js — نصوص رسائل الوكيل. كل ما يصل المتقدم من الوكيل نصٌّ من هنا بمتغيرات
 * ثابتة: النموذج اللغوي لا يكتب للمتقدم شيئاً من عنده.
 *
 * كل نص قابل للتعديل من صفحة إعدادات الوحدة (campaign_txt_<key>)، والفارغ = الافتراضي.
 * المتغيرات: {name} الاسم الأول · {company} الشركة · {city} · {job} المسمّى · {site} الموقع
 *            {slots} قائمة المواعيد · {answer} جواب من بطاقة الموقع
 *
 * ⚠️ رسالة أولى عبر Chatwoot لا تمر من هنا: خارج نافذة الـ 24 ساعة لا يقبل واتساب إلا
 *    قالباً معتمداً عند Meta، فتُرسل بقالب «التحقق من الجاهزية» القائم.
 */

const DEFAULT_TEXTS = {
  first:
    'السلام عليكم {name}، معك فريق التوظيف في {company}.\n' +
    'لدينا شاغر {job} في {city} قريب من حيّك.\n' +
    'هل أنت جاهز للعمل؟ رد بـ:\n1) نعم، أنا جاهز\n2) لا أرغب حالياً',
  reminder:
    'تذكير من فريق التوظيف في {company}: ما زال لدينا شاغر {job} في {city}.\n' +
    'رد بـ 1 إن كنت جاهزاً، أو 2 إن كنت لا ترغب حالياً.',
  slots:
    'شكراً {name}. اختر موعد المقابلة (أونلاين عبر Google Meet) بالرد برقمه:\n{slots}\n' +
    'وإن لم يناسبك أي منها اكتب «غير مناسب».',
  booked: 'تم حجز مقابلتك ✓ تصلك تفاصيلها ورابطها في رسالة الآن.',
  answer: '{answer}\n\nهل ما زلت مهتماً بالشاغر؟ رد بـ 1 نعم أو 2 لا.',
  handoff: 'شكراً لك، سيتواصل معك أحد موظفي التوظيف قريباً.',
  declined: 'شكراً لوقتك {name}. طلبك محفوظ لدينا ونتواصل معك في فرصة قادمة.',
  optout: 'تم إيقاف رسائل التوظيف لهذا الرقم. نعتذر عن الإزعاج.',
  closed: 'نعتذر {name}، اكتمل العدد المطلوب لهذا الموقع. طلبك محفوظ لدينا ونتواصل معك في أقرب فرصة.',
  noslots: 'شكراً {name}. سيتواصل معك أحد موظفي التوظيف لتحديد موعد المقابلة.',
};

const LABELS = {
  first: 'الرسالة الأولى (OpenWA فقط)', reminder: 'التذكير (OpenWA فقط)', slots: 'عرض المواعيد',
  booked: 'تأكيد الحجز', answer: 'جواب سؤال من بطاقة الموقع', handoff: 'التحويل لموظف',
  declined: 'شكر لمن اعتذر', optout: 'تأكيد إيقاف الرسائل', closed: 'اكتمل العدد', noslots: 'لا مواعيد متاحة',
};

const KEYS = Object.keys(DEFAULT_TEXTS);
const MAX_LEN = 1000;

function firstName(full) {
  return String(full || '').trim().split(/\s+/)[0] || '';
}

/** نص المفتاح من الإعدادات أو الافتراضي، بعد تعويض المتغيرات */
function render(settings, key, vars = {}) {
  const custom = String(settings?.[`campaign_txt_${key}`] || '').trim();
  const tpl = custom || DEFAULT_TEXTS[key] || '';
  const v = {
    name: firstName(vars.name), company: String(settings?.company_name || 'أرتال للحراسات الأمنية'),
    city: vars.city || '', job: vars.job || 'حارس أمن', site: vars.site || '', slots: vars.slots || '', answer: vars.answer || '',
  };
  return tpl.replace(/\{(name|company|city|job|site|slots|answer)\}/g, (_, k) => v[k])
    .replace(/[ \t]+\n/g, '\n').replace(/ {2,}/g, ' ').trim();
}

module.exports = { DEFAULT_TEXTS, LABELS, KEYS, MAX_LEN, render, firstName };
