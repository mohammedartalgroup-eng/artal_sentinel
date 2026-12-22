/**
 * chatwoot.js
 * عميل خفيف لـ Chatwoot Application API — إرسال قوالب واتساب المعتمدة
 * عبر صناديق واتساب المربوطة في النسخة المستضافة ذاتياً (Twilio أو
 * واتساب مباشر). الصندوق المُرسِل يُختار من الإعدادات («قناة الإرسال»)،
 * وCHATWOOT_INBOX_ID هو الافتراضي حين لا اختيار محفوظ.
 *
 * لماذا fetch مباشرة بدل حزمة؟ نفس منطق utils/google.js: أربعة نداءات REST
 * فقط، وصفر اعتماديات جديدة ⇒ لا npm install يدوي على الخادم بعد النشر.
 *
 * ⚠️ عزل: هذا الملف لا يرمي عند التحميل إطلاقاً — كل تحقق كسول داخل
 *    isConfigured()، حتى لا يمنع غياب متغير بيئة إقلاع النظام.
 *
 * ⚠️ قاعدة واتساب: خارج نافذة الـ 24 ساعة لا تمر إلا رسالة قالب معتمد
 *    (Approved). لذلك كل الإرسال هنا يمر عبر template_params — ولا نرسل
 *    رسالة حرّة أبداً.
 */

const TIMEOUT_MS = 12000;
const netError = require('./netError');   // اسم الفشل الشبكي الحقيقي بدل «انتهت المهلة» للكل

class ChatwootError extends Error {
  constructor(message, code = 'HTTP', status = null, body = null) {
    super(message);
    this.name = 'ChatwootError';
    this.code = code;              // NOT_CONFIGURED | TIMEOUT | HTTP | NO_SOURCE
    this.status = status;
    this.body = body;
  }
}

// ─── الإعداد ─────────────────────────────────────────────────────────────────
const cfg = () => ({
  host:    String(process.env.CHATWOOT_HOST || '').trim().replace(/\/+$/, ''),
  account: String(process.env.CHATWOOT_ACCOUNT_ID || '').trim(),
  inbox:   parseInt(process.env.CHATWOOT_INBOX_ID, 10),
  token:   String(process.env.CHATWOOT_API_TOKEN || '').trim(),
});

function isConfigured() {
  const c = cfg();
  return Boolean(c.host && c.account && Number.isFinite(c.inbox) && c.inbox > 0 && c.token);
}

function requireConfigured() {
  if (!isConfigured()) {
    throw new ChatwootError('تكامل Chatwoot غير مهيأ — راجع متغيرات البيئة', 'NOT_CONFIGURED');
  }
}

/**
 * الصندوق المُرسِل الفعلي: اختيار «قناة الإرسال» المحفوظ في الإعدادات، وإلا
 * صندوق .env. كل الإرسال والقوالب تمر من هنا حتى لا تقرأ دالةٌ القالب من
 * صندوق وتُرسل أخرى من صندوق آخر.
 */
function inboxFor(settings) {
  const chosen = parseInt(settings?.wa_inbox_id, 10);
  return Number.isFinite(chosen) && chosen > 0 ? chosen : cfg().inbox;
}

// ملخّص آمن للعرض في صفحة الإعدادات — بلا أي جزء من الرمز السري
function status() {
  const c = cfg();
  return {
    configured: isConfigured(),
    host: c.host || '',
    account: c.account || '',
    inbox: Number.isFinite(c.inbox) ? c.inbox : null,
    hasToken: Boolean(c.token),
  };
}

// 05XXXXXXXX → +9665XXXXXXXX (صيغة E.164 التي يطلبها Chatwoot)
function toE164(phone) {
  const d = String(phone || '').replace(/\D/g, '');
  if (/^05\d{8}$/.test(d))   return `+966${d.slice(1)}`;
  if (/^5\d{8}$/.test(d))    return `+966${d}`;
  if (/^9665\d{8}$/.test(d)) return `+${d}`;
  if (/^009665\d{8}$/.test(d)) return `+${d.slice(2)}`;
  return d.length >= 10 ? `+${d}` : '';
}

