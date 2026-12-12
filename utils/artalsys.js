/**
 * artalsys.js — عميل الدفع إلى النظام الأساسي (artalsys.com).
 *
 * الاتجاه المعاكس لـ utils/extCheck.js: ذاك يسأل النظام الأساسي عن متقدم،
 * وهذا يسلّمه موظفاً جديداً بحصيلة رحلة الاستكمال.
 *
 * ⚠️ لا يرمي عند التحميل، وكل تحقق كسول. وغياب الإعداد يعني «زر المزامنة
 *    مخفي» لا «النظام معطّل» — كبقية تكاملات هذا المشروع.
 */

const TIMEOUT_MS = 20000;
const netError = require('./netError');

function baseUrl() {
  return String(process.env.ARTALSYS_URL || 'https://artalsys.com').replace(/\/$/, '');
}

function isConfigured() {
  return Boolean(process.env.ARTALSYS_PUSH_SECRET) && process.env.ARTALSYS_SYNC_ENABLED !== 'false';
}

/**
 * fetch يرمي «fetch failed» أو «The operation was aborted due to timeout» — إنجليزية
 * بلا سبب، وكانت تصل كما هي إلى شاشة الموظف. هنا تُترجم إلى سببها (DNS، رفض
 * اتصال، مهلة…) وتُكتب في السجل مع الزمن، فيُعرف من الخادم أين انكسر الطلب.
 */
async function netFetch(url, init, what) {
  const t0 = Date.now();
  try {
    return await fetch(url, init);
  } catch (e) {
    const d = netError.describe(e);
    console.error(`[ArtalSys] ${what} — ${netError.line(e, t0)}`);
    const err = new Error(`تعذّر الاتصال بالنظام الأساسي: ${d.label}`);
    err.code = d.code;
    throw err;
  }
}

async function call(path, { method = 'GET', body = null, timeout = TIMEOUT_MS } = {}) {
  if (!isConfigured()) throw new Error('تكامل النظام الأساسي غير مهيأ');

  const res = await netFetch(`${baseUrl()}${path}`, {
    method,
    headers: {
      'X-Secret': process.env.ARTALSYS_PUSH_SECRET,
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeout),
  }, `${method} ${path.split('?')[0]}`);

  const text = await res.text();
  const json = parseLenient(text);

  if (!json) {
    throw new Error(`رد غير مفهوم من النظام الأساسي (HTTP ${res.status})`);
  }
  // Laravel يضع نص الاستثناء في message لا error — نوحّدهما حتى تصل الرسالة للموظف
  if (!json.error && json.message && !res.ok) json.error = json.message;
  return { status: res.status, ok: res.ok, json };
}

/**
 * JSON من ردٍّ قد يسبقه ضجيج: تنبيه PHP مطبوع قبل الجسم، أو صفحة خادم كاملة.
 * تجاهل الضجيج هنا هو الفرق بين «أُنشئ الموظف» و«رد غير مفهوم» بعد أن أُنشئ.
 */
function parseLenient(text) {
  const raw = String(text || '');
  try { return JSON.parse(raw); } catch (e) { /* نحاول من أول قوس */ }
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try { return JSON.parse(raw.slice(start, end + 1)); } catch (e) { return null; }
}

/**
 * هل هذا الشخص موظف أصلاً؟ — عبر نقطة الفحص القائمة منذ زمن (extCheck).
 * تُستدعى قبل الإنشاء (فلا نحاول لموظف موجود) وبعد أي فشل (فلا نظن أن ما
 * أُنشئ لم يُنشأ). تعمل بسرّ الفحص لا سرّ الإنشاء لأنها نقطة مختلفة.
 *
 * @returns {{found:boolean, id?:number, status?:any, job_status?:string}}
 */
async function lookupByNationalId(nationalId) {
  const id = String(nationalId || '').replace(/\D/g, '');
  if (id.length !== 10) return { found: false };

  const secret = process.env.EXT_API_SECRET || 'artal@NID%2026';
  const res = await netFetch(`${baseUrl()}/api/employees/check-national-id?national_id=${encodeURIComponent(id)}`, {
    headers: { 'X-Secret': secret, Accept: 'application/json' },
    signal: AbortSignal.timeout(10000),
  }, 'GET /api/employees/check-national-id');
  const json = parseLenient(await res.text());
  if (!res.ok || !json) throw new Error(`تعذّر فحص الهوية في النظام الأساسي (HTTP ${res.status})`);
  return json;
}

// القوائم المغلقة (المسميات، المواقع) — تُخبَّأ خمس دقائق فهي شبه ثابتة
let optionsCache = { at: 0, data: null };

async function options({ fresh = false } = {}) {
  if (!fresh && optionsCache.data && Date.now() - optionsCache.at < 5 * 60 * 1000) {
    return optionsCache.data;
  }
  const r = await call('/api/hooks/onboarding/options');
  if (!r.ok) throw new Error(r.json?.error || `تعذّر جلب القوائم (HTTP ${r.status})`);
  optionsCache = { at: Date.now(), data: r.json };
  return r.json;
}

/**
 * دفع الموظف. dryRun = فحص كامل بلا إنشاء — تستدعيه الواجهة قبل عرض الزر.
 *
 * @returns {{status:number, ok:boolean, json:object}} الرد كما هو: 201 أُنشئ،
 *          409 تعارض (هوية أو جوال)، 422 بيانات ناقصة، 503 الاستقبال مطفأ.
 */
async function pushEmployee(payload, { dryRun = false, actor = null } = {}) {
  return call(`/api/hooks/onboarding/employee${dryRun ? '?dry_run=1' : ''}`, {
    method: 'POST',
    // actor = اسم موظف التوظيف الذي ضغط «إضافة»: يظهر في سجل تعديلات الموظف هناك
    // («إضافة من منصة التوظيف — بواسطة فلان») لأن الطلب يصل بلا مستخدم.
    body: actor ? { ...payload, actor } : payload,
    timeout: dryRun ? TIMEOUT_MS : 45000,
  });
}

/**
 * تحديث قسم واحد من ملف موظف قائم (person | address | bank | employment).
 * dryRun = يُرجع الفرق (الحالي مقابل الجديد) بلا كتابة — تعرضه الواجهة قبل التطبيق.
 * الحمولة تحمل دائماً person.national_id: الطرف الآخر يرفض تحديث ملفٍ بهوية غيره.
 *
 * @returns {{status:number, ok:boolean, json:object}} 200 مع changes، 409 تعارض
 *          (هوية لا تطابق أو جوال لموظف آخر)، 404 لا موظف، 422 بيانات غير صالحة.
 */
async function updateEmployee(employeeId, section, payload, { dryRun = false, actor = null } = {}) {
  return call(`/api/hooks/onboarding/employee/${employeeId}${dryRun ? '?dry_run=1' : ''}`, {
    method: 'PATCH',
    body: actor ? { section, ...payload, actor } : { section, ...payload },
    timeout: dryRun ? TIMEOUT_MS : 45000,
  });
}

/**
 * اعتماد اكتمال ملف موظف أُضيف مؤقتاً من لوحة العمليات — يزيل عنه علامة «مؤقت» هناك.
 * dryRun = يفحص الأساسيات (الاسم، الميلاد، انتهاء الهوية، الآيبان، الجوال) بلا كتابة.
 *
 * @returns {{status:number, ok:boolean, json:object}} 200 اعتُمد، 422 مع missing (ما ينقص)،
 *          409 هوية لا تطابق أو ليس مؤقتاً، 404 لا موظف.
 */
async function completeEmployee(employeeId, nationalId, { dryRun = false } = {}) {
  return call(`/api/hooks/onboarding/employee/${employeeId}/complete${dryRun ? '?dry_run=1' : ''}`, {
    method: 'POST',
    body: { national_id: nationalId },
  });
}

/**
 * اكتملت مرفقات الموظف الأساسية (الهوية، الآيبان) وطابقت الهوية:
 * نظام الموظفين ينشئ الموظف من طلب الإضافة ويرسل له بيانات الدخول. آمن للتكرار.
 *
 * @returns {{status:number, ok:boolean, json:object}} 200 مع employee_id، 409 (هوية لا
 *          تطابق، طلب ملغى، أو جوال/هوية لموظف آخر)، 404 لا طلب.
 */