// ─── نداء عام ────────────────────────────────────────────────────────────────
//  idempotent:true فقط للقراءة. لا يُعاد POST /messages أبداً — إعادة بعد
//  timeout قد تُرسل رسالتين للمتقدم (ويُحاسَب عليهما في Twilio).
async function cwfetch(path, { method = 'GET', body, idempotent = false, retried = false, op = '' } = {}) {
  requireConfigured();
  const c = cfg();
  let res;
  const t0 = Date.now();
  try {
    res = await fetch(`${c.host}/api/v1/accounts/${c.account}${path}`, {
      method,
      headers: { api_access_token: c.token, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    // المهلة الحقيقية وفشل DNS ورفض الاتصال كانت كلها «انتهت المهلة» — فلا يُعرف
    // من السجل أين انكسر الطلب. الآن يُكتب السبب والزمن، ويُميَّز TIMEOUT عن NETWORK.
    const d = netError.describe(e);
    console.error(`[Chatwoot] ${op || method} ${path.split('?')[0]} — ${netError.line(e, t0)}`);
    throw new ChatwootError(`تعذّر الاتصال بـ Chatwoot: ${d.label}`, d.isTimeout ? 'TIMEOUT' : 'NETWORK');
  }

  if ((res.status === 429 || res.status >= 500) && idempotent && !retried) {
    await new Promise(r => setTimeout(r, 700));
    return cwfetch(path, { method, body, idempotent, retried: true, op });
  }

  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) {
    const msg = data?.message || data?.error || data?.errors?.[0] || `Chatwoot HTTP ${res.status}`;
    console.error(`[Chatwoot] HTTP ${res.status} ${op} — ${msg}`);
    throw new ChatwootError(String(msg), 'HTTP', res.status, data);
  }
  return data;
}

// الاستجابات تختلف بين الإصدارات: payload قد تكون الكائن نفسه أو { contact: {...} }
const unwrapContact = (d) => d?.payload?.contact || d?.payload || d || null;

function sourceIdFor(contact, inboxId) {
  const boxes = contact?.contact_inboxes || [];
  const mine = boxes.find(b => Number(b?.inbox?.id ?? b?.inbox_id) === Number(inboxId));
  return mine?.source_id || null;
}

// ─── صناديق واتساب ───────────────────────────────────────────────────────────
//  قائمة «قناة الإرسال» في الإعدادات تُبنى من Chatwoot نفسه لا من أرقام مكتوبة
//  عندنا: رقم ثالث يُربط لاحقاً يظهر وحده بلا نشر جديد.
const isWhatsAppInbox = (b) =>
  b?.channel_type === 'Channel::Whatsapp' ||
  (b?.channel_type === 'Channel::TwilioSms' && b?.medium === 'whatsapp');

let inboxCache = { at: 0, list: null };

/** @returns {{id:number, name:string, phone:string, provider:string}[]} */
async function listWhatsAppInboxes({ fresh = false } = {}) {
  if (!fresh && inboxCache.list && Date.now() - inboxCache.at < TPL_TTL_MS) return inboxCache.list;
  const data = await cwfetch('/inboxes', { idempotent: true, op: 'inboxes' });
  const all = data?.payload || data || [];
  const list = (Array.isArray(all) ? all : []).filter(isWhatsAppInbox).map(b => ({
    id: Number(b.id),
    name: String(b.name || '').trim(),
    phone: String(b.phone_number || '').replace(/^whatsapp:/, ''),
    provider: b.channel_type === 'Channel::TwilioSms' ? 'twilio' : String(b.provider || 'whatsapp'),
  }));
  inboxCache = { at: Date.now(), list };
  return list;
}

// ─── القوالب المتزامنة ───────────────────────────────────────────────────────
//  Chatwoot يحتفظ بنسخة من القوالب المعتمدة على كل صندوق، وتُحدَّث بزر
//  «Sync Templates». نقرأها لسببين:
//   • بناء نص الرسالة من القالب المعتمد نفسه بدل نسخة مكتوبة يدوياً تتقادم.
//   • التحقق من عدد المتغيّرات قبل الإرسال، فلا نقع في الخطأ #132000.
//  قالب غير مزامَن ⇒ يرفضه Chatwoot بـ «Template not found»، ونكشفه مبكراً
//  برسالة عربية تشرح الحل بدل خطأ غامض بعد الإرسال.

//
//  ⚠️ شكل القوالب يختلف بنوع الصندوق، فنوحّده إلى { name, language, body }:
//   • Twilio          ← content_templates.templates: { friendly_name, body }
//   • واتساب المباشر  ← message_templates: { name, components: [{ type:'BODY', text }] }
//  والمخبّأ بمفتاح الصندوق: القالب المعتمد على رقم قد يغيب عن الآخر.

const tplCache = new Map();          // inboxId → { at, list }
const TPL_TTL_MS = 5 * 60 * 1000;

function normalizeTemplates(box) {
  if (Array.isArray(box?.message_templates)) {
    return box.message_templates.map(t => ({
      ...t,
      body: String((t?.components || []).find(c => String(c?.type).toUpperCase() === 'BODY')?.text || ''),
    }));
  }
  return box?.content_templates?.templates || [];
}

async function listTemplates({ fresh = false, inbox } = {}) {
  const id = inbox || cfg().inbox;
  const hit = tplCache.get(id);
  if (!fresh && hit && Date.now() - hit.at < TPL_TTL_MS) return hit.list;
  const data = await cwfetch(`/inboxes/${id}`, { idempotent: true, op: 'inbox' });
  const list = normalizeTemplates(data?.payload || data || {});
  tplCache.set(id, { at: Date.now(), list });
  return list;
}

const tplName = (t) => String(t?.name || t?.friendly_name || '').trim();

/** يبحث بالاسم واللغة — واللغة اختيارية لأن بعض الحسابات تسجّل لغة واحدة فقط */
async function findTemplate(name, language, opts = {}) {
  const want = String(name || '').trim().toLowerCase();
  if (!want) return null;

  const match = (list) => list.filter(t => tplName(t).toLowerCase() === want);

  let byName = match(await listTemplates(opts));

  // ⚠️ القالب المعتمد للتو: النسخة المخبّأة عمرها خمس دقائق، وهي بالضبط
  //    اللحظة التي يضغط فيها الموظف الزر بعد «Sync Templates». عدم العثور
  //    عليه ليس نتيجةً نهائية — نُعيد الجلب متجاوزين المخبّأ قبل أن نيأس.
  if (!byName.length && !opts.fresh) {
    byName = match(await listTemplates({ ...opts, fresh: true }));
  }
  if (!byName.length) return null;

  const lang = String(language || '').trim();
  return byName.find(t => String(t.language || '').trim() === lang) || byName[0];
}

/** أسماء القوالب المتزامنة — لرسائل الخطأ: «الموجود عندك هو…» */
async function templateNames(opts = {}) {
  try {
    return (await listTemplates(opts)).map(tplName).filter(Boolean);
  } catch (e) {
    return [];
  }
}

/** عدد المتغيّرات الفريدة في نص القالب — مصدر الحقيقة لعدّ processed_params */
function templateVarCount(tpl) {
  const found = String(tpl?.body || '').match(/\{\{\s*(\d+)\s*\}\}/g) || [];
  return new Set(found.map(x => x.replace(/\D/g, ''))).size;
}

/** نص القالب بعد تعبئة {{n}} من processed_params — هو ما يصل المتقدم فعلاً */
function renderTemplate(tpl, params) {
  const p = params || {};
  return String(tpl?.body || '').replace(/\{\{\s*(\d+)\s*\}\}/g, (m, n) => (p[n] != null ? p[n] : m));
}

/**
 * القالب كاملاً نصاً حراً — لمزوّد بلا قوالب (utils/openwa.js) يرسل ما يُعرض هنا
 * حرفياً: العنوان النصي والمتن والتذييل. أزرار الرد السريع تُسقط عمداً — الرسالة
 * نفسها على المزوّدين بلا أزرار، ويرد المتقدم كتابةً.
 *
 * عنوان بمتغيّر يُسقط: متغيّراته ليست ضمن processed_params فلا قيمة له عندنا.
 * قوالب Twilio بلا components، فتعود متناً وحده كما في renderTemplate.
 * params ناقصة تُبقي {{n}} مكانها — كذا تُبنى معاينة الإرسال في صفحة المتقدم.
 */
function renderFullText(tpl, params) {
  const comps = Array.isArray(tpl?.components) ? tpl.components : [];
  const part = (type) => comps.find(c => String(c?.type).toUpperCase() === type);

  const header = part('HEADER');
  const head = String(header?.format || 'TEXT').toUpperCase() === 'TEXT' ? String(header?.text || '').trim() : '';
  const footer = String(part('FOOTER')?.text || '').trim();

  return [
    head && !/\{\{/.test(head) ? `*${head}*` : '',
    renderTemplate(tpl, params).trim(),
    footer ? `_${footer}_` : '',
  ].filter(Boolean).join('\n\n');
}

// ─── جهة الاتصال ─────────────────────────────────────────────────────────────
/**
 * يبحث عن جهة الاتصال بالرقم، وينشئها إن لم توجد، ويضمن ارتباطها بصندوقنا.
 * @returns {{contactId:number, sourceId:string}}
 */
async function ensureContact({ name, phone, inbox }) {
  const inboxId = inbox || cfg().inbox;
  const e164 = toE164(phone);
  if (!e164) throw new ChatwootError('رقم جوال غير صالح لصيغة E.164', 'HTTP');

  // 1) بحث — نتجنّب إنشاء نسخة مكرّرة لجهة اتصال موجودة
  let contact = null;
  try {
    const found = await cwfetch(`/contacts/search?q=${encodeURIComponent(e164)}`, {
      idempotent: true, op: 'searchContact',
    });
    const list = found?.payload || [];
    contact = list.find(x => toE164(x?.phone_number) === e164) || null;
  } catch (e) {
    if (e.code === 'TIMEOUT' || e.code === 'NETWORK') throw e;   // انقطاع شبكة — لا نُنشئ نسخة مكرّرة على العمياء
    console.error('[Chatwoot] search:', e.message);
  }

  // 2) إنشاء عند الحاجة — التعارض (رقم موجود) يُعالَج ببحث ثانٍ لا بخطأ
  if (!contact) {
    try {
      const created = await cwfetch('/contacts', {
        method: 'POST', op: 'createContact',
        body: { inbox_id: inboxId, name: String(name || '').trim() || e164, phone_number: e164 },
      });
      contact = unwrapContact(created);
    } catch (e) {
      if (e.status !== 422) throw e;
      const again = await cwfetch(`/contacts/search?q=${encodeURIComponent(e164)}`, {
        idempotent: true, op: 'searchContact(retry)',
      });
      contact = (again?.payload || []).find(x => toE164(x?.phone_number) === e164) || null;
      if (!contact) throw e;
    }
  }

  const contactId = contact?.id;
  if (!contactId) throw new ChatwootError('تعذّر تحديد جهة الاتصال في Chatwoot', 'HTTP');

  // 3) source_id هو مفتاح المحادثة في هذا الصندوق تحديداً — قد يغيب إن أُنشئت
  //    جهة الاتصال سابقاً من صندوق آخر، فنربطها بصندوقنا صراحةً.
  //    ⚠️ يُقرأ من الرد دائماً ولا يُبنى يدوياً: صيغته تختلف بين الصناديق
  //    (Twilio: whatsapp:+9665… — واتساب المباشر: 9665… بلا + ولا بادئة).
  let sourceId = sourceIdFor(contact, inboxId);
  if (!sourceId) {
    const linked = await cwfetch(`/contacts/${contactId}/contact_inboxes`, {
      method: 'POST', op: 'linkInbox', body: { inbox_id: inboxId },
    });
    sourceId = linked?.source_id || linked?.payload?.source_id || null;
  }
  if (!sourceId) throw new ChatwootError('تعذّر ربط جهة الاتصال بصندوق واتساب', 'NO_SOURCE');

  return { contactId, sourceId };
}

// ─── المحادثة ────────────────────────────────────────────────────────────────
// نُعيد استخدام محادثة مفتوحة إن وُجدت — كل إشعار في محادثة جديدة يُغرق
// صندوق الوكلاء بمحادثات لمتقدم واحد.
async function findOpenConversation(contactId, inboxId) {
  try {
    const data = await cwfetch(`/contacts/${contactId}/conversations`, {
      idempotent: true, op: 'listConversations',
    });
    const list = data?.payload || data || [];
    const mine = (Array.isArray(list) ? list : [])
      .filter(cv => Number(cv?.inbox_id) === Number(inboxId) && cv?.status !== 'resolved');
    mine.sort((a, b) => (b?.id || 0) - (a?.id || 0));
    return mine[0]?.id || null;
  } catch (e) {
    console.error('[Chatwoot] conversations:', e.message);
    return null;                 // الفشل هنا يعني «أنشئ محادثة جديدة» لا إفشال الإرسال
  }
}

/**
 * إرسال رسالة قالب واتساب معتمد.
 *
 * @param {object}  a
 * @param {string}  a.name      اسم المتقدم (لإنشاء جهة الاتصال)
 * @param {string}  a.phone     جوال المتقدم بأي صيغة محلية
 * @param {string}  a.content   النص المُعرَّض — ما يظهر داخل Chatwoot للوكلاء
 * @param {object}  a.template  { name, language, category, processed_params }
 * @param {number}  [a.inbox]   الصندوق المُرسِل (inboxFor) — الافتراضي صندوق .env
 * @returns {{conversationId:number, messageId:number|null, since:number}}
 *          since = لحظة بدء الإرسال، يحتاجها messageStatus حين يغيب messageId
 */
async function sendTemplate({ name, phone, content, template, inbox }) {
  requireConfigured();
  const inboxId = inbox || cfg().inbox;
  const since = Date.now();
  if (!template?.name || !template?.language) {
    throw new ChatwootError('قالب واتساب غير مكتمل الإعداد (الاسم أو اللغة)', 'NOT_CONFIGURED');
  }

  const { contactId, sourceId } = await ensureContact({ name, phone, inbox: inboxId });

  const template_params = {
    name:     template.name,
    category: template.category || 'UTILITY',
    language: template.language,
    processed_params: template.processed_params || {},
  };

  const existing = await findOpenConversation(contactId, inboxId);
  if (existing) {
    const msg = await cwfetch(`/conversations/${existing}/messages`, {
      method: 'POST', op: 'sendMessage',
      body: { content, message_type: 'outgoing', template_params },
    });
    return { conversationId: existing, messageId: msg?.id || null, since };
  }

  // محادثة + رسالة في نداء واحد — يقلّل فرصة بقاء محادثة فارغة عند الانقطاع
  const conv = await cwfetch('/conversations', {
    method: 'POST', op: 'createConversation',
    body: {
      source_id: sourceId,
      inbox_id: inboxId,
      contact_id: contactId,
      status: 'open',
      message: { content, template_params },
    },
  });
  return { conversationId: conv?.id || null, messageId: null, since };
}

// ─── حالة الرسالة بعد الإرسال ────────────────────────────────────────────────
/**
 * ⚠️ قبول Chatwoot للطلب (HTTP 200) ليس تسليماً: الرسالة تُسلَّم للمزوّد في
 *    الخلفية، ورفضه — أو رفض ميتا — يصل بعد 10–15 ثانية ويُكتب على الرسالة
 *    نفسها (status=failed + external_error). هذه القراءة هي الطريقة الوحيدة
 *    لمعرفته.
 *
 * @param {{conversationId:number, messageId:number|null, since:number}} sent ناتج sendTemplate
 * @returns {{status:string, error:string}|null}  null = لم نعثر على الرسالة
 */
async function messageStatus({ conversationId, messageId, since }) {
  if (!conversationId) return null;
  const data = await cwfetch(`/conversations/${conversationId}/messages`, {
    idempotent: true, op: 'messageStatus',
  });
  const outgoing = (data?.payload || []).filter(m => m?.message_type === 1);
  // محادثة أُنشئت مع رسالتها في نداء واحد لا تُعيد رقم الرسالة — نأخذ أول
  // صادرة منذ لحظة الإرسال (مع هامش لفرق الساعتين)
  const msg = messageId
    ? outgoing.find(m => m.id === messageId)
    : outgoing.find(m => (m.created_at || 0) * 1000 >= (since || 0) - 5000);
  if (!msg) return null;
  return {
    status: String(msg.status || ''),
    error: String(msg.content_attributes?.external_error || '').trim(),
  };
}

// ─── webhooks الحساب (الردود الواردة) ────────────────────────────────────────
//  Chatwoot يوقّع كل webhook بسرّ يولّده هو عند الإنشاء ويعيده في الاستجابة
//  (و في القائمة). لا يرسل شيئاً لأي متقدم — قراءة وإنشاء فقط.
async function listWebhooks() {
  const d = await cwfetch('/webhooks', { idempotent: true, op: 'webhooks list' });
  const list = d?.payload?.webhooks || d?.payload || [];
  return Array.isArray(list) ? list : [];
}

/** @returns {Promise<{id:number, secret:string}>} */
async function createWebhook({ url, subscriptions, name = 'artal-sentinel inbound' }) {
  const d = await cwfetch('/webhooks', {
    method: 'POST', op: 'webhook create',
    body: { webhook: { url, name, subscriptions } },
  });
  const w = d?.payload?.webhook || d?.payload || d;
  if (!w?.id || !w?.secret) throw new ChatwootError('لم يُرجع Chatwoot رقم الـ webhook أو سرّه', 'HTTP');
  return { id: w.id, secret: String(w.secret) };
}

// ─── نص حرّ داخل محادثة قائمة (لوحدة وكيل التوظيف) ───────────────────────────
//  الاستثناء الوحيد لقاعدة «لا نص حر» في رأس الملف: ردٌّ على متقدم كتب لنا للتو،
//  داخل نافذة الـ 24 ساعة التي يفتحها رده. المستدعي (modules/staffing/channel.js)
//  يتحقق من النافذة قبل النداء، ولا محادثة مفتوحة = لا إرسال (لا تُنشأ محادثة بنص حر).
async function sendText({ name, phone, content, inbox }) {
  requireConfigured();
  const inboxId = inbox || cfg().inbox;
  const since = Date.now();
  const { contactId } = await ensureContact({ name, phone, inbox: inboxId });
  const conv = await findOpenConversation(contactId, inboxId);
  if (!conv) throw new ChatwootError('لا محادثة مفتوحة مع هذا الرقم — لا يُرسل نص حر خارجها', 'NO_CONVERSATION');
  const msg = await cwfetch(`/conversations/${conv}/messages`, {
    method: 'POST', op: 'sendText', body: { content, message_type: 'outgoing' },
  });
  return { provider: 'chatwoot', conversationId: conv, messageId: msg?.id || null, since };
}

module.exports = {
  ChatwootError, isConfigured, status, inboxFor, toE164, ensureContact, sendTemplate, messageStatus,
  listWhatsAppInboxes, listTemplates, findTemplate, templateNames, templateVarCount, renderTemplate, renderFullText,
  listWebhooks, createWebhook, sendText,
};