async function fulfillHireRequest(requestId, nationalId) {
  return call(`/api/hooks/onboarding/hire-request/${requestId}/fulfill`, {
    method: 'POST',
    body: { national_id: nationalId },
    timeout: 45000,
  });
}

/**
 * حدث عن طلب إضافة يراه الجميع هناك: opened | docs | needs_review | link_sent | link_failed.
 * لا يرمي: إخبار الطرف الآخر لا يصح أن يعطّل رحلة المرشح.
 */
async function hireRequestEvent(requestId, type, data = {}) {
  try {
    if (!isConfigured() || !requestId) return null;
    return await call(`/api/hooks/onboarding/hire-request/${requestId}/event`, {
      method: 'POST',
      body: { type, ...data },
      timeout: 10000,
    });
  } catch (e) {
    console.error(`[ArtalSys] hire-request event ${type} #${requestId}: ${e.message}`);
    return null;
  }
}

/**
 * رفع مرفق واحد إلى ملف الموظف.
 *
 * ملف لكل نداء: حدود الرفع في الطرف الآخر معلومة (10MB للملف)، وفشل ملف لا
 * يُسقط البقية. و`sourceDocumentId` يمنع التكرار عند إعادة الضغط — الطرف الآخر
 * يفحصه ويرد المرفق القائم بدل إنشاء نسخة ثانية.
 */
async function uploadAttachment(employeeId, { buffer, fileName, mime, category, title, notes, sourceDocumentId }) {
  if (!isConfigured()) throw new Error('تكامل النظام الأساسي غير مهيأ');

  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mime || 'application/octet-stream' }), fileName);
  form.append('category', category);
  if (title) form.append('title', title);
  if (notes) form.append('notes', notes);
  if (sourceDocumentId != null) form.append('source_document_id', String(sourceDocumentId));

  const res = await netFetch(`${baseUrl()}/api/hooks/onboarding/employee/${employeeId}/attachment`, {
    method: 'POST',
    headers: { 'X-Secret': process.env.ARTALSYS_PUSH_SECRET, Accept: 'application/json' },
    body: form,
    signal: AbortSignal.timeout(60000),
  }, `POST /api/hooks/onboarding/employee/${employeeId}/attachment`);

  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* ليس JSON */ }
  if (!json) throw new Error(`رد غير مفهوم عند رفع المرفق (HTTP ${res.status})`);

  return { status: res.status, ok: res.ok, json };
}

/**
 * نموذج «طلب تغيير رقم الحساب البنكي» موقّعاً — يعبّئه النظام الأساسي من القالب نفسه
 * الذي يعبّئه تطبيق الموظف، ويُرجعه PDF دون أن يحفظ شيئاً عنده.
 *
 * @returns {Promise<Buffer>} الملف، أو يرمي بسبب مفهوم بالعربية
 */
async function renderBankChangeForm(body) {
  if (!isConfigured()) throw new Error('تكامل النظام الأساسي غير مهيأ');

  const res = await netFetch(`${baseUrl()}/api/hooks/onboarding/bank-change-form`, {
    method: 'POST',
    headers: {
      'X-Secret': process.env.ARTALSYS_PUSH_SECRET,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(45000),
  }, 'POST /api/hooks/onboarding/bank-change-form');

  const type = String(res.headers.get('content-type') || '');
  const buffer = Buffer.from(await res.arrayBuffer());
  if (res.ok && type.includes('application/pdf') && buffer.subarray(0, 4).toString() === '%PDF') {
    return buffer;
  }

  const json = parseLenient(buffer.toString('utf8'));
  const first = json?.errors ? Object.values(json.errors).flat()[0] : null;
  throw new Error(first || json?.error || json?.message || `تعذّر إصدار النموذج (HTTP ${res.status})`);
}

module.exports = { isConfigured, baseUrl, options, pushEmployee, uploadAttachment, lookupByNationalId, parseLenient, renderBankChangeForm, updateEmployee, completeEmployee, fulfillHireRequest, hireRequestEvent };
