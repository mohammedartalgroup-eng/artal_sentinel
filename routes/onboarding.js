/**
 * onboarding.js — «استكمال ملف الموظف» (ميزة تجريبية تعمل جانبياً).
 *
 * تعمل بجوار نظام التوظيف لا داخله:
 *   • رابط عام مستقل      /onboarding/<token>        — لا علاقة له بـ /apply.
 *   • واجهة إدارية مستقلة  /admin/onboarding/view/:id — صفحة منفصلة يفتحها زر
 *     صغير في صفحة تفاصيل المتقدم.
 *   • جداول مستقلة، مجلد رفع مستقل، ولا كتابة إطلاقاً في جدول applicants.
 *
 * لماذا لا نكتب في applicants؟ لأن هذه بيانات مرشَّحة لم يعتمدها بشر بعد:
 * النموذج يقترح، والقواعد تتحقق، والمرشح يؤكّد، ثم يقرّر HR نقلها. حتى ذلك
 * الحين هي «بيانات رحلة» لا «بيانات موظف» — وخلط الاثنين هو ما يجعل أخطاء
 * الاستخراج تتسرّب إلى النظام الرسمي بلا رجعة.
 */

const express = require('express');
const crypto  = require('crypto');
const path    = require('path');
const fs      = require('fs');
const rateLimit = require('express-rate-limit');

const ob      = require('../database/onboarding-db');
const db      = ob.db;
const rules   = require('../utils/docRules');
const ocr     = require('../utils/visionOcr');
const ai      = require('../utils/aiExtract');
const { processDocument } = require('../utils/docPipeline');
const upload  = require('../middleware/onboardingUpload');
const emp     = require('../utils/employmentFields');
const artalsys = require('../utils/artalsys');
const payloadBuilder = require('../utils/employeePayload');
const docAccess = require('../utils/docAccess');   // نفس تدقيق مرفقات التوظيف

const OB_ROOT = upload.OB_ROOT;
const LINK_DAYS = 30;

const publicRouter = express.Router();
const adminRouter  = express.Router();

// السيدبار ودوال تنسيق التاريخ تأتي عادةً من وسيط داخل routes/admin.js، وهذا
// الراوتر يُركَّب مستقلاً حتى لا نلمس ذلك الملف — فنضبط نفس المتغيرات هنا.
const RYD = 'Asia/Riyadh';
adminRouter.use((req, res, next) => {
  res.locals.adminUser = req.session?.adminUser;
  res.locals.adminName = req.session?.adminName || req.session?.adminUser;
  res.locals.adminRole = req.session?.adminRole || 'employee';
  res.locals.fmtDate = (d) => d ? new Date(d).toLocaleDateString('ar-SA', { timeZone: RYD }) : '—';
  res.locals.fmtTime = (d) => d ? new Date(d).toLocaleTimeString('ar-SA', { timeZone: RYD, hour: '2-digit', minute: '2-digit' }) : '—';
  res.locals.fmtDateTime = (d) => d ? `${res.locals.fmtDate(d)} ${res.locals.fmtTime(d)}` : '—';
  next();
});

// مفتاح إيقاف كامل: ONBOARDING_ENABLED=false في .env يُطفئ الميزة بلا نشر كود.
function featureOn() {
  return ob.state.ok && process.env.ONBOARDING_ENABLED !== 'false';
}

// ─── أدوات مشتركة ────────────────────────────────────────────────────────────

function newToken() {
  return crypto.randomBytes(24).toString('base64url');   // 32 حرفاً
}

function requiredList(session) {
  const list = String(session.required_docs || '').split(',').filter(Boolean);
  return list.filter(t => rules.DOC_KEYS.includes(t));
}

// المستندات المطلوبة تُحسب من الوظيفة لا من قائمة ثابتة: رخصة القيادة تُطلب
// ممن سُجّل أنه يقودها فقط، وإجبار الجميع عليها يعطّل رحلة لا علاقة لها بها.
function defaultRequired(applicant) {
  // القرار: كل المستندات الأساسية إلزامية على المرشح في رحلته. أما موظف الاستقطاب
  // فيزامن البيانات ولو لم يُرفع مستند — الإلزام على المرشح، والمرونة لمن يراجع.
  // الإضافية (فحص طبي، خلو سوابق، تغيير حساب) تُطلب بقرار لا افتراضاً.
  return rules.BASE_KEYS.join(',');
}

// هل تقبل هذه الجلسة هذا النوع؟ الإضافي لا يُقبل إلا إن طُلب صراحةً — وإلا
// استطاع حامل الرابط رفع «تغيير حساب بنكي» لم يطلبه أحد فيُركَّب على ملفه.
function docAllowed(session, docType) {
  if (!rules.DOC_KEYS.includes(docType)) return false;
  const def = rules.DOC_TYPES[docType];
  // المرفق التابع يتبع مستنده الأم: يُقبل إن كان الأم مطلوباً في هذه الرحلة
  const owner = def.subOf || docType;
  return !rules.DOC_TYPES[owner].extra || requiredList(session).includes(owner);
}

// المستندات الإضافية كما تعرضها النافذة: ما طُلب منها فعلاً وما لم يُطلب بعد.
function extraDocList(required = []) {
  return rules.EXTRA_KEYS.map(t => {
    const d = rules.DOC_TYPES[t];
    return { type: t, label: d.label, icon: d.icon, hint: d.hint, requested: required.includes(t) };
  });
}

// جاهزية قوالب واتساب: قالب الاستكمال، وأي قالب يحمل «طلب البيانات الإضافية» —
// المخصّص إن اعتُمد في ميتا، وإلا قالب الاستكمال (الصفحة نفسها تعرض المطلوب)،
// وإلا لا شيء فيُرسل الموظف الرابط بنفسه.
async function waState() {
  const WT = require('../utils/waTemplates');
  const settings = await db.getSettings().catch(() => ({}));
  const waOk = require('../utils/notify').waReady(settings);
  const waReady = WT.ready(settings, 'onboarding', waOk);
  const extraTpl = WT.ready(settings, 'extra_docs', waOk) ? 'extra_docs' : (waReady ? 'onboarding' : null);
  return { settings, waReady, extraTpl };
}

function publicLink(req, token) {
  const base = process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`;
  return `${base.replace(/\/$/, '')}/onboarding/${token}`;
}

async function loadDocs(sessionId) {
  const [docs, fields] = await Promise.all([
    db.all('SELECT * FROM onboarding_documents WHERE session_id = ? AND is_current = 1', [sessionId]),
    db.all('SELECT * FROM onboarding_fields WHERE session_id = ?', [sessionId]),
  ]);
  const byType = {};
  for (const d of docs) byType[d.doc_type] = d;
  const fieldsByType = {};
  for (const f of fields) (fieldsByType[f.doc_type] ||= {})[f.field_key] = f;
  return { byType, fieldsByType };
}

// مستند مكتمل: تأكيد المرشح (غير مرفوض) أو اعتماد صريح من فريق التوظيف.
// نفس الشرط في recomputeProgress (SQL) — لا يختلف الشريط عن البطاقات.
function isDone(doc) {
  if (!doc) return false;
  return (doc.status === 'confirmed' && doc.review !== 'red') || (doc.review === 'green' && Boolean(doc.hr_decided_at));
}

// حالة كل مستند كما تراها الواجهتان (المرشح وHR) — مصدر واحد للحقيقة.
function buildSteps(session, byType, fieldsByType, opts = {}) {
  const required = requiredList(session);
  // الإضافي يظهر فقط إن طُلب — لا «اختياري» يربك المرشح ولا بطاقة فارغة لفريق التوظيف.
  // ورحلةٌ فُتحت لمستند إضافي وحده (بعد اكتمال الرحلة الأصلية) لا تعرض الأساسية
  // «اختيارية»: المرشح رفعها كلها من قبل، وعرضها فارغةً يوحي بأنها ضاعت.
  const baseWanted = required.some(t => !rules.DOC_TYPES[t].extra);
  const visible = rules.DOC_KEYS
    .filter(t => !rules.DOC_TYPES[t].subOf)      // التابع يظهر داخل شاشة مستنده لا في القائمة
    .filter(t => required.includes(t) || (!rules.DOC_TYPES[t].extra && baseWanted));
  return visible.map(type => {
    const def = rules.DOC_TYPES[type];
    const doc = byType[type] || null;
    // مرفقات تابعة (نموذج موقّع، هوية صاحب الحساب…) — حالتها مع مستندها الأم
    const attachments = (def.attachments || []).map(t => {
      const sd = rules.DOC_TYPES[t];
      const d = byType[t] || null;
      return {
        type: t, label: sd.label, icon: sd.icon, hint: sd.hint,
        // يصدر من النظام بعد التوقيع — لا صندوق رفع له عند المرشح
        generated: Boolean(sd.generated),
        hasFile: Boolean(d), fileName: d?.original_name || null, docId: d?.id || null,
        status: d ? d.status : 'pending', review: d ? d.review : null,
        hrDecidedBy: d?.hr_decided_by || null, hrNote: d?.hr_note || null,
      };
    });
    const saved = fieldsByType[type] || {};
    // السيرة الذاتية المرفقة بطلب التوظيف تُحتسب موجودة — لا معنى لأن نطلب من
    // المرشح رفع ما رفعه قبل أسبوع. ويبقى بوسعه استبدالها بنسخة محدَّثة.
    const existingUrl = (type === 'cv' && !doc && opts.cvUrl) ? opts.cvUrl : null;

    return {
      type,
      label: def.label,
      icon: def.icon,
      hint: def.hint,
      attachmentOnly: Boolean(def.attachmentOnly),
      extra: Boolean(def.extra),
      formUrl: def.formUrl || null,
      formLabel: def.formLabel || null,
      mainLabel: def.mainLabel || null,
      attachments,
      // توقيع داخل الصفحة بدل نموذج ورقي (تغيير الحساب البنكي، كما في التطبيق)
      signForm: Boolean(def.signForm),
      formText: def.formText || null,
      signature: def.signatureDoc ? signatureState(byType, def) : null,
      existingUrl,
      required: required.includes(type),
      status: doc ? doc.status : 'pending',
      review: doc ? doc.review : null,
      // مكتمل = أكّده المرشح (ولم يُرفض) أو اعتمده فريق التوظيف صراحةً. المرشح
      // كثيراً ما يرفع ولا يضغط «تأكيد»، فيعتمد HR المستند ويبقى الشريط صفراً —
      // قرار الإنسان أقوى من زر التأكيد، فيُحتسب.
      // والسيرة الذاتية المرفقة بطلب التوظيف مكتملة أيضاً — الصفحة تقول للمرشح
      // «لا حاجة لرفعها ثانيةً»، فلا يصح أن تبقى ناقصة في الشريط.
      done: isDone(doc) || Boolean(existingUrl),
      hrAccepted: Boolean(doc && doc.review === 'green' && doc.hr_decided_at),
      warnings: doc?.warnings ? JSON.parse(doc.warnings || '[]') : [],
      docId: doc?.id || null,
      hasFile: Boolean(doc),
      fileName: doc?.original_name || null,
      aiUsed: Boolean(doc?.ai_used),
      aiVision: String(doc?.ai_provider || '').endsWith('-vision'),
      hrNote: doc?.hr_note || null,
      hrDecidedBy: doc?.hr_decided_by || null,
      syncTitle: doc?.sync_title || null,
      hrDecidedAt: doc?.hr_decided_at || null,
      // النص الخام لا يُرسَل إلى صفحة المرشح: ضجيج لا يعنيه، وحجم بلا فائدة.
      // ولفريق التوظيف هو أداة التشخيص الأولى حين يخرج حقل خاطئاً.
      ocrText: opts.withOcr ? (doc?.ocr_text || null) : null,
      fields: def.fields.map(f => ({
        key: f.key, label: f.label, required: f.required, type: f.type,
        signRequired: Boolean(f.signRequired), hint: f.hint || null,
        value: saved[f.key]?.value ?? '',
        raw: saved[f.key]?.raw_value ?? '',
        valid: saved[f.key] ? Boolean(saved[f.key].valid) : null,
        error: saved[f.key]?.error || null,
        source: saved[f.key]?.source || null,
        confidence: saved[f.key]?.confidence ?? null,
      })),
    };
  });
}

// ─── التوقيع داخل الصفحة (تغيير الحساب البنكي) ──────────────────────────────

const RYD_STAMP = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});

/** وقت بتوقيت الرياض «YYYY-MM-DD HH:MM:SS» — الأعمدة تُقرأ UTC (timezone +00:00 في db.js) */
function riyadhStamp(d) {
  return RYD_STAMP.format(d ? new Date(d) : new Date()).replace('T', ' ');
}

/** هل وقّع، ومتى، وهل صدر النموذج من توقيعه هذا لا من قبله (نموذج ورقي قديم)؟ */
function signatureState(byType, def) {
  const sig = byType[def.signatureDoc] || null;
  const form = byType[def.formDoc] || null;
  return {
    signed: Boolean(sig),
    signedAt: sig ? riyadhStamp(sig.created_at) : null,
    formReady: Boolean(sig && form && form.id > sig.id),
    formDocId: form?.id || null,
  };
}

// تعديل بيانات الطلب أو إعادة رفع شهادته بعد التوقيع يُسقط التوقيع ونموذجه: النموذج
// يحمل ما وقّع عليه المرشح، ولا يُترك بآيبان أو اسم غير الذي يظهر الآن.
async function dropSignature(session, docType) {
  const def = rules.DOC_TYPES[docType];
  if (!def?.signatureDoc) return false;
  const sig = await db.get(
    'SELECT id FROM onboarding_documents WHERE session_id = ? AND doc_type = ? AND is_current = 1',
    [session.id, def.signatureDoc]
  );
  if (!sig) return false;
  await db.run(
    'UPDATE onboarding_documents SET is_current = 0 WHERE session_id = ? AND doc_type IN (?, ?) AND id >= ?',
    [session.id, def.signatureDoc, def.formDoc, sig.id]
  );
  await db.run(
    "UPDATE onboarding_documents SET status = 'extracted' WHERE session_id = ? AND doc_type = ? AND is_current = 1 AND status = 'confirmed'",
    [session.id, docType]
  );
  await recomputeProgress(session);
  return true;
}

/** يحفظ ملفاً صدر من النظام (توقيع، نموذج) كمستند حالي من نوعه — نفس مجلد المرفوعات وتسميتها. */
async function storeGenerated(session, docType, buffer, ext, mime, originalName) {
  const dir = path.join(OB_ROOT, String(session.applicant_id));
  await fs.promises.mkdir(dir, { recursive: true });
  const fileName = `${docType}_${session.applicant_id}_${Date.now()}.${ext}`;
  await fs.promises.writeFile(path.join(dir, fileName), buffer);

  await db.run('UPDATE onboarding_documents SET is_current = 0 WHERE session_id = ? AND doc_type = ?', [session.id, docType]);
  const ins = await db.run(
    `INSERT INTO onboarding_documents
       (session_id, applicant_id, doc_type, status, file_name, original_name, mime, size_bytes)
     VALUES (?, ?, ?, 'confirmed', ?, ?, ?, ?)`,
    [session.id, session.applicant_id, docType, fileName, originalName, mime, buffer.length]
  );
  return ins.insertId;
}

/**
 * يصدر نموذج تغيير الحساب الموقّع من النظام الأساسي ويحفظه مع المستندات. تعذّره لا
 * يمسّ التوقيع المحفوظ: يُعاد من زر «إصدار النموذج» في صفحة الإدارة أو عند مزامنة
 * الوثائق.
 */
async function issueBankForm(session) {
  const def = rules.DOC_TYPES.bank_change;
  const { byType, fieldsByType } = await loadDocs(session.id);
  const sig = byType[def.signatureDoc];
  if (!sig) throw new Error('لا يوجد توقيع محفوظ لهذا الطلب');
  if (!/^[A-Za-z0-9._-]+$/.test(sig.file_name || '')) throw new Error('اسم ملف التوقيع غير صالح');

  const applicant = await db.get('SELECT * FROM applicants WHERE id = ?', [session.applicant_id]);
  const employment = await loadEmployment(session.id);
  const { payload } = payloadBuilder.build({ applicant, fieldsByType, employment, sessionId: session.id });
  const f = fieldsByType.bank_change || {};
  const val = (k) => (f[k]?.valid && String(f[k].value || '').trim()) || '';
  const png = await fs.promises.readFile(path.join(OB_ROOT, String(sig.applicant_id), sig.file_name));

  const pdf = await artalsys.renderBankChangeForm({
    national_id: payload.person.national_id,
    name: payload.person.name_ar,
    iban: val('iban'),
    bank_name: val('bank_name') || null,
    holder_name: val('account_holder'),
    holder_relation: val('holder_relation'),
    signature: 'data:image/png;base64,' + png.toString('base64'),
    signed_at: riyadhStamp(sig.created_at),
    zone_name: employment?.preferred_zone_name || null,
  });

  return storeGenerated(session, def.formDoc, pdf, 'pdf', 'application/pdf', 'نموذج طلب تغيير الحساب البنكي.pdf');
}

/**
 * الملف الموحّد: يجمع الحقول المشتركة من كل المستندات ويكشف الاختلافات.
 * يعتمد القيم المحفوظة (بما فيها ما صحّحه المرشح) لا نتيجة القراءة الأخيرة.
 */
function buildProfile(fieldsByType) {
  const entries = [];
  for (const [docType, fields] of Object.entries(fieldsByType || {})) {
    for (const [key, row] of Object.entries(fields)) {
      if (!row.valid) continue;
      entries.push({
        docType, key,
        value: row.value,
        source: row.source,
        confidence: Number(row.confidence || 0),
        userConfirmed: Boolean(row.user_confirmed),
      });
    }
  }
  return rules.consolidate(entries);
}

/** صف بيانات التوظيف للجلسة — يُنشأ فارغاً عند أول حفظ لا قبله */
async function loadEmployment(sessionId) {
  return db.get('SELECT * FROM onboarding_employment WHERE session_id = ?', [sessionId]).catch(() => null);
}

async function recomputeProgress(session) {
  const required = requiredList(session);
  const done = await db.all(
    `SELECT doc_type FROM onboarding_documents WHERE session_id = ? AND is_current = 1 AND ((status = 'confirmed' AND review <> 'red') OR (review = 'green' AND hr_decided_at IS NOT NULL))`,
    [session.id]
  );
  const doneTypes = new Set(done.map(d => d.doc_type));
  // السيرة الذاتية المرفقة بطلب التوظيف تُحتسب (نفس قاعدة buildSteps)
  if (required.includes('cv') && !doneTypes.has('cv')) {
    const a = await db.get('SELECT cv_path FROM applicants WHERE id = ?', [session.applicant_id]);
    if (a?.cv_path) doneTypes.add('cv');
  }
  const completed = required.filter(t => doneTypes.has(t)).length;
  const progress = required.length ? Math.round((completed / required.length) * 100) : 0;
  const status = progress >= 100 ? 'submitted' : 'in_progress';
  await db.run(
    'UPDATE onboarding_sessions SET progress = ?, status = ?, completed_at = ? WHERE id = ?',
    [progress, status, progress >= 100 ? new Date() : null, session.id]
  );
  return { progress, completed, total: required.length, status };
}

// التقدّم المخزَّن قد يتقادم حين تتغيّر قاعدة الاكتمال (اعتماد HR صار يُحتسب) أو
// تُضم مستندات من رحلة سابقة. الواجهات تحسبه من الخطوات حيّاً، وإن خالف العمود
// أُعيد حسابه وحُفظ — بلا ترحيل ولا انتظار لأول رفع.
async function syncProgress(session, steps) {
  const req = steps.filter(x => x.required);
  const completed = req.filter(x => x.done).length;
  const live = req.length ? Math.round((completed / req.length) * 100) : 0;
  if (live === Number(session.progress)) return { progress: live, completed, total: req.length, status: session.status };
  return { ...(await recomputeProgress(session)), completed, total: req.length };
}

// كتابة حقل واحد — upsert لأن المرشح قد يصحّح نفس الحقل عشر مرات.
async function saveField(sessionId, docType, key, rawValue, source, confidence) {
  const v = rules.validate(docType, key, rawValue);
  await db.run(
    `INSERT INTO onboarding_fields (session_id, doc_type, field_key, raw_value, value, source, confidence, valid, error)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       raw_value = VALUES(raw_value), value = VALUES(value), source = VALUES(source),
       confidence = VALUES(confidence), valid = VALUES(valid), error = VALUES(error)`,
    [sessionId, docType, key, String(rawValue ?? '').slice(0, 255), String(v.value ?? '').slice(0, 255),
     source, confidence ?? null, v.ok ? 1 : 0, v.error]
  );
  return v;
}

// ─── حدود المعدل — الرابط عام، فالحماية ليست اختيارية ───────────────────────
const pageLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 200, standardHeaders: true, legacyHeaders: false,
});
const uploadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 40,
  message: { error: 'محاولات رفع كثيرة — انتظر قليلاً ثم أعد المحاولة' },
  standardHeaders: true, legacyHeaders: false,
});

// ─── التحقق من الرابط ────────────────────────────────────────────────────────

// مصدر واحد للحقيقة في صلاحية الرابط — تستخدمه الصفحة (فترد صفحة) وواجهات
// JSON (فترد رسالة)، فلا تتفرّع قواعد الانتهاء والإبطال في مكانين.
async function findSession(token) {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(String(token || ''))) return { code: 404, error: 'رابط غير صالح' };
  const s = await db.get('SELECT * FROM onboarding_sessions WHERE token = ?', [token]);
  if (!s) return { code: 404, error: 'رابط غير صالح' };
  if (s.revoked_at) return { code: 410, error: 'تم إيقاف هذا الرابط' };
  if (s.expires_at && new Date(s.expires_at) < new Date()) return { code: 410, error: 'انتهت صلاحية الرابط' };
  return { session: s };
}

async function resolveToken(req, res, next) {
  if (!featureOn()) return res.status(503).json({ error: 'الخدمة غير متاحة حالياً' });
  try {
    const r = await findSession(req.params.token);
    if (r.error) return res.status(r.code).json({ error: r.error });
    req.obSession = r.session;
    next();
  } catch (err) {
    console.error('[Onboarding token]', err.message);
    res.status(500).json({ error: 'خطأ في فتح الملف' });
  }
}

// ═══════════════════════════════════════════════════════════════════════════
//  الواجهة العامة — المرشح
// ═══════════════════════════════════════════════════════════════════════════

publicRouter.get('/:token', pageLimiter, async (req, res) => {
  if (!featureOn()) {
    return res.status(503).render('onboarding-error', {
      title: 'الخدمة غير متاحة', message: 'ميزة استكمال الملف غير مفعّلة حالياً.',
    });
  }
  try {
    const r = await findSession(req.params.token);
    if (r.error) {
      return res.status(r.code).render('onboarding-error', {
        title: r.code === 410 ? 'انتهت صلاحية الرابط' : 'رابط غير صالح',
        message: r.code === 410
          ? `${r.error} — تواصل مع فريق التوظيف لإرسال رابط جديد.`
          : 'تأكد من نسخ الرابط كاملاً، أو تواصل مع فريق التوظيف.',
      });
    }
    const s = r.session;
    const applicant = await db.get('SELECT id, full_name, phone, id_number, cv_path FROM applicants WHERE id = ?', [s.applicant_id]);
    if (!applicant) {
      return res.status(404).render('onboarding-error', { title: 'رابط غير صالح', message: 'لم نجد الملف المرتبط بهذا الرابط.' });
    }
    if (!s.opened_at) {
      await db.run('UPDATE onboarding_sessions SET opened_at = NOW() WHERE id = ?', [s.id]);
      // طلب إضافة من لوحة العمليات: «فتح الرابط» مرحلة يراها الجميع هناك
      if (gateOpen(s)) artalsys.hireRequestEvent(s.hire_request_id, 'opened');
    }

    const { byType, fieldsByType } = await loadDocs(s.id);
    const allSteps = buildSteps(s, byType, fieldsByType, {
      cvUrl: applicant.cv_path ? `/onboarding/${s.token}/cv` : null,
    });
    // البوابة مفتوحة: الصفحة تعرض المرفقات الأساسية وحدها وزر «تم» — الباقي يُستكمل لاحقاً
    const gate = gateOpen(s) ? { status: s.gate_status, note: s.gate_note || null } : null;
    const steps = gate ? allSteps.filter(x => GATE_DOCS.includes(x.type)).map(x => ({ ...x, required: true })) : allSteps;
    const required = gate ? GATE_DOCS : requiredList(s);
    const prog = gate
      ? { completed: steps.filter(x => x.done).length, progress: Math.round(steps.filter(x => x.done).length / GATE_DOCS.length * 100) }
      : await syncProgress(s, steps);

    res.render('onboarding', {
      gate,
      conflicts: buildProfile(fieldsByType).filter(g => g.conflict),
      token: s.token,
      firstName: String(applicant.full_name || '').split(' ')[0] || '',
      steps,
      progress: prog.progress,
      completed: prog.completed,
      totalRequired: required.length,
      lastStep: s.last_step,
      autoRead: ocr.isConfigured(),
    });
  } catch (err) {
    console.error('[Onboarding page]', err.message);
    res.status(500).render('onboarding-error', { title: 'خطأ غير متوقع', message: 'يرجى إعادة المحاولة بعد قليل.' });
  }
});

// رفع مستند — الحفظ أولاً ثم القراءة. لو انقطع الاتصال بعد الرفع مباشرةً
// يبقى الملف والسجل، ويستأنف المرشح من حيث توقّف.
publicRouter.post('/:token/upload', uploadLimiter, resolveToken, (req, res, next) => {
  upload.single('file')(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.message || 'تعذّر رفع الملف' });
    next();
  });
}, async (req, res) => {
  const s = req.obSession;
  try {
    const docType = String(req.body.doc_type || '');
    if (!docAllowed(s, docType)) return res.status(400).json({ error: 'نوع مستند غير معروف' });
    if (!req.file) return res.status(400).json({ error: 'لم يصل أي ملف' });
    if (rules.DOC_TYPES[docType].generated) {
      fs.promises.unlink(req.file.path).catch(() => {});
      return res.status(400).json({ error: 'هذا الملف يصدر تلقائياً بعد التوقيع' });
    }
    // شهادة جديدة = بيانات جديدة: التوقيع السابق لم يكن عليها
    await dropSignature(s, docType);

    // النسخة السابقة تبقى في السجل للتدقيق ولا تُعتبر المستند الحالي.
    await db.run('UPDATE onboarding_documents SET is_current = 0 WHERE session_id = ? AND doc_type = ?', [s.id, docType]);

    const ins = await db.run(
      `INSERT INTO onboarding_documents
         (session_id, applicant_id, doc_type, status, file_name, original_name, mime, size_bytes)
       VALUES (?, ?, ?, 'uploaded', ?, ?, ?, ?)`,
      [s.id, s.applicant_id, docType, req.file.filename,
       String(req.file.originalname || '').slice(0, 250), req.file.mimetype, req.file.size]
    );
    await db.run('UPDATE onboarding_sessions SET last_step = ?, status = ? WHERE id = ?', [docType, 'in_progress', s.id]);

    const applicant = await db.get('SELECT id_number FROM applicants WHERE id = ?', [s.applicant_id]);
    const out = await processDocument({
      docType, filePath: path.join(OB_ROOT, String(s.applicant_id), req.file.filename),
      mime: req.file.mimetype, applicant,
    });

    await db.run(
      `UPDATE onboarding_documents SET status = 'extracted', review = ?, ocr_text = ?, ocr_provider = ?,
              ocr_conf = ?, ai_used = ?, ai_provider = ?, ai_model = ?, warnings = ?
         WHERE id = ?`,
      [out.review, out.ocrText, out.ocrProvider, out.ocrConf,
       out.aiUsed ? 1 : 0, out.aiProvider, out.aiModel,
       JSON.stringify(out.warnings.slice(0, 5)), ins.insertId]
    );

    // حقول الاستخراج تُكتب فوراً — «التالي» ليس هو الحفظ في هذه الرحلة.
    for (const [key, f] of Object.entries(out.fields)) {
      await saveField(s.id, docType, key, f.raw, f.source, f.confidence);
    }

    // إعادة رفع مستند سبق تأكيده تُنزله من «مكتمل» — والتقدّم يجب أن يتبعه فوراً،
    // وإلا رأى المرشح 100% على ملف صار ناقصاً.
    const p = await recomputeProgress(s);

    const { byType, fieldsByType } = await loadDocs(s.id);
    const cv = await db.get('SELECT cv_path FROM applicants WHERE id = ?', [s.applicant_id]);
    const ownerType = rules.DOC_TYPES[docType].subOf || docType;
    const step = buildSteps(s, byType, fieldsByType, {
      cvUrl: cv?.cv_path ? `/onboarding/${s.token}/cv` : null,
    }).find(x => x.type === ownerType);
    res.json({ ok: true, step, progress: p.progress, autoRead: ocr.isConfigured() });
  } catch (err) {
    console.error('[Onboarding upload]', err.message);
    res.status(500).json({ error: 'تعذّرت معالجة المستند — حاول مرة أخرى' });
  }
});

// حفظ حقل واحد فور تعديله (autosave) — لا انتظار لزر «التالي».
publicRouter.patch('/:token/field', pageLimiter, resolveToken, async (req, res) => {
  try {
    const { doc_type: docType, field, value } = req.body || {};
    if (!docAllowed(req.obSession, String(docType))) return res.status(400).json({ error: 'نوع مستند غير معروف' });
    if (!rules.fieldDef(docType, String(field))) return res.status(400).json({ error: 'حقل غير معروف' });

    const before = await db.get(
      'SELECT value FROM onboarding_fields WHERE session_id = ? AND doc_type = ? AND field_key = ?',
      [req.obSession.id, docType, String(field)]
    );
    const v = await saveField(req.obSession.id, docType, String(field), String(value ?? ''), 'user', 1);
    const unsigned = String(before?.value ?? '') !== String(v.value ?? '') && await dropSignature(req.obSession, docType);
    await db.run('UPDATE onboarding_sessions SET last_step = ? WHERE id = ?', [docType, req.obSession.id]);

    // حقول تُشتق من هذا الحقل (الجنسية من رقم الهوية).
    //  • قيمة كتبها المرشح أو قرأها OCR لا يدهسها النظام أبداً.
    //  • أما ما كتبه النظام نفسه (source = rule) فهو ملك للاشتقاق: يُصحَّح إن
    //    تغيّر الرقم، ويُمحى إن صار الرقم إقامة (2…) فلا تبقى «سعودي» معلّقة.
    const also = [];
    if (v.ok) {
      const wanted = Object.fromEntries(
        rules.derivedFrom(docType, String(field), v.value).map(d => [d.key, d.value])
      );
      for (const key of rules.derivedKeys(docType, String(field))) {
        const cur = await db.get(
          'SELECT value, valid, source FROM onboarding_fields WHERE session_id = ? AND doc_type = ? AND field_key = ?',
          [req.obSession.id, docType, key]
        );
        const ownedByUser = cur && cur.source !== 'rule' && String(cur.value || '').trim();
        if (ownedByUser) continue;

        const next = wanted[key] ?? '';
        if (String(cur?.value || '') === next) continue;
        const dv = await saveField(req.obSession.id, docType, key, next, 'rule', next ? 1 : null);
        also.push({ key, value: dv.value, valid: dv.ok });
      }
    }

    res.json({ ok: true, value: v.value, valid: v.ok, error: v.error, also, unsigned });
  } catch (err) {
    console.error('[Onboarding field]', err.message);
    res.status(500).json({ error: 'تعذّر الحفظ' });
  }
});

// تأكيد مستند — لا يمرّ إلا إذا اجتازت كل الحقول المطلوبة التحقق المحلي.
publicRouter.post('/:token/confirm', pageLimiter, resolveToken, async (req, res) => {
  try {
    const s = req.obSession;
    const docType = String(req.body?.doc_type || '');
    if (!docAllowed(s, docType)) return res.status(400).json({ error: 'نوع مستند غير معروف' });
    if (rules.DOC_TYPES[docType].signForm) return res.status(409).json({ error: 'وقّع الطلب لإكماله', sign: true });

    const doc = await db.get(
      'SELECT * FROM onboarding_documents WHERE session_id = ? AND doc_type = ? AND is_current = 1',
      [s.id, docType]
    );
    if (!doc) return res.status(400).json({ error: 'ارفع المستند أولاً' });

    const rows = await db.all('SELECT * FROM onboarding_fields WHERE session_id = ? AND doc_type = ?', [s.id, docType]);
    const map = Object.fromEntries(rows.map(r => [r.field_key, { valid: Boolean(r.valid) }]));
    const missing = rules.missingRequired(docType, map);
    if (missing.length) {
      return res.status(422).json({
        error: 'بعض الحقول المطلوبة ناقصة أو غير صحيحة',
        missing,
      });
    }

    await db.run("UPDATE onboarding_fields SET user_confirmed = 1 WHERE session_id = ? AND doc_type = ?", [s.id, docType]);
    // مستند غير مقبول (أحمر) يبقى أحمر حتى بعد التأكيد — قرار قبوله لـ HR.
    await db.run(
      "UPDATE onboarding_documents SET status = 'confirmed', review = ? WHERE id = ?",
      [doc.review === 'red' ? 'red' : (doc.review || 'green'), doc.id]
    );

    const p = await recomputeProgress(s);
    const { byType, fieldsByType } = await loadDocs(s.id);
    if (gateOpen(s) && GATE_DOCS.includes(docType)) {
      artalsys.hireRequestEvent(s.hire_request_id, 'docs', { docs: gateState(s, byType, fieldsByType).docs });
    }
    res.json({ ok: true, ...p, conflicts: buildProfile(fieldsByType).filter(g => g.conflict) });
  } catch (err) {
    console.error('[Onboarding confirm]', err.message);
    res.status(500).json({ error: 'تعذّر التأكيد' });
  }
});

// التوقيع على الطلب (تغيير الحساب البنكي) — يحلّ محل «تأكيد» لهذا المستند كما في
// تطبيق الموظف: البيانات مكتملة + هوية صاحب الحساب مرفوعة + توقيع، ثم يصدر النموذج.
const SIG_MAX_BYTES = 300 * 1024;
const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

publicRouter.post('/:token/sign', uploadLimiter, resolveToken, async (req, res) => {
  try {
    const s = req.obSession;
    const docType = String(req.body?.doc_type || '');
    const def = rules.DOC_TYPES[docType];
    if (!docAllowed(s, docType) || !def?.signForm) return res.status(400).json({ error: 'نوع مستند غير معروف' });

    const doc = await db.get(
      'SELECT * FROM onboarding_documents WHERE session_id = ? AND doc_type = ? AND is_current = 1',
      [s.id, docType]
    );
    if (!doc) return res.status(400).json({ error: 'ارفع ' + (def.mainLabel || def.label) + ' أولاً' });

    const rows = await db.all('SELECT * FROM onboarding_fields WHERE session_id = ? AND doc_type = ?', [s.id, docType]);
    const map = Object.fromEntries(rows.map(r => [r.field_key, { valid: Boolean(r.valid) && String(r.value || '').trim() !== '' }]));
    const missing = rules.missingForSigning(docType, map);
    if (missing.length) {
      return res.status(422).json({ error: 'أكمل البيانات المطلوبة قبل التوقيع', missing });
    }
    const relation = rows.find(r => r.field_key === 'holder_relation');
    if (String(relation?.value || '').length > 40) {
      return res.status(422).json({ error: 'صلة القرابة طويلة — اكتبها بكلمة أو كلمتين', missing: ['holder_relation'] });
    }

    const holderId = await db.get(
      "SELECT id FROM onboarding_documents WHERE session_id = ? AND doc_type = 'bank_change_holder_id' AND is_current = 1",
      [s.id]
    );
    if (!holderId) return res.status(422).json({ error: 'أرفق صورة هوية صاحب الحساب أولاً' });

    const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String(req.body?.signature || ''));
    const png = m ? Buffer.from(m[1], 'base64') : null;
    if (!png || png.length < 100 || !png.subarray(0, 8).equals(PNG_HEADER)) {
      return res.status(422).json({ error: 'ارسم توقيعك أولاً' });
    }
    if (png.length > SIG_MAX_BYTES) return res.status(422).json({ error: 'التوقيع أكبر من المسموح — امسحه وأعد رسمه' });

    await dropSignature(s, docType);
    await storeGenerated(s, def.signatureDoc, png, 'png', 'image/png', 'توقيع طلب تغيير الحساب.png');
    await db.run('UPDATE onboarding_fields SET user_confirmed = 1 WHERE session_id = ? AND doc_type = ?', [s.id, docType]);
    await db.run(
      "UPDATE onboarding_documents SET status = 'confirmed', review = ? WHERE id = ?",
      [doc.review === 'red' ? 'red' : (doc.review || 'green'), doc.id]
    );
    await db.run('UPDATE onboarding_sessions SET last_step = ? WHERE id = ?', [docType, s.id]);

    // النموذج يصدر من النظام الأساسي؛ تعذّره الآن لا يُسقط التوقيع
    let formError = null;
    try {
      await issueBankForm(s);
    } catch (e) {
      formError = e.message;
      console.error('[Onboarding sign → form]', e.message);
    }

    const p = await recomputeProgress(s);
    const { byType, fieldsByType } = await loadDocs(s.id);
    const step = buildSteps(s, byType, fieldsByType).find(x => x.type === docType);
    res.json({ ok: true, step, ...p, formReady: !formError, conflicts: buildProfile(fieldsByType).filter(g => g.conflict) });
  } catch (err) {
    console.error('[Onboarding sign]', err.message);
    res.status(500).json({ error: 'تعذّر حفظ التوقيع — حاول مرة أخرى' });
  }
});

// السيرة الذاتية المرفقة بطلب التوظيف — يعرضها صاحبها من داخل الرحلة.
//  تُخدَّم من مجلد التقديم لا من مجلد الاستكمال، ولا تُنسخ: نسخة واحدة تكفي،
//  والمرشح يرى ما رفعه فعلاً لا صورةً عنه.
publicRouter.get('/:token/cv', pageLimiter, resolveToken, async (req, res) => {
  try {
    const a = await db.get('SELECT cv_path FROM applicants WHERE id = ?', [req.obSession.applicant_id]);
    const name = a?.cv_path || '';
    if (!name || !/^[A-Za-z0-9._-]+$/.test(name)) return res.status(404).end();
    const CV_ROOT = process.env.UPLOADS_PATH || path.join(__dirname, '..', 'uploads');
    res.sendFile(path.join(CV_ROOT, 'cv', name), (err) => {
      if (err && !res.headersSent) res.status(404).end();
    });
  } catch (err) {
    res.status(500).end();
  }
});

// عرض الملف المرفوع لصاحبه (معاينة داخل الرحلة)
publicRouter.get('/:token/file/:docId', pageLimiter, resolveToken, async (req, res) => {
  try {
    const doc = await db.get('SELECT * FROM onboarding_documents WHERE id = ? AND session_id = ?',
      [req.params.docId, req.obSession.id]);
    if (!doc || !/^[A-Za-z0-9._-]+$/.test(doc.file_name)) return res.status(404).end();
    res.sendFile(path.join(OB_ROOT, String(doc.applicant_id), doc.file_name), (err) => {
      if (err && !res.headersSent) res.status(404).end();
    });
  } catch (err) {
    res.status(500).end();
  }
});

// ═══════════════════════════════════════════════════════════════════════════
//  الواجهة الإدارية — HR
//  (تُركَّب خلف requireAuth في server.js — لا مسار هنا مفتوح للعموم)
// ═══════════════════════════════════════════════════════════════════════════

// ملخّص خفيف للبطاقة الصغيرة داخل صفحة تفاصيل المتقدم.
// تُستدعى من المتصفح: لو رجعت 503 أو 404 تُخفي البطاقة نفسها ولا يتغيّر شيء
// في الصفحة القائمة — وهذا هو سبب كونها fetch لا بيانات مُمرَّرة من الخادم.
adminRouter.get('/summary/:applicantId', async (req, res) => {
  if (!featureOn()) return res.status(503).json({ enabled: false });
  try {
    const s = await db.get(
      'SELECT * FROM onboarding_sessions WHERE applicant_id = ? ORDER BY id DESC LIMIT 1',
      [req.params.applicantId]
    );
    // هل زر «إرسال بواتساب» متاح؟ (Chatwoot مهيأ + اسم القالب محفوظ)
    const { waReady, extraTpl } = await waState();

    if (!s) return res.json({ enabled: true, exists: false, waReady, extraTpl, extraDocs: extraDocList() });

    const { byType, fieldsByType } = await loadDocs(s.id);
    const app = await db.get('SELECT cv_path FROM applicants WHERE id = ?', [s.applicant_id]);
    const steps = buildSteps(s, byType, fieldsByType, { cvUrl: app?.cv_path ? `/admin/files/cv/${app.cv_path}` : null });
    const required = requiredList(s);
    const prog = await syncProgress(s, steps);
    res.json({
      enabled: true, exists: true, waReady,
      sessionId: s.id,
      status: prog.status,
      progress: prog.progress,
      revoked: Boolean(s.revoked_at),
      expired: Boolean(s.expires_at && new Date(s.expires_at) < new Date()),
      link: publicLink(req, s.token),
      openedAt: s.opened_at,
      completed: prog.completed,
      totalRequired: required.length,
      needsReview: steps.filter(x => x.hasFile && x.review !== 'green').length,
      steps: steps.map(x => ({ type: x.type, label: x.label, required: x.required, status: x.status, review: x.review, done: x.done })),
      extraTpl,
      extraDocs: extraDocList(required).map(x => {
        const st = steps.find(y => y.type === x.type);
        return { ...x, status: st?.status || null, review: st?.review || null };
      }),
    });
  } catch (err) {
    console.error('[Onboarding summary]', err.message);
    res.status(500).json({ enabled: false });
  }
});

// إنشاء الرابط (أو إرجاع الحالي إن كان ساري المفعول)
// إنشاء الجلسة أو إعادة استخدام السارية — يشترك فيها زر «إنشاء الرابط» وزر
// «إرسال بواتساب»، فلا يُنشئ الثاني رابطاً ثانياً يُبطل ما نسخه الموظف للتو.
async function ensureSession(req, applicant, { required } = {}) {
  const live = await db.get(
    'SELECT * FROM onboarding_sessions WHERE applicant_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW()) ORDER BY id DESC LIMIT 1',
    [applicant.id]
  );
  if (live) return { token: live.token, reused: true, revived: false, sessionId: live.id };

  const token = newToken();
  const expires = new Date(Date.now() + LINK_DAYS * 86400000);
  const actor = req.session?.adminName || req.session?.adminUser || null;

  // رحلة ميتة (موقوفة أو منتهية)؟ تُحيا برمز جديد وتبقى مستنداتها وحقولها كلها.
  // رحلة جديدة فارغة كانت تعني أن ما رفعه المرشح يختفي عن الواجهتين مع القديمة —
  // وهو ما حدث فعلاً. الرمز يتغيّر عمداً: الرابط القديم (ربما سُرّب فأُوقف) يبقى ميتاً.
  const dead = await db.get('SELECT * FROM onboarding_sessions WHERE applicant_id = ? ORDER BY id DESC LIMIT 1', [applicant.id]);
  if (dead) {
    await db.run(
      'UPDATE onboarding_sessions SET token = ?, revoked_at = NULL, expires_at = ?, created_by = COALESCE(created_by, ?) WHERE id = ?',
      [token, expires, actor, dead.id]
    );
    db.audit(req.session?.adminId, req.session?.adminUser || 'system', 'onboarding_link',
      'applicant', applicant.id, applicant.full_name, `أُحييت الرحلة #${dead.id} برمز جديد — صلاحية ${LINK_DAYS} يوماً`, req.ip).catch(() => {});
    return { token, reused: false, revived: true, sessionId: dead.id };
  }

  const ins = await db.run(
    `INSERT INTO onboarding_sessions (applicant_id, token, status, required_docs, expires_at, created_by)
     VALUES (?, ?, 'not_started', ?, ?, ?)`,
    [applicant.id, token, required || defaultRequired(applicant), expires, actor]
  );
  // التدقيق يمرّ بنفس مسار النظام — إنشاء رابط يفتح ملفاً شخصياً حدثٌ يُسجَّل.
  db.audit(req.session?.adminId, req.session?.adminUser || 'system', 'onboarding_link',
    'applicant', applicant.id, applicant.full_name, `صلاحية ${LINK_DAYS} يوماً`, req.ip).catch(() => {});
  return { token, reused: false, revived: false, sessionId: ins.insertId };
}

adminRouter.post('/create/:applicantId', async (req, res) => {
  if (!featureOn()) return res.status(503).json({ error: 'الميزة غير مفعّلة' });
  try {
    const applicant = await db.get('SELECT id, full_name, phone, has_license FROM applicants WHERE id = ?', [req.params.applicantId]);
    if (!applicant) return res.status(404).json({ error: 'المتقدم غير موجود' });
    const { token, reused, revived } = await ensureSession(req, applicant);
    res.json({ ok: true, link: publicLink(req, token), reused, revived });
  } catch (err) {
    console.error('[Onboarding create]', err.message);
    res.status(500).json({ error: 'تعذّر إنشاء الرابط' });
  }
});

// إرسال الرابط للمرشح بقالب واتساب المعتمد.
//  لماذا مسار خاص بدل /admin/applicants/:id/wa-template العام؟ لأن متغيّر
//  {link} لا يكتبه موظف: يُولَّد هنا من جلسة الاستكمال. تمرير رابط من الواجهة
//  يعني أن أي أحد يستطيع إرسال أي رابط لمتقدم باسم الشركة — وهذا لا يُقبل.
const sendLimiter = rateLimit({
  windowMs: 10 * 60 * 1000, max: 30,
  message: { error: 'طلبات كثيرة — انتظر قليلاً' },
  standardHeaders: true, legacyHeaders: false,
});

adminRouter.post('/send/:applicantId', sendLimiter, async (req, res) => {
  if (!featureOn()) return res.status(503).json({ error: 'الميزة غير مفعّلة' });
  try {
    const WT = require('../utils/waTemplates');
    const notify = require('../utils/notify');
    const tpl = WT.get('onboarding');

    const applicant = await db.get(
      'SELECT id, full_name, phone, region, city, landing_page, has_license FROM applicants WHERE id = ?',
      [req.params.applicantId]
    );
    if (!applicant) return res.status(404).json({ error: 'المتقدم غير موجود' });

    const settings = await db.getSettings();
    if (!notify.waReady(settings)) return res.status(409).json({ error: notify.waNotReadyReason(settings) });
    if (!WT.ready(settings, 'onboarding', true)) {
      return res.status(409).json({ error: 'لم يُحدَّد اسم قالب الاستكمال في الإعدادات' });
    }

    const { token, reused, revived } = await ensureSession(req, applicant);
    const link = publicLink(req, token);
    const job = String(req.body?.job || '').trim().slice(0, 100);

    const r = await notify.sendApplicantTemplate({
      applicant, tplKey: 'onboarding', kind: 'onboarding',
      vars: { link, ...(job ? { jobTitle: job } : {}) },
      settings, actor: req.session?.adminName || req.session?.adminUser,
    });
    if (r.status !== 'sent') {
      return res.status(r.status === 'skipped' ? 409 : 502).json({ error: r.reason || 'تعذّر الإرسال' });
    }

    // يُسجَّل في ملف المتقدم كبقية المراسلات — حتى لا يُرسله موظف آخر مرتين.
    //  والرابط نفسه داخل الملاحظة عمداً: هو ما أُرسل فعلاً، ووجوده في السجل
    //  يعني أن أي موظف يفتح الملف بعد أسبوع يستطيع فتحه أو إعادة إرساله بلا
    //  البحث عنه في مكان آخر.
    const line = `${tpl.noteLabel} عبر واتساب${reused ? '' : (revived ? ' (أُحيي الرابط برمز جديد — المستندات السابقة باقية)' : ' (رابط جديد)')} — ${link}`;
    db.run('INSERT INTO applicant_notes (applicant_id, content, type, user_name) VALUES (?, ?, ?, ?)',
      [applicant.id, line, 'follow_up', req.session?.adminName || null]).catch(e => console.error('[Onboarding send] note:', e.message));
    db.logActivity(applicant.id, tpl.noteLabel, null, `واتساب — ${link}`.slice(0, 255), req.session?.adminName || null)
      .catch(e => console.error('[Onboarding send] activity:', e.message));
    db.audit(req.session?.adminId, req.session?.adminUser || 'system', 'onboarding_send',
      'applicant', applicant.id, applicant.full_name, line, req.ip).catch(() => {});

    // موظف مؤقت من لوحة العمليات كان رابطه «لم يُرسل»؟ هذا الإرسال اليدوي يصحّح حالته
    db.run(
      `UPDATE onboarding_employment e JOIN onboarding_sessions s ON s.id = e.session_id
          SET e.link_status = 'sent', e.link_error = NULL, e.link_sent_at = NOW()
        WHERE s.token = ? AND e.quick_add = 1`,
      [token]
    ).catch(() => {});

    res.json({ ok: true, link, sentTo: r.target });
  } catch (err) {
    console.error('[Onboarding send]', err.message);
    res.status(500).json({ error: 'خطأ غير متوقع' });
  }
});

// ─── طلب بيانات إضافية ───────────────────────────────────────────────────────
//  فحص طبي، صحيفة خلو سوابق، تغيير حساب بنكي — لا تُطلب في كل ملف، بل حين
//  يقرّر موظف التوظيف. الطلب يضمّ المستندات إلى الرحلة القائمة (أو يفتح رحلة
//  إن لم تكن) ثم يُرسل القالب المعتمد. الإضافة تُحفظ ولو تعطّل الإرسال: الرابط
//  يبقى صالحاً، والموظف يستطيع نسخه أو إعادة الإرسال — لا نُسقط قراراً اتُّخذ
//  لأن رسالة لم تخرج.
adminRouter.post('/request-extra/:applicantId', sendLimiter, async (req, res) => {
  if (!featureOn()) return res.status(503).json({ error: 'الميزة غير مفعّلة' });
  try {
    const notify = require('../utils/notify');

    const docs =[...new Set((Array.isArray(req.body?.docs) ? req.body.docs : []).map(String))]
      .filter(t => rules.EXTRA_KEYS.includes(t));
    if (!docs.length) return res.status(400).json({ error: 'اختر مستنداً واحداً على الأقل' });
    const wantSend = req.body?.send !== false;

    const applicant = await db.get(
      'SELECT id, full_name, phone, region, city, landing_page, has_license FROM applicants WHERE id = ?',
      [req.params.applicantId]
    );
    if (!applicant) return res.status(404).json({ error: 'المتقدم غير موجود' });

    // الرحلة القائمة أو المُحياة تحتفظ بكل مستنداتها ويُضاف إليها المطلوب؛ ولا تُفتح
    // رحلة جديدة (أساسية + إضافية) إلا لمن لم يكن له رحلة قط.
    const { token, reused, revived } = await ensureSession(req, applicant, { required: [...rules.BASE_KEYS, ...docs].join(',') });
    let s = await db.get('SELECT * FROM onboarding_sessions WHERE token = ?', [token]);

    // نضمّ الجديد إلى المطلوب ونمدّ الصلاحية — طلبٌ اليوم على رابط ينتهي غداً يصل
    // المرشح ميتاً. ويعاد حساب التقدّم: ملف كان 100% صار ناقصاً.
    const have = requiredList(s);
    const missing = docs.filter(t => !have.includes(t));
    const added = (reused || revived) ? missing : docs;
    let progress = s.progress;
    if (reused || revived) {
      const minExpiry = new Date(Date.now() + LINK_DAYS * 86400000);
      await db.run(
        'UPDATE onboarding_sessions SET required_docs = ?, expires_at = GREATEST(COALESCE(expires_at, ?), ?) WHERE id = ?',
        [[...have, ...missing].join(','), minExpiry, minExpiry, s.id]
      );
      s = await db.get('SELECT * FROM onboarding_sessions WHERE id = ?', [s.id]);
      progress = (await recomputeProgress(s)).progress;
    }

    const link = publicLink(req, token);
    const docsText = docs.map(t => rules.DOC_TYPES[t].label).join('، ');
    const actor = req.session?.adminName || req.session?.adminUser || null;

    // ─ الإرسال: القالب المخصّص إن اعتُمد، وإلا قالب رابط الاستكمال (الصفحة
    //   نفسها تعرض المطلوب)، وإلا نكتفي بالإضافة ويُرسل الموظف الرابط بنفسه.
    let sent = false, via = null, reason = '', sentTo = null;
    if (wantSend) {
      const { settings, extraTpl } = await waState();
      if (!notify.waReady(settings)) {
        reason = notify.waNotReadyReason(settings);
      } else {
        via = extraTpl;
        if (!via) {
          reason = 'لا قالب واتساب جاهز — حدّد اسم قالب «طلب بيانات إضافية» أو «رابط الاستكمال» في الإعدادات';
        } else {
          const r = await notify.sendApplicantTemplate({
            applicant, tplKey: via, kind: 'extra_docs',
            vars: { link, docs: docsText },
            settings, actor,
          });
          sent = r.status === 'sent';
          reason = sent ? '' : (r.reason || 'تعذّر الإرسال');
          sentTo = r.target || null;
        }
      }
    }

    // السجل: ما طُلب، وهل وصل، والرابط — حتى يراه أي موظف يفتح الملف لاحقاً.
    const how = !wantSend ? 'بلا إرسال'
      : (sent ? `عبر واتساب${via === 'onboarding' ? ' (بقالب رابط الاستكمال)' : ''}` : `لم يُرسل: ${reason}`);
    const line = `طلب بيانات إضافية (${docsText}) — ${how}${revived ? ' — أُحيي الرابط برمز جديد والمستندات السابقة باقية' : ''} — ${link}`;
    db.run('INSERT INTO applicant_notes (applicant_id, content, type, user_name) VALUES (?, ?, ?, ?)',
      [applicant.id, line, 'follow_up', actor]).catch(e => console.error('[Onboarding extra] note:', e.message));
    db.logActivity(applicant.id, 'طلب بيانات إضافية', null, `${docsText} — ${how}`.slice(0, 255), actor)
      .catch(e => console.error('[Onboarding extra] activity:', e.message));
    db.audit(req.session?.adminId, req.session?.adminUser || 'system', 'onboarding_extra',
      'applicant', applicant.id, applicant.full_name, line.slice(0, 500), req.ip).catch(() => {});

    res.json({ ok: true, sent, via, reason, sentTo, link, added, progress, newSession: !reused && !revived, revived });
  } catch (err) {
    console.error('[Onboarding request-extra]', err.message);
    res.status(500).json({ error: 'خطأ غير متوقع' });
  }
});

// ─── إيقاف الرابط وإعادة تفعيله ──────────────────────────────────────────────
//  الإيقاف يُبطل الرابط ويُبقي المستندات. وإعادة التفعيل تعيد **الرابط نفسه** إلى
//  العمل — لا رابطاً جديداً: الرابط الجديد يعني رحلة جديدة فارغة، والمستندات
//  المرفوعة تبقى معلّقة بالرحلة القديمة التي لا تظهر. هذا بالضبط ما يحدث حين
//  يُوقَف رابط بالخطأ ثم يُضغط «إرسال» — فصار للإيقاف عكسٌ صريح.
async function sessionAction(req, res) {
  const s = await db.get('SELECT * FROM onboarding_sessions WHERE id = ?', [req.params.sessionId]);
  if (!s) { res.status(404).json({ error: 'الرحلة غير موجودة' }); return null; }
  const applicant = await db.get('SELECT id, full_name FROM applicants WHERE id = ?', [s.applicant_id]);
  return { s, applicant: applicant || { id: s.applicant_id, full_name: null } };
}
const isDead = (s) => Boolean(s.revoked_at) || Boolean(s.expires_at && new Date(s.expires_at) < new Date());

adminRouter.post('/revoke/:sessionId', async (req, res) => {
  if (!featureOn()) return res.status(503).json({ error: 'الميزة غير مفعّلة' });
  try {
    const ctx = await sessionAction(req, res);
    if (!ctx) return;
    await db.run('UPDATE onboarding_sessions SET revoked_at = NOW() WHERE id = ?', [ctx.s.id]);
    const actor = req.session?.adminName || req.session?.adminUser || null;
    db.logActivity(ctx.applicant.id, 'إيقاف رابط الاستكمال', null, null, actor).catch(() => {});
    db.audit(req.session?.adminId, req.session?.adminUser || 'system', 'onboarding_revoke',
      'applicant', ctx.applicant.id, ctx.applicant.full_name, `الرحلة #${ctx.s.id}`, req.ip).catch(() => {});
    res.json({ ok: true });
  } catch (err) {
    console.error('[Onboarding revoke]', err.message);
    res.status(500).json({ error: 'تعذّر الإيقاف' });
  }
});

adminRouter.post('/reactivate/:sessionId', async (req, res) => {
  if (!featureOn()) return res.status(503).json({ error: 'الميزة غير مفعّلة' });
  try {
    const ctx = await sessionAction(req, res);
    if (!ctx) return;
    const { s, applicant } = ctx;

    // الواجهتان تعرضان آخر رحلة فقط — إحياء رحلة أقدم يصنع رابطين حيّين لا يُرى أحدهما
    const latest = await db.get('SELECT id FROM onboarding_sessions WHERE applicant_id = ? ORDER BY id DESC LIMIT 1', [s.applicant_id]);
    if (latest && latest.id !== s.id) return res.status(409).json({ error: 'هذه ليست آخر رحلة لهذا المتقدم — لا يمكن إعادة تفعيلها' });
    if (!isDead(s)) return res.status(409).json({ error: 'الرابط يعمل بالفعل' });

    // نفس الرمز، وصلاحية لا تقلّ عن 30 يوماً من الآن (المنتهي يُمدَّد، والساري يبقى)
    await db.run(
      `UPDATE onboarding_sessions
          SET revoked_at = NULL,
              expires_at = GREATEST(COALESCE(expires_at, NOW()), DATE_ADD(NOW(), INTERVAL ? DAY))
        WHERE id = ?`,
      [LINK_DAYS, s.id]
    );
    const fresh = await db.get('SELECT expires_at, token FROM onboarding_sessions WHERE id = ?', [s.id]);
    const link = publicLink(req, fresh.token);
    const actor = req.session?.adminName || req.session?.adminUser || null;
    const why = s.revoked_at ? 'كان موقوفاً' : 'كان منتهي الصلاحية';
    db.run('INSERT INTO applicant_notes (applicant_id, content, type, user_name) VALUES (?, ?, ?, ?)',
      [applicant.id, `أُعيد تفعيل رابط الاستكمال (${why}) — ${link}`, 'follow_up', actor]).catch(() => {});
    db.logActivity(applicant.id, 'إعادة تفعيل رابط الاستكمال', null, why, actor).catch(() => {});
    db.audit(req.session?.adminId, req.session?.adminUser || 'system', 'onboarding_reactivate',
      'applicant', applicant.id, applicant.full_name, `الرحلة #${s.id} — ${why} — ${link}`, req.ip).catch(() => {});

    res.json({ ok: true, link, expiresAt: fresh.expires_at });
  } catch (err) {
    console.error('[Onboarding reactivate]', err.message);
    res.status(500).json({ error: 'تعذّرت إعادة التفعيل' });
  }
});

// الصفحة الإدارية الكاملة — البيانات والمرفقات الجديدة
adminRouter.get('/view/:applicantId', async (req, res) => {
  if (!featureOn()) return res.status(503).send('ميزة استكمال الملف غير مفعّلة');
  try {
    const applicant = await db.get('SELECT * FROM applicants WHERE id = ?', [req.params.applicantId]);
    if (!applicant) return res.status(404).send('المتقدم غير موجود');

    const s = await db.get('SELECT * FROM onboarding_sessions WHERE applicant_id = ? ORDER BY id DESC LIMIT 1', [applicant.id]);
    let steps = [], history = [], profile = [], employment = null, idMismatch = null;
    if (s) {
      employment = await loadEmployment(s.id);
      const { byType, fieldsByType } = await loadDocs(s.id);
      steps = buildSteps(s, byType, fieldsByType, {
        withOcr: true,
        cvUrl: applicant.cv_path ? `/admin/files/cv/${applicant.cv_path}` : null,
      });
      const prog = await syncProgress(s, steps);
      s.progress = prog.progress;
      profile = buildProfile(fieldsByType);
      // موظف مؤقت: الهوية التي أدخلتها العمليات مقابل الهوية المقروءة من المستند
      const docId = fieldsByType?.id_iqama?.id_number;
      if (employment?.quick_add && docId?.valid && String(docId.value || '').trim()
          && String(docId.value).trim() !== String(applicant.id_number || '').trim()) {
        idMismatch = { doc: String(docId.value).trim(), ops: String(applicant.id_number || '').trim() };
      }
      history = await db.all(
        'SELECT id, doc_type, status, review, original_name, created_at FROM onboarding_documents WHERE session_id = ? AND is_current = 0 ORDER BY id DESC',
        [s.id]
      );
    }
    // آخر تحديث طُبّق لكل قسم في نظام الموظفين — يظهر تحت أزرار التحديث
    const lastSync = {};
    if (s) {
      const rows = await db.all('SELECT section, actor, created_at FROM onboarding_sync_log WHERE session_id = ? ORDER BY id DESC', [s.id]).catch(() => []);
      for (const r of rows) if (!lastSync[r.section]) lastSync[r.section] = r;
    }
    res.render('onboarding-admin', {
      applicant, session: s, steps, history, profile,
      employment, idMismatch,
      SECTION_LABELS, lastSync,
      artalsysReady: artalsys.isConfigured(),
      applicantEditable: Object.entries(APPLICANT_EDITABLE).map(([key, d]) => ({ key, label: d.label, hint: d.hint || null, oneOf: d.oneOf || null })),
      artalsysUrl: artalsys.baseUrl(),
      empFields: emp.FIELDS,
      empMissing: emp.missingRequired(employment || {}),
      link: s ? publicLink(req, s.token) : null,
      DOC_TYPES: rules.DOC_TYPES,
      engine: { ocr: ocr.isConfigured(), ai: ai.isConfigured(), aiProvider: ai.provider(), aiModel: ai.model() },
      ...(({ waReady, extraTpl }) => ({ waReady, extraTpl }))(await waState()),
      extraDocs: extraDocList(s ? requiredList(s) : []),
    });
  } catch (err) {
    console.error('[Onboarding admin]', err.message);
    res.status(500).send('خطأ في تحميل ملف الاستكمال');
  }
});

// ─── مستندات الاستكمال — نفس قاعدة مرفقات التوظيف ────────────────────────────
//  هذه المستندات أحسّ من السيرة الذاتية: هوية وآيبان وشهادات. لا معنى لتدقيق
//  صارم على مرفقات الطلب وباب مفتوح هنا — فتمرّ بنفس الطبقة تماماً.
async function resolveObDoc(docId) {
  const doc = await db.get('SELECT * FROM onboarding_documents WHERE id = ?', [docId]);
  if (!doc || !/^[A-Za-z0-9._-]+$/.test(doc.file_name || '')) return null;
  const p = path.join(OB_ROOT, String(doc.applicant_id), doc.file_name);
  if (!fs.existsSync(p)) return null;
  const applicant = await db.get('SELECT id, full_name FROM applicants WHERE id = ?', [doc.applicant_id])
    .catch(() => null);
  return {
    doc, filePath: p,
    label: rules.DOC_TYPES[doc.doc_type]?.label || doc.doc_type,
    applicantId: doc.applicant_id,
    personName: applicant?.full_name || `متقدم #${doc.applicant_id}`,
  };
}

adminRouter.get('/file/:docId', async (req, res) => {
  if (!featureOn()) return res.status(503).end();
  try {
    const d = await resolveObDoc(req.params.docId);
    if (!d) return res.status(404).send('المستند غير موجود');
    res.render('doc-view', {
      docLabel:    d.label,
      personName:  d.personName,
      applicantId: d.applicantId,
      backUrl:     `/admin/onboarding/view/${d.applicantId}`,
      rawUrl:      `/admin/onboarding/file/${d.doc.id}/raw`,
      downloadUrl: `/admin/onboarding/file/${d.doc.id}/download`,
      auditUrl:    `/admin/audit?applicant_id=${d.applicantId}`,
      kind:        docAccess.viewerKind(d.doc.file_name),
    });
  } catch (err) {
    console.error('[Onboarding file view]', err.message);
    res.status(500).send('خطأ في فتح المستند');
  }
});

adminRouter.get('/file/:docId/raw', async (req, res) => {
  if (!featureOn()) return res.status(503).end();
  try {
    const d = await resolveObDoc(req.params.docId);
    if (!d) return res.status(404).end();
    await docAccess.logView(req, {
      action: 'doc_view', targetId: d.applicantId,
      targetName: d.personName, details: `استكمال — ${d.label}`,
    });
    docAccess.sendAs(res, d.filePath, { mode: 'inline' });
  } catch (err) {
    console.error('[Onboarding file raw]', err.message);
    if (!res.headersSent) res.status(500).end();
  }
});

const obDownloadLimiter = rateLimit({
  windowMs: 10 * 60 * 1000, max: 60,
  message: { error: 'تحميلات كثيرة خلال وقت قصير — انتظر قليلاً' },
  standardHeaders: true, legacyHeaders: false,
});

adminRouter.post('/file/:docId/download', obDownloadLimiter, async (req, res) => {
  if (!featureOn()) return res.status(503).json({ error: 'الميزة غير مفعّلة' });
  try {
    const check = docAccess.normalizeReason(req.body?.reason);
    if (!check.ok) return res.status(400).json({ error: check.error });

    const d = await resolveObDoc(req.params.docId);
    if (!d) return res.status(404).json({ error: 'المستند غير موجود' });

    await docAccess.logDownload(req, {
      targetId: d.applicantId, targetName: d.personName,
      docLabel: `استكمال — ${d.label}`, reason: check.reason,
    });

    const name = docAccess.downloadName(d.label, d.personName, d.doc.file_name);
    res.set('X-Filename', encodeURIComponent(name));
    docAccess.sendAs(res, d.filePath, { mode: 'attachment', filename: name });
  } catch (err) {
    console.error('[Onboarding file download]', err.message);
    if (!res.headersSent) res.status(500).json({ error: 'تعذّر التحميل' });
  }
});

// إعادة الاستخراج على الملف المحفوظ — بلا إعادة رفع.
//  قواعد الاستخراج تتحسّن مع الوقت (تصحيح التقاط التواريخ مثلاً)، والمستندات
//  المرفوعة قبلها تبقى تحمل قيماً قديمة. هذا الزر يعيد تشغيل المسار كاملاً على
//  نفس الصورة المحفوظة.
//
//  ⚠️ القاعدة الحاكمة: ما كتبه المرشح بيده (source = user) لا يُدهس أبداً — إنسان
//     صحّح آلة، وإعادة تشغيل الآلة لا تُلغي تصحيحه. وما جاء من قراءة آلية أو
//     نموذج أو قاعدة فهو ملك للاستخراج ويُحدَّث. ولا تُكتب قيمة جديدة إلا إن
//     اجتازت التحقق — فإعادة الاستخراج لا تستطيع أن تُفسد حقلاً صحيحاً.
const reextractLimiter = rateLimit({
  windowMs: 10 * 60 * 1000, max: 30,
  message: { error: 'طلبات كثيرة — انتظر قليلاً' },
  standardHeaders: true, legacyHeaders: false,
});

adminRouter.post('/doc/:docId/reextract', reextractLimiter, async (req, res) => {
  if (!featureOn()) return res.status(503).json({ error: 'الميزة غير مفعّلة' });
  try {
    const doc = await db.get('SELECT * FROM onboarding_documents WHERE id = ?', [req.params.docId]);
    if (!doc) return res.status(404).json({ error: 'المستند غير موجود' });
    if (!/^[A-Za-z0-9._-]+$/.test(doc.file_name)) return res.status(400).json({ error: 'اسم ملف غير صالح' });

    const filePath = path.join(OB_ROOT, String(doc.applicant_id), doc.file_name);
    if (!fs.existsSync(filePath)) return res.status(410).json({ error: 'الملف الأصلي غير موجود على الخادم' });

    const applicant = await db.get('SELECT id_number FROM applicants WHERE id = ?', [doc.applicant_id]);
    const out = await processDocument({ docType: doc.doc_type, filePath, mime: doc.mime, applicant });

    const before = await db.all(
      'SELECT field_key, value, source FROM onboarding_fields WHERE session_id = ? AND doc_type = ?',
      [doc.session_id, doc.doc_type]
    );
    const prev = Object.fromEntries(before.map(f => [f.field_key, f]));

    const changed = [];
    for (const [key, f] of Object.entries(out.fields)) {
      if (!f.valid) continue;                              // لا تُفسد حقلاً بقيمة فاشلة
      if (prev[key]?.source === 'user') continue;          // تصحيح المرشح مقدَّس
      if (String(prev[key]?.value || '') === String(f.value)) continue;
      await saveField(doc.session_id, doc.doc_type, key, f.raw, f.source, f.confidence);
      changed.push({
        key,
        label: rules.fieldDef(doc.doc_type, key)?.label || key,
        from: prev[key]?.value || '',
        to: f.value,
      });
    }

    await db.run(
      `UPDATE onboarding_documents SET review = ?, ocr_text = ?, ocr_provider = ?, ocr_conf = ?,
              ai_used = ?, ai_provider = ?, ai_model = ?, warnings = ?
         WHERE id = ?`,
      [out.review, out.ocrText, out.ocrProvider, out.ocrConf,
       out.aiUsed ? 1 : 0, out.aiProvider, out.aiModel,
       JSON.stringify(out.warnings.slice(0, 5)), doc.id]
    );

    db.audit(req.session?.adminId, req.session?.adminUser || 'system', 'onboarding_reextract',
      'applicant', doc.applicant_id, null,
      `${rules.DOC_TYPES[doc.doc_type]?.label || doc.doc_type} — ${changed.length} حقل تغيّر`, req.ip).catch(() => {});

    res.json({ ok: true, changed, review: out.review, aiUsed: out.aiUsed, ocrError: out.ocrError });
  } catch (err) {
    console.error('[Onboarding reextract]', err.message);
    res.status(500).json({ error: 'تعذّرت إعادة الاستخراج' });
  }
});

// إعادة نسخة سابقة لتكون المستند الحالي — المرشح رفع ملفاً خاطئاً فوق الصحيح (عنوان وطني
// مكان شهادة الآيبان مثلاً). الحقول لا تُمسّ: هي غالباً من النسخة الصحيحة أصلاً، وإن لم
// تكن فـ«إعادة الاستخراج» بعدها تقرؤها من هذه النسخة. فلا يسقط التوقيع (بياناته لم تتغيّر).
// الملفات المولّدة (التوقيع ونموذجه) لا تُعاد — تصدر من التوقيع وحده.
adminRouter.post('/doc/:docId/restore', async (req, res) => {
  if (!featureOn()) return res.status(503).json({ error: 'الميزة غير مفعّلة' });
  try {
    const doc = await db.get('SELECT * FROM onboarding_documents WHERE id = ?', [req.params.docId]);
    if (!doc) return res.status(404).json({ error: 'المستند غير موجود' });
    if (doc.is_current) return res.status(409).json({ error: 'هذه النسخة هي الحالية أصلاً' });
    const def = rules.DOC_TYPES[doc.doc_type];
    if (!def || def.generated) return res.status(400).json({ error: 'هذا الملف يصدر من التوقيع ولا يُعاد يدوياً' });

    const cur = await db.get(
      'SELECT * FROM onboarding_documents WHERE session_id = ? AND doc_type = ? AND is_current = 1 ORDER BY id DESC LIMIT 1',
      [doc.session_id, doc.doc_type]
    );
    await db.run('UPDATE onboarding_documents SET is_current = 0 WHERE session_id = ? AND doc_type = ?', [doc.session_id, doc.doc_type]);
    // يرث «أكّده المرشح» من النسخة التي يحلّ محلها — التأكيد كان على البيانات لا على الصورة.
    // واعتماد الفريق لا يُورَّث: النسخة المعادة تُعتمد بقرار جديد بعد النظر فيها.
    const status = cur?.status === 'confirmed' ? 'confirmed' : (doc.status === 'uploaded' ? 'extracted' : doc.status);
    await db.run(
      'UPDATE onboarding_documents SET is_current = 1, status = ?, hr_decided_at = NULL, hr_decided_by = NULL WHERE id = ?',
      [status, doc.id]
    );

    const session = await db.get('SELECT * FROM onboarding_sessions WHERE id = ?', [doc.session_id]);
    if (session) await recomputeProgress(session);

    const actor = req.session?.adminName || req.session?.adminUser || 'system';
    const line = `أُعيدت نسخة سابقة من «${def.label}» (${doc.original_name || doc.file_name}) لتكون المستند الحالي`
      + (cur ? ` بدل «${cur.original_name || cur.file_name}»` : '') + ` — بواسطة ${actor}.`;
    db.run('INSERT INTO applicant_notes (applicant_id, content, type, user_name) VALUES (?, ?, ?, ?)',
      [doc.applicant_id, line.slice(0, 2000), 'follow_up', actor]).catch(() => {});
    db.audit(req.session?.adminId, req.session?.adminUser || 'system', 'onboarding_restore_doc',
      'applicant', doc.applicant_id, null, line.slice(0, 500), req.ip).catch(() => {});

    res.json({ ok: true });
  } catch (err) {
    console.error('[Onboarding restore]', err.message);
    res.status(500).json({ error: 'تعذّرت إعادة النسخة' });
  }
});

// حفظ بيانات التوظيف — الحفظ جزئي دائماً: يملأ الموظف ما لديه اليوم ويكمل غداً،
// ولا تُشترط الحقول المطلوبة إلا عند المزامنة مع النظام الأساسي.
adminRouter.post('/employment/:applicantId', async (req, res) => {
  if (!featureOn()) return res.status(503).json({ error: 'الميزة غير مفعّلة' });
  try {
    const s = await db.get(
      'SELECT * FROM onboarding_sessions WHERE applicant_id = ? ORDER BY id DESC LIMIT 1',
      [req.params.applicantId]
    );
    if (!s) return res.status(404).json({ error: 'لا توجد جلسة استكمال لهذا المتقدم' });

    // لا نقبل من الواجهة إلا ما أعلنه السجل — لا حقل خارج القائمة يصل الجدول
    const values = {};
    const errors = {};
    for (const key of emp.KEYS) {
      if (!(key in (req.body || {}))) continue;
      const v = emp.validate(key, req.body[key]);
      if (!v.ok) { errors[key] = v.error; continue; }
      values[key] = v.value;
    }
    if (Object.keys(errors).length) return res.status(422).json({ error: 'قيم غير صالحة', errors });

    const cols = Object.keys(values);
    const actor = req.session?.adminName || req.session?.adminUser || null;

    if (cols.length) {
      const insertCols = ['session_id', 'applicant_id', ...cols, 'updated_by'];
      const params = [s.id, s.applicant_id, ...cols.map(c => values[c]), actor];
      await db.run(
        `INSERT INTO onboarding_employment (${insertCols.map(c => `\`${c}\``).join(', ')})
         VALUES (${insertCols.map(() => '?').join(', ')})
         ON DUPLICATE KEY UPDATE ${[...cols, 'updated_by'].map(c => `\`${c}\` = VALUES(\`${c}\`)`).join(', ')}`,
        params
      );
    }

    const row = await loadEmployment(s.id);
    res.json({ ok: true, missing: emp.missingRequired(row || {}), employment: row });
  } catch (err) {
    console.error('[Onboarding employment]', err.message);
    res.status(500).json({ error: 'تعذّر حفظ بيانات التوظيف' });
  }
});

// ═══ المزامنة مع النظام الأساسي ═══════════════════════════════════════════
//
// خطوتان لا واحدة: «فحص» يمرّ بكل شيء بلا إنشاء، ثم «إضافة». الفحص يستدعي
// dry_run في الطرف الآخر فيرى الموظف النتيجة كاملة — بما فيها تعارض الهوية أو
// الجوال — قبل أن يضغط زر الإضافة، لا بعده.

async function syncContext(applicantId, req) {
  const applicant = await db.get('SELECT * FROM applicants WHERE id = ?', [applicantId]);
  if (!applicant) return { error: 'المتقدم غير موجود', code: 404 };

  const s = await db.get('SELECT * FROM onboarding_sessions WHERE applicant_id = ? ORDER BY id DESC LIMIT 1', [applicantId]);
  if (!s) return { error: 'لا توجد جلسة استكمال لهذا المتقدم', code: 400 };

  const { byType, fieldsByType } = await loadDocs(s.id);
  const employment = await loadEmployment(s.id);
  const built = payloadBuilder.build({ applicant, fieldsByType, employment, sessionId: s.id });

  // عوائق محلية تُشرح بالعربية قبل أي نداء خارجي — أرخص وأوضح من رفض بعيد
  const blockers = [
    ...payloadBuilder.docBlockers(s, byType),
    ...built.missing.map(label => `بيان ناقص: ${label}`),
  ];

  const notes = payloadBuilder.docNotes(s, byType);
  return { applicant, session: s, employment, payload: built.payload, blockers, notes };
}

adminRouter.get('/sync-preview/:applicantId', async (req, res) => {
  if (!featureOn()) return res.status(503).json({ error: 'الميزة غير مفعّلة' });
  try {
    const ctx = await syncContext(req.params.applicantId, req);
    if (ctx.error) return res.status(ctx.code).json({ error: ctx.error });

    const out = {
      ok: true,
      configured: artalsys.isConfigured(),
      blockers: ctx.blockers,
      notes: ctx.notes,
      payload: ctx.payload,
      employment: ctx.employment,
    };

    if (ctx.blockers.length || !artalsys.isConfigured()) return res.json(out);

    // فحص عن بُعد — لا يكتب شيئاً في النظام الأساسي
    const r = await artalsys.pushEmployee(ctx.payload, { dryRun: true });
    res.json({ ...out, remote: { status: r.status, ...r.json } });
  } catch (err) {
    console.error('[Onboarding sync-preview]', err.message);
    res.status(502).json({ error: err.message });
  }
});

adminRouter.post('/sync/:applicantId', sendLimiter, async (req, res) => {
  if (!featureOn()) return res.status(503).json({ error: 'الميزة غير مفعّلة' });
  if (!artalsys.isConfigured()) return res.status(409).json({ error: 'تكامل النظام الأساسي غير مهيأ' });

  try {
    const ctx = await syncContext(req.params.applicantId, req);
    if (ctx.error) return res.status(ctx.code).json({ error: ctx.error });
    if (ctx.blockers.length) return res.status(422).json({ error: 'الملف غير مكتمل', blockers: ctx.blockers });

    const nationalId = ctx.payload.person.national_id;

    // ① قبل الإنشاء: هل هو موظف أصلاً؟ نقطة فحص قائمة منذ زمن ومستقلة عن
    //    نقطة الإنشاء — فلو تعطّل شيء هناك بقي هذا الحاجز قائماً.
    try {
      const known = await artalsys.lookupByNationalId(nationalId);
      if (known.found) {
        await db.run(
          `UPDATE onboarding_employment SET ext_employee_id = ?, sync_status = 'duplicate', sync_error = ? WHERE session_id = ?`,
          [known.id, 'رقم الهوية مسجّل مسبقاً كموظف', ctx.session.id]
        );
        return res.status(409).json({
          ok: false, status: 'duplicate', employee_id: known.id,
          remote: { error: 'يوجد تعارض يمنع الإضافة', conflicts: { national_id: { employee_id: known.id, message: 'رقم الهوية مسجّل مسبقاً كموظف' } } },
        });
      }
    } catch (e) {
      // تعذّر الفحص لا يفتح الباب: بلا يقين أن الشخص ليس موظفاً لا نُنشئ
      return res.status(502).json({ error: `تعذّر التأكد من عدم وجود الموظف مسبقاً — ${e.message}` });
    }

    let r;
    try {
      r = await artalsys.pushEmployee(ctx.payload, { actor: req.session?.adminName || req.session?.adminUser || null });
    } catch (e) {
      // ② فشل النداء نفسه (مهلة، رد مشوّه): لا نصدّق «لم يُنشأ» قبل أن نسأل.
      //    هذا بالضبط ما أنتج نسخاً مكرّرة: خطأ في الرد فوق إنشاء ناجح.
      const after = await artalsys.lookupByNationalId(nationalId).catch(() => ({ found: false }));
      if (after.found) {
        await db.run(
          `UPDATE onboarding_employment SET ext_employee_id = ?, sync_status = 'created', sync_error = NULL, synced_at = NOW() WHERE session_id = ?`,
          [after.id, ctx.session.id]
        );
        db.run('INSERT INTO applicant_notes (applicant_id, content, type, user_name) VALUES (?, ?, ?, ?)',
          [ctx.applicant.id, `أُضيف إلى نظام الموظفين — رقم ${after.id} (رغم خطأ في الرد: ${e.message})`, 'follow_up', req.session?.adminName || null]).catch(() => {});
        return res.json({ ok: true, status: 'created', employee_id: after.id, recovered: true });
      }
      throw e;
    }

    const employeeId = r.json?.employee_id || r.json?.conflicts?.national_id?.employee_id || null;

    // نُسجّل نتيجة كل محاولة — الرفض معلومة تُحفظ لا رسالة تختفي بإغلاق النافذة
    const status = r.status === 201 ? 'created' : (r.status === 409 ? 'duplicate' : 'failed');
    const errText = r.status === 201 ? null
      : String(r.json?.error || 'تعذّرت الإضافة').slice(0, 250);

    await db.run(
      `UPDATE onboarding_employment
          SET ext_employee_id = ?, sync_status = ?, sync_error = ?, synced_at = ?
        WHERE session_id = ?`,
      [employeeId, status, errText, r.status === 201 ? new Date() : null, ctx.session.id]
    );

    const label = r.status === 201
      ? `أُضيف إلى نظام الموظفين — رقم ${employeeId}`
      : `تعذّرت الإضافة إلى نظام الموظفين — ${errText}`;

    db.run('INSERT INTO applicant_notes (applicant_id, content, type, user_name) VALUES (?, ?, ?, ?)',
      [ctx.applicant.id, label, 'follow_up', req.session?.adminName || null]).catch(() => {});
    db.audit(req.session?.adminId, req.session?.adminUser || 'system', 'onboarding_sync',
      'applicant', ctx.applicant.id, ctx.applicant.full_name, label.slice(0, 500), req.ip).catch(() => {});

    res.status(r.status === 201 ? 200 : r.status).json({
      ok: r.status === 201,
      status,
      employee_id: employeeId,
      remote: r.json,
    });
  } catch (err) {
    console.error('[Onboarding sync]', err.message);
    res.status(502).json({ error: err.message });
  }
});

// ═══ تعديل البيانات من صفحة الموارد البشرية ═══════════════════════════════
//
// الموظف يرى المستند أمامه وقد يقرأ ما أخطأت فيه الآلة أو المرشح. تعديله يُحفظ
// بمصدر «hr» وهو أعلى الترتيب في الملف الموحّد: من يصحّح على الوثيقة أوثق ممن
// يكتب من ذاكرته.

adminRouter.patch('/field/:applicantId', async (req, res) => {
  if (!featureOn()) return res.status(503).json({ error: 'الميزة غير مفعّلة' });
  try {
    const s = await db.get('SELECT * FROM onboarding_sessions WHERE applicant_id = ? ORDER BY id DESC LIMIT 1', [req.params.applicantId]);
    if (!s) return res.status(404).json({ error: 'لا توجد جلسة استكمال' });

    const { doc_type: docType, field, value } = req.body || {};
    if (!rules.DOC_KEYS.includes(String(docType))) return res.status(400).json({ error: 'نوع مستند غير معروف' });
    if (!rules.fieldDef(docType, String(field))) return res.status(400).json({ error: 'حقل غير معروف' });

    const v = await saveField(s.id, docType, String(field), String(value ?? ''), 'hr', 1);

    // المشتقات تتبع التصحيح كما تتبع إدخال المرشح
    const also = [];
    if (v.ok) {
      for (const d of rules.derivedFrom(docType, String(field), v.value)) {
        const cur = await db.get(
          'SELECT value, source FROM onboarding_fields WHERE session_id = ? AND doc_type = ? AND field_key = ?',
          [s.id, docType, d.key]
        );
        if (cur && cur.source !== 'rule' && String(cur.value || '').trim()) continue;
        const dv = await saveField(s.id, docType, d.key, d.value, 'rule', 1);
        also.push({ key: d.key, value: dv.value, valid: dv.ok });
      }
    }

    db.audit(req.session?.adminId, req.session?.adminUser || 'system', 'onboarding_edit_field',
      'applicant', Number(req.params.applicantId), null,
      `${rules.DOC_TYPES[docType]?.label || docType} / ${rules.fieldDef(docType, field)?.label || field} = ${v.value}`, req.ip).catch(() => {});

    res.json({ ok: true, value: v.value, valid: v.ok, error: v.error, also });
  } catch (err) {
    console.error('[Onboarding edit field]', err.message);
    res.status(500).json({ error: 'تعذّر الحفظ' });
  }
});

// بيانات المتقدم التي تدخل حمولة الموظف — الجوال والاسم تحديداً: خطأ فيهما
// يوقف الإضافة أو ينشئ موظفاً لا يُطابقه تسجيل الدخول.
const APPLICANT_EDITABLE = {
  full_name: { label: 'الاسم الكامل', max: 200 },
  phone:     { label: 'رقم الجوال',   pattern: /^05\d{8}$/, hint: '05XXXXXXXX' },
  email:     { label: 'البريد',       pattern: /^[^\s@]+@[^\s@]+\.[a-zA-Z]{2,}$/ },
  city:      { label: 'المدينة',      max: 60 },
  region:    { label: 'المنطقة',      max: 60 },
  gender:    { label: 'الجنس',        oneOf: ['male', 'female'] },
};

adminRouter.patch('/applicant/:applicantId', async (req, res) => {
  if (!featureOn()) return res.status(503).json({ error: 'الميزة غير مفعّلة' });
  try {
    const applicant = await db.get('SELECT * FROM applicants WHERE id = ?', [req.params.applicantId]);
    if (!applicant) return res.status(404).json({ error: 'المتقدم غير موجود' });

    const sets = [];
    const params = [];
    const changes = [];

    for (const [key, def] of Object.entries(APPLICANT_EDITABLE)) {
      if (!(key in (req.body || {}))) continue;
      const raw = String(req.body[key] ?? '').trim();

      if (raw && def.pattern && !def.pattern.test(raw)) {
        return res.status(422).json({ error: `${def.label} غير صالح${def.hint ? ` — ${def.hint}` : ''}`, field: key });
      }
      if (raw && def.oneOf && !def.oneOf.includes(raw)) {
        return res.status(422).json({ error: `${def.label} غير صالح`, field: key });
      }
      if (key === 'full_name' && raw.length < 4) {
        return res.status(422).json({ error: 'الاسم قصير جداً', field: key });
      }

      const next = raw ? raw.slice(0, def.max || 200) : null;
      if (String(applicant[key] ?? '') === String(next ?? '')) continue;

      sets.push(`\`${key}\` = ?`);
      params.push(next);
      changes.push(`${def.label}: ${applicant[key] || '—'} ← ${next || '—'}`);
    }

    if (!sets.length) return res.json({ ok: true, changed: [] });

    params.push(applicant.id);
    await db.run(`UPDATE applicants SET ${sets.join(', ')} WHERE id = ?`, params);

    // كل تعديل على بيانات متقدم يُسجَّل باسم من أجراه — البيانات تُصحَّح لا تُبدَّل بصمت
    for (const line of changes) {
      db.logActivity(applicant.id, 'تعديل بيانات المتقدم', null, line.slice(0, 255), req.session?.adminName || null).catch(() => {});
    }
    db.audit(req.session?.adminId, req.session?.adminUser || 'system', 'onboarding_edit_applicant',
      'applicant', applicant.id, applicant.full_name, changes.join(' · ').slice(0, 500), req.ip).catch(() => {});

    res.json({ ok: true, changed: changes });
  } catch (err) {
    console.error('[Onboarding edit applicant]', err.message);
    res.status(500).json({ error: 'تعذّر الحفظ' });
  }
});

/**
 * مزامنة المرفقات إلى ملف موظف قائم.
 *
 * تعمل في حالتين: بعد الإضافة الناجحة، أو حين تكون الهوية مسجّلة موظفاً مسبقاً
 * — وحينها لا نُنشئ شيئاً ولا نعدّل بياناته، بل نضيف وثائقه فقط، وبنقرة صريحة
 * من الموظف لا كأثر تلقائي للرفض.
 *
 * ملف لكل نداء: فشل واحد لا يُسقط البقية، والنتيجة تُعرض ملفاً ملفاً.
 */
// ═══ تحديث الأقسام بعد الإنشاء ═══════════════════════════════════════════
//
//  الإضافة تُنشئ الموظف مرة واحدة، وبعدها يصبح نظام الموظفين مصدر الحقيقة. ما يستجدّ
//  هنا (آيبان جديد بعد تغيير الحساب، ميلاد هجري، تصحيح عنوان، تعديل موقع أو راتب)
//  يُدفع قسماً قسماً: معاينة بالفرق (ما هناك مقابل ما هنا) ثم تطبيق صريح. الفارغ
//  عندنا لا يمسح قيمة هناك — يفرضه الطرف الآخر. والتوظيف يمسّ الرواتب فهو للمدير.

const SECTION_LABELS = { person: 'البيانات الشخصية', address: 'العنوان', bank: 'الحساب البنكي', employment: 'بيانات التوظيف' };
const COLUMN_LABELS = {
  first_name: 'الاسم الأول', father_name: 'اسم الأب', grandfather_name: 'اسم الجد', family_name: 'اسم العائلة',
  english_name: 'الاسم بالإنجليزية', national_id_expiry: 'انتهاء الهوية', birth_date: 'تاريخ الميلاد',
  birth_date_hijri: 'تاريخ الميلاد (هجري)', nationality: 'الجنسية', gender: 'الجنس', blood_type: 'فصيلة الدم',
  marital_status: 'الحالة الاجتماعية', qualification: 'المؤهل', specialization: 'التخصص', mobile_number: 'رقم الجوال',
  phone_number: 'جوال الطوارئ', email: 'البريد الإلكتروني',
  region: 'المنطقة', city: 'المدينة', street: 'الشارع والحي', building_number: 'رقم المبنى', postal_code: 'الرمز البريدي',
  bank_account: 'الآيبان', bank_name: 'البنك',
  job_title: 'المسمّى الوظيفي', preferred_zone_name: 'الموقع', basic_salary: 'الراتب الأساسي',
  living_allowance: 'بدل السكن', other_allowances: 'بدلات أخرى', actual_start: 'تاريخ المباشرة',
  contract_start: 'بداية العقد', insurance_type: 'نوع التأمين', health_insurance_company: 'شركة التأمين',
};

// الموظف في النظام الأساسي: الرقم المحفوظ، وإلا الاستدلال بالهوية (أُضيف من الاستيراد مثلاً)
async function resolveEmployeeId(applicant, employment) {
  let id = Number(employment?.ext_employee_id || 0);
  if (!id) {
    const known = await artalsys.lookupByNationalId(applicant.id_number).catch(() => ({ found: false }));
    if (known.found) id = Number(known.id);
  }
  return id || null;
}

// حمولة قسم واحد — ومعها هوية الموظف دائماً: الطرف الآخر يرفض تحديث ملفٍ بهوية غيره
function sectionPayload(payload, section) {
  const out = { person: { national_id: payload.person.national_id } };
  if (section === 'person') out.person = { ...payload.person };
  else out[section] = payload[section] || {};
  return out;
}

const describeChanges = (changes) => Object.entries(changes || {}).map(([column, c]) => ({
  column, label: COLUMN_LABELS[column] || column, from: c.from ?? null, to: c.to ?? null,
}));

async function updateContext(req, res) {
  if (!featureOn()) { res.status(503).json({ error: 'الميزة غير مفعّلة' }); return null; }
  if (!artalsys.isConfigured()) { res.status(409).json({ error: 'تكامل النظام الأساسي غير مهيأ' }); return null; }
  const section = String((req.body && req.body.section) || req.query.section || '');
  if (!SECTION_LABELS[section]) { res.status(400).json({ error: 'قسم غير معروف' }); return null; }
  const ctx = await syncContext(req.params.applicantId, req);
  if (ctx.error) { res.status(ctx.code).json({ error: ctx.error }); return null; }
  const employeeId = await resolveEmployeeId(ctx.applicant, ctx.employment);
  if (!employeeId) { res.status(422).json({ error: 'الموظف غير موجود في النظام الأساسي — أضفه أولاً ثم حدّث' }); return null; }
  return { ...ctx, section, employeeId, body: sectionPayload(ctx.payload, section) };
}

function remoteFailure(res, r) {
  const conflicts = r.json?.conflicts ? Object.values(r.json.conflicts).map(x => x.message).join(' · ') : '';
  const errors = r.json?.errors ? Object.values(r.json.errors).flat().join(' · ') : '';
  const detail = [r.json?.error || `HTTP ${r.status}`, conflicts, errors].filter(Boolean).join(' — ');
  return res.status(r.status === 409 || r.status === 422 || r.status === 404 ? r.status : 502).json({ error: detail });
}

// المعاينة: الفرق كما يراه النظام الأساسي، بلا كتابة
adminRouter.get('/update-preview/:applicantId', async (req, res) => {
  try {
    const ctx = await updateContext(req, res);
    if (!ctx) return;
    const r = await artalsys.updateEmployee(ctx.employeeId, ctx.section, ctx.body, { dryRun: true });
    if (!r.ok) return remoteFailure(res, r);
    res.json({ ok: true, employeeId: ctx.employeeId, section: ctx.section, label: SECTION_LABELS[ctx.section], changes: describeChanges(r.json.changes) });
  } catch (err) {
    console.error('[Onboarding update-preview]', err.message);
    res.status(502).json({ error: err.message });
  }
});

// التطبيق: قسم واحد، ويُسجَّل ما تغيّر فعلاً كما أكّده الطرف الآخر
adminRouter.post('/update/:applicantId', sendLimiter, async (req, res) => {
  try {
    const ctx = await updateContext(req, res);
    if (!ctx) return;
    const r = await artalsys.updateEmployee(ctx.employeeId, ctx.section, ctx.body, { actor: req.session?.adminName || req.session?.adminUser || null });
    if (!r.ok) return remoteFailure(res, r);

    const changes = describeChanges(r.json.changes);
    const actor = req.session?.adminName || req.session?.adminUser || null;
    const label = SECTION_LABELS[ctx.section];
    const summary = changes.map(c => `${c.label}: ${c.from ?? '—'} ← ${c.to}`).join('، ');
    const line = `تحديث ${label} في نظام الموظفين #${ctx.employeeId} — ${changes.length ? `${changes.length} حقل: ${summary}` : 'لا تغييرات'}`;

    await db.run(
      'INSERT INTO onboarding_sync_log (session_id, applicant_id, employee_id, section, changes, actor) VALUES (?, ?, ?, ?, ?, ?)',
      [ctx.session.id, ctx.applicant.id, ctx.employeeId, ctx.section, JSON.stringify(r.json.changes || {}).slice(0, 60000), actor]
    );
    // رقم الموظف يُحفظ إن عُرف هنا لأول مرة (أُضيف من غير المنصة)
    db.run('UPDATE onboarding_employment SET ext_employee_id = COALESCE(ext_employee_id, ?) WHERE session_id = ?', [ctx.employeeId, ctx.session.id]).catch(() => {});
    if (changes.length) {
      db.run('INSERT INTO applicant_notes (applicant_id, content, type, user_name) VALUES (?, ?, ?, ?)',
        [ctx.applicant.id, line.slice(0, 2000), 'follow_up', actor]).catch(() => {});
      db.logActivity(ctx.applicant.id, `تحديث ${label} في نظام الموظفين`, null, summary.slice(0, 255), actor).catch(() => {});
    }
    db.audit(req.session?.adminId, req.session?.adminUser || 'system', 'onboarding_update',
      'applicant', ctx.applicant.id, ctx.applicant.full_name, line.slice(0, 500), req.ip).catch(() => {});

    res.json({ ok: true, employeeId: ctx.employeeId, section: ctx.section, label, changed: changes.length, changes });
  } catch (err) {
    console.error('[Onboarding update]', err.message);
    res.status(502).json({ error: err.message });
  }
});

adminRouter.post('/sync-attachments/:applicantId', sendLimiter, async (req, res) => {
  if (!featureOn()) return res.status(503).json({ error: 'الميزة غير مفعّلة' });
  if (!artalsys.isConfigured()) return res.status(409).json({ error: 'تكامل النظام الأساسي غير مهيأ' });

  try {
    const applicant = await db.get('SELECT * FROM applicants WHERE id = ?', [req.params.applicantId]);
    if (!applicant) return res.status(404).json({ error: 'المتقدم غير موجود' });

    const s = await db.get('SELECT * FROM onboarding_sessions WHERE applicant_id = ? ORDER BY id DESC LIMIT 1', [applicant.id]);
    if (!s) return res.status(400).json({ error: 'لا توجد جلسة استكمال' });

    const employment = await loadEmployment(s.id);
    let employeeId = Number(req.body?.employee_id || employment?.ext_employee_id || 0);

    // لا رقم محفوظ؟ نسأل النظام الأساسي برقم الهوية — الموظف قد يكون أُضيف من
    // الاستيراد أو يدوياً، والوثائق تخصّه أينما أُضيف.
    if (!employeeId) {
      const known = await artalsys.lookupByNationalId(applicant.id_number).catch(() => ({ found: false }));
      if (known.found) employeeId = Number(known.id);
    }
    if (!employeeId) return res.status(422).json({ error: 'الموظف غير موجود في النظام الأساسي — زامن البيانات أولاً' });

    // وقّع المرشح ولم يصدر نموذجه (تعذّر وقت التوقيع)؟ يُصدر الآن ليُرفع مع البقية
    const before = await loadDocs(s.id);
    const bankSig = rules.DOC_TYPES.bank_change;
    if (before.byType[bankSig.signatureDoc] && !signatureState(before.byType, bankSig).formReady) {
      await issueBankForm(s).catch(e => console.error('[Onboarding sync → form]', e.message));
    }

    const docs = await db.all(
      'SELECT * FROM onboarding_documents WHERE session_id = ? AND is_current = 1 ORDER BY id ASC',
      [s.id]
    );

    const nationalId = applicant.id_number;
    const results = [];

    for (const doc of docs) {
      const label = rules.DOC_TYPES[doc.doc_type]?.label || doc.doc_type;

      // التوقيع الخام مصدر النموذج لا وثيقة في ملف الموظف
      if (rules.DOC_TYPES[doc.doc_type]?.noSync) continue;

      // المرفوض في المراجعة لا يغادر المنصة: رفعه إلى أرشيف الموظف يعني اعتماد
      // ما رفضه إنسان. يُذكر في النتيجة بسببه حتى لا يُظنّ أنه نُسي.
      if (doc.review === 'red') {
        results.push({ doc: label, ok: false, skipped: true, error: 'مرفوض في المراجعة — لم يُرفع' });
        continue;
      }

      try {
        if (!/^[A-Za-z0-9._-]+$/.test(doc.file_name || '')) throw new Error('اسم ملف غير صالح');
        const filePath = path.join(OB_ROOT, String(doc.applicant_id), doc.file_name);
        const buffer = await fs.promises.readFile(filePath);

        const r = await artalsys.uploadAttachment(employeeId, {
          buffer,
          fileName: doc.original_name || doc.file_name,
          mime: doc.mime,
          category: payloadBuilder.categoryFor(doc.doc_type, nationalId),
          // الاسم الذي حدّده الموظف يسبق الاسم المولَّد
          title: doc.sync_title || `${label} — ${nationalId || applicant.full_name}`,
          notes: 'مزامنة من منصة استكمال البيانات',
          sourceDocumentId: doc.id,
        });

        results.push({
          doc: label,
          ok: r.ok,
          duplicate: Boolean(r.json?.duplicate),
          attachment_id: r.json?.attachment_id || null,
          error: r.ok ? null : (r.json?.error || `HTTP ${r.status}`),
        });
      } catch (e) {
        results.push({ doc: label, ok: false, error: e.message });
      }
    }

    // السيرة الذاتية المرفقة بطلب التوظيف — ليست في مستندات الرحلة لكنها ملفه
    if (applicant.cv_path && !docs.some(d => d.doc_type === 'cv')) {
      try {
        const CV_ROOT = process.env.UPLOADS_PATH || path.join(__dirname, '..', 'uploads');
        const buffer = await fs.promises.readFile(path.join(CV_ROOT, 'cv', applicant.cv_path));
        const r = await artalsys.uploadAttachment(employeeId, {
          buffer,
          fileName: applicant.cv_path,
          mime: applicant.cv_path.endsWith('.pdf') ? 'application/pdf' : 'application/octet-stream',
          category: 'cv',
          title: `السيرة الذاتية — ${nationalId || applicant.full_name}`,
          notes: 'مرفقة بطلب التوظيف',
          sourceDocumentId: null,
        });
        results.push({ doc: 'السيرة الذاتية (من الطلب)', ok: r.ok, attachment_id: r.json?.attachment_id || null, error: r.ok ? null : (r.json?.error || `HTTP ${r.status}`) });
      } catch (e) {
        results.push({ doc: 'السيرة الذاتية (من الطلب)', ok: false, error: e.message });
      }
    }

    const attempted = results.filter(r => !r.skipped);
    const okCount = attempted.filter(r => r.ok).length;
    const skipped = results.length - attempted.length;
    const line = `مزامنة المرفقات إلى الموظف #${employeeId} — ${okCount} من ${attempted.length}`
      + (skipped ? ` (تُخطّي ${skipped} مرفوض)` : '');

    await db.run(
      'UPDATE onboarding_employment SET ext_employee_id = ?, attachments_synced_at = NOW() WHERE session_id = ?',
      [employeeId, s.id]
    ).catch(() => {});

    db.run('INSERT INTO applicant_notes (applicant_id, content, type, user_name) VALUES (?, ?, ?, ?)',
      [applicant.id, line, 'follow_up', req.session?.adminName || null]).catch(() => {});
    db.audit(req.session?.adminId, req.session?.adminUser || 'system', 'onboarding_attachments',
      'applicant', applicant.id, applicant.full_name, line, req.ip).catch(() => {});

    res.json({ ok: okCount === attempted.length, employee_id: employeeId, results });
  } catch (err) {
    console.error('[Onboarding sync-attachments]', err.message);
    res.status(502).json({ error: err.message });
  }
});

// إصدار نموذج تغيير الحساب من توقيع المرشح المحفوظ (أو إعادة إصداره بعد تصحيح بيانات)
adminRouter.post('/bank-form/:applicantId', sendLimiter, async (req, res) => {
  if (!featureOn()) return res.status(503).json({ error: 'الميزة غير مفعّلة' });
  if (!artalsys.isConfigured()) return res.status(409).json({ error: 'تكامل النظام الأساسي غير مهيأ' });
  try {
    const s = await db.get('SELECT * FROM onboarding_sessions WHERE applicant_id = ? ORDER BY id DESC LIMIT 1', [req.params.applicantId]);
    if (!s) return res.status(400).json({ error: 'لا توجد جلسة استكمال' });
    const docId = await issueBankForm(s);
    db.audit(req.session?.adminId, req.session?.adminUser || 'system', 'onboarding_bank_form',
      'applicant', s.applicant_id, null, 'إصدار نموذج تغيير الحساب الموقّع', req.ip).catch(() => {});
    res.json({ ok: true, docId });
  } catch (err) {
    console.error('[Onboarding bank-form]', err.message);
    res.status(502).json({ error: err.message });
  }
});

// اسم الوثيقة كما ستظهر في أرشيف الموظف — يحدّده موظف الاستقطاب قبل المزامنة
adminRouter.patch('/doc/:docId/title', async (req, res) => {
  if (!featureOn()) return res.status(503).json({ error: 'الميزة غير مفعّلة' });
  try {
    const title = String(req.body?.title || '').trim().slice(0, 190);
    const doc = await db.get('SELECT id FROM onboarding_documents WHERE id = ?', [req.params.docId]);
    if (!doc) return res.status(404).json({ error: 'المستند غير موجود' });
    await db.run('UPDATE onboarding_documents SET sync_title = ? WHERE id = ?', [title || null, doc.id]);
    res.json({ ok: true, title: title || null });
  } catch (err) {
    res.status(500).json({ error: 'تعذّر الحفظ' });
  }
});

// قرار HR على مستند — الاستثناءات وحدها تصل إلى إنسان، وهذا مكان تسجيلها.
adminRouter.post('/doc/:docId/review', async (req, res) => {
  if (!featureOn()) return res.status(503).json({ error: 'الميزة غير مفعّلة' });
  try {
    const review = String(req.body?.review || '');
    if (!['green', 'yellow', 'red'].includes(review)) return res.status(400).json({ error: 'قيمة غير صالحة' });
    const note = String(req.body?.note || '').slice(0, 250) || null;
    const doc = await db.get('SELECT * FROM onboarding_documents WHERE id = ?', [req.params.docId]);
    if (!doc) return res.status(404).json({ error: 'المستند غير موجود' });

    // نُسجّل «من قرّر ومتى» لا الحالة وحدها: أخضرُ الاستخراج الآلي وأخضرُ قرار
    // الإنسان يبدوان سواءً في عمود review، والفرق بينهما هو ما يفتح باب الإضافة.
    await db.run(
      'UPDATE onboarding_documents SET review = ?, hr_note = ?, hr_decided_at = NOW(), hr_decided_by = ? WHERE id = ?',
      [review, note, req.session?.adminName || req.session?.adminUser || null, doc.id]
    );
    db.audit(req.session?.adminId, req.session?.adminUser || 'system', 'onboarding_review',
      'applicant', doc.applicant_id, null, `${rules.DOC_TYPES[doc.doc_type]?.label || doc.doc_type} → ${review}`, req.ip).catch(() => {});
    // الاعتماد يُكمل المستند ولو لم يضغط المرشح «تأكيد» — فالشريط يتبع القرار فوراً
    const sess = await db.get('SELECT * FROM onboarding_sessions WHERE id = ?', [doc.session_id]);
    const p = sess ? await recomputeProgress(sess) : null;
    res.json({ ok: true, review, progress: p ? p.progress : null });
  } catch (err) {
    console.error('[Onboarding review]', err.message);
    res.status(500).json({ error: 'تعذّر الحفظ' });
  }
});

// ═══ الموظف المؤقت من لوحة العمليات ═══════════════════════════════════════
//
//  لوحة العمليات تضيف الموظف في نظام الموظفين ببيانات أساسية ليدخل التطبيق ويداوم،
//  ثم يسلّمه النظام إلينا (POST /api/hooks/quick-hire — routes/hooks.js) لنكمل ملفه:
//  نجد متقدمه بالهوية أو ننشئه، نستأنف رحلته أو نفتح واحدة، ونرسل له الرابط من رقمنا
//  (قرار: الرابط لا يدخل رسالة الترحيب هناك — المتابعة كلها مع رقم فريق التوظيف).
//  بعدها يراجع الفريق ويطبّق الأقسام (القائمة أعلاه) ثم يعتمد اكتمال الملف.

const QUICK_ACTOR = 'النظام (لوحة العمليات)';
const REMIND_AFTER_DAYS = 3;

// 05XXXXXXXX كما يُخزَّن جوال المتقدم — النظام الآخر يرسله 9665XXXXXXXX
function localPhone(value) {
  const m = String(value || '').replace(/\D/g, '').match(/^(?:966|0)?(5\d{8})$/);
  return m ? `0${m[1]}` : null;
}

// طلب بلا جلسة موظف (hook أو مؤقِّت): الفاعل «النظام»، والرابط من PUBLIC_BASE_URL
function systemReq(req) {
  return {
    session: { adminId: null, adminName: QUICK_ACTOR, adminUser: QUICK_ACTOR },
    ip: req?.ip || null,
    protocol: req?.protocol || 'https',
    get: (h) => (req?.get ? req.get(h) : 'jobs.artalsecurity.com'),
  };
}

// ─── نسخة طلب الإضافة إلى مجموعة الإسنادات ─────────────────────────────────
//  قرار المالك (2026-11-22): حين يصل الموظفَ رابط المرفقات من رقم التوظيف تصل
//  المجموعةَ نفسها التي تُرسل فيها الإسنادات نسخةٌ من الرقم نفسه، ومعها «بواسطة»
//  ورابط المرفقات نفسه (قرار المالك: ليتابعه المشرف مع الموظف).
//  HIRE_GROUP_CHAT_ID يغيّر المجموعة، وقيمة off توقفها.
const HIRE_GROUP_DEFAULT = '120363385699307538@g.us';
const hireGroupChat = () => {
  const v = String(process.env.HIRE_GROUP_CHAT_ID || '').trim();
  if (/^(off|false|0|none)$/i.test(v)) return '';
  return /^\d{10,}@g\.us$/.test(v) ? v : HIRE_GROUP_DEFAULT;
};

// kind: gate = رابط المرفقات الأساسية (قبل الإضافة) · complete = رابط الاستكمال (بعدها)
function hireGroupText(entry, link, kind = 'gate') {
  const complete = kind === 'complete';
  return [
    complete ? '📋 *استكمال ملف موظف — لوحة العمليات*' : '📋 *طلب إضافة موظف — لوحة العمليات*',
    `الاسم: ${entry.fullName || '—'}`,
    `الهوية: ${entry.nationalId}`,
    complete && entry.employeeId ? `رقم الموظف: ${entry.employeeId}` : null,
    entry.phone ? `الجوال: ${entry.phone}` : null,
    entry.zone ? `الموقع: ${entry.zone}` : null,
    entry.jobTitle ? `المسمّى: ${entry.jobTitle}` : null,
    '',
    complete
      ? 'أُضيف لنظام الموظفين وأُرسل له رابط استكمال باقي بياناته ومستنداته.'
      : 'أُرسل له رابط رفع المرفقات الأساسية (الهوية، الآيبان). لا يُضاف لنظام الموظفين حتى يرفعها.',
    link ? `الرابط: ${link}` : null,
    `بواسطة: ${entry.addedBy || 'لوحة العمليات'}`,
    complete ? (entry.employeeId ? `#موظف_${entry.employeeId}` : null) : `#طلب_${entry.requestId}`,
  ].filter(v => v !== null).join('\n');
}

/**
 * لا يرمي ولا يُنتظر: نسخة داخلية لا يجوز أن تؤخّر ردّ الطلب (مهلة الطرف الآخر 8 ث)
 * ولا أن تُفشله. الرقم: أول رقم OpenWA متصل (waGroup.sendMessage → openwa.sendToGroup)،
 * ثم Wappi إن هُيّئ — Chatwoot لا يرسل إلى المجموعات. الفشل ملاحظة في ملفه.
 */
async function notifyHireGroup(entry, applicant, link = null, kind = 'gate') {
  const chatId = hireGroupChat();
  if (!chatId) return { status: 'skipped', reason: 'off' };
  const text = hireGroupText(entry, link, kind);
  try {
    const openwa = require('../utils/openwa');
    const waGroup = require('../utils/waGroup');
    // أول رقم OpenWA متصل (artal-sys ثم artal)، ثم Wappi — مستقل عن مزوّد المتقدمين
    if (openwa.groupReady() || waGroup.status().wappi) {
      await waGroup.sendMessage(chatId, text);
    } else {
      return { status: 'skipped', reason: 'لا رقم يرسل إلى المجموعات (OpenWA أو Wappi)' };
    }
    return { status: 'sent', reason: '' };
  } catch (e) {
    const reason = String(e.message || 'خطأ غير معروف').slice(0, 200);
    console.error('[Onboarding hire-group]', reason);
    if (applicant?.id) {
      db.run('INSERT INTO applicant_notes (applicant_id, content, type, user_name) VALUES (?, ?, ?, ?)',
        [applicant.id, `⚠️ لم تصل نسخة ${kind === 'complete' ? 'رابط الاستكمال' : 'طلب الإضافة'} إلى مجموعة الإسنادات — ${reason}`, 'follow_up', QUICK_ACTOR]).catch(() => {});
    }
    return { status: 'failed', reason };
  }
}

/**
 * إرسال رابط الاستكمال بقالب واتساب المعتمد — نفس قالب زر «إرسال بواتساب» ونفس
 * تسجيله في ملف المتقدم. لا يرمي: يعود بالحالة ليُحفظ «لم يُرسل» بسببه.
 *
 * @returns {Promise<{status:'sent'|'skipped'|'failed', reason:string}>}
 */
async function deliverOnboardingLink(applicant, link, label) {
  try {
    const WT = require('../utils/waTemplates');
    const notify = require('../utils/notify');
    const settings = await db.getSettings();
    if (!notify.waReady(settings)) return { status: 'skipped', reason: notify.waNotReadyReason(settings) };
    if (!WT.ready(settings, 'onboarding', true)) return { status: 'skipped', reason: 'لم يُحدَّد اسم قالب الاستكمال في الإعدادات' };

    const r = await notify.sendApplicantTemplate({
      applicant, tplKey: 'onboarding', kind: 'onboarding', vars: { link }, settings, actor: QUICK_ACTOR,
    });
    if (r.status === 'sent') {
      const line = `${WT.get('onboarding').noteLabel} عبر واتساب (${label}) — ${link}`;
      db.run('INSERT INTO applicant_notes (applicant_id, content, type, user_name) VALUES (?, ?, ?, ?)',
        [applicant.id, line, 'follow_up', QUICK_ACTOR]).catch(() => {});
      db.logActivity(applicant.id, WT.get('onboarding').noteLabel, null, `واتساب — ${label}`.slice(0, 255), QUICK_ACTOR).catch(() => {});
    }
    return { status: r.status, reason: r.reason || '' };
  } catch (e) {
    return { status: 'failed', reason: e.message || 'خطأ غير معروف' };
  }
}

/**
 * استقبال موظف أُضيف مؤقتاً. آمن للتكرار: إعادة الطلب نفسه (محاولة ثانية من الطرف
 * الآخر) لا تنشئ متقدماً ثانياً ولا ترسل الرابط مرتين.
 *
 * @param {{employeeId:number, nationalId:string, fullName:string, phone:?string,
 *          jobTitle:?string, zone:?string, addedBy:?string}} entry
 */
async function quickHire(entry, req) {
  const sysReq = systemReq(req);

  // ① المتقدم: صاحب رحلة استكمال أولاً (فيها مستنداته)، وإلا أحدث طلب، وإلا ننشئه
  const rows = await db.all(
    `SELECT a.*, (SELECT MAX(s.id) FROM onboarding_sessions s WHERE s.applicant_id = a.id) AS last_session
       FROM applicants a WHERE a.id_number = ?`,
    [entry.nationalId]
  );
  rows.sort((x, y) => (Number(y.last_session || 0) - Number(x.last_session || 0)) || (y.id - x.id));
  let applicant = rows[0] || null;
  let created = false;

  // ليس له طلب عندنا: لا نُنشئ له طلباً بالنيابة — يدخل «التوصيات» وتصله دعوة التسجيل
  // برابطه الشخصي (قرار المالك). حين يسجّل بنفسه يعود routes/apply.js إلى هنا فتُفتح
  // رحلته. وإن كان قد سجّل (بهوية كتبها بشكل مختلف) نكمل على طلبه مباشرة.
  if (!applicant) {
    let leads = null;
    try { leads = require('./leads'); } catch (e) { leads = null; }
    if (leads && leads.featureOn()) {
      const viaLead = await leads.quickHireLead(entry, req);
      if (!viaLead.ok || !viaLead.applicantId) return viaLead;
      applicant = await db.get('SELECT * FROM applicants WHERE id = ?', [viaLead.applicantId]);
      if (!applicant) return { ...viaLead, applicantId: undefined };
    }
  }

  // ميزة التوصيات معطّلة: المسار الاحتياطي — ننشئ المتقدم مباشرة حتى لا ينقطع الطريق
  if (!applicant) {
    if (!entry.phone) return { ok: false, code: 422, error: 'رقم جوال غير صالح — لا يمكن إنشاء المتقدم' };
    if (!entry.fullName) return { ok: false, code: 422, error: 'الاسم ناقص — لا يمكن إنشاء المتقدم' };
    // «تم التعيين» لا «جديد»: هو موظف فعلاً، فلا يدخل طابور الفرز ولا يُتواصل معه كمتقدم
    const ins = await db.run(
      `INSERT INTO applicants (full_name, id_number, phone, source, status, ext_check_done, ext_found, ext_employee_id, ext_checked_at)
       VALUES (?, ?, ?, 'لوحة العمليات', 'hired', 1, 1, ?, NOW())`,
      [entry.fullName.slice(0, 200), entry.nationalId, entry.phone, entry.employeeId]
    );
    applicant = await db.get('SELECT * FROM applicants WHERE id = ?', [ins.insertId]);
    created = true;
  } else {
    // كل تقديماته تُعلَّم «موظف» — نفس أعمدة الفحص القائم، وحالته (status) لا تُمسّ
    await db.run(
      `UPDATE applicants SET ext_check_done = 1, ext_found = 1, ext_employee_id = ?, ext_checked_at = NOW()
        WHERE id_number = ? AND (ext_found IS NULL OR ext_found = 0)`,
      [entry.employeeId, applicant.id_number]
    );
  }

  // ② الرحلة: السارية تُستخدم، والميتة تُحيا بمستنداتها، وإلا جديدة
  const { token, reused, revived, sessionId } = await ensureSession(sysReq, applicant);
  const sessionState = reused ? 'reused' : (revived ? 'revived' : 'created');

  // ③ الربط بملفه هناك + علامة «مؤقت»
  const before = await loadEmployment(sessionId);
  const first = !before || !before.quick_add;
  await db.run(
    `INSERT INTO onboarding_employment (session_id, applicant_id, ext_employee_id, sync_status, quick_add, quick_add_at, quick_add_by)
     VALUES (?, ?, ?, 'duplicate', 1, NOW(), ?)
     ON DUPLICATE KEY UPDATE
       ext_employee_id = VALUES(ext_employee_id),
       sync_status = IF(sync_status = 'created', sync_status, 'duplicate'),
       sync_error = NULL,
       quick_add = 1,
       quick_add_at = COALESCE(quick_add_at, NOW()),
       quick_add_by = COALESCE(quick_add_by, VALUES(quick_add_by))`,
    [sessionId, applicant.id, entry.employeeId, entry.addedBy ? String(entry.addedBy).slice(0, 100) : null]
  );

  if (first) {
    const details = [
      entry.addedBy ? `بواسطة ${entry.addedBy}` : null,
      entry.zone ? `الموقع: ${entry.zone}` : null,
      entry.jobTitle ? `المسمّى: ${entry.jobTitle}` : null,
    ].filter(Boolean).join(' · ');
    const line = `أُضيف مؤقتاً من لوحة العمليات إلى نظام الموظفين — رقم ${entry.employeeId}${details ? ` (${details})` : ''}. يُستكمل ملفه من هنا.`;
    db.run('INSERT INTO applicant_notes (applicant_id, content, type, user_name) VALUES (?, ?, ?, ?)',
      [applicant.id, line.slice(0, 2000), 'follow_up', QUICK_ACTOR]).catch(() => {});
    db.logActivity(applicant.id, 'إضافة مؤقتة من لوحة العمليات', null, `موظف #${entry.employeeId}`, QUICK_ACTOR).catch(() => {});
    db.audit(null, QUICK_ACTOR, 'quick_hire', 'applicant', applicant.id, applicant.full_name, line.slice(0, 500), req?.ip || null).catch(() => {});
  }

  // ④ الرابط: لا يُرسل لمن أكمل مستنداته، ولا يُرسل مرتين لنفس الإضافة
  const session = await db.get('SELECT * FROM onboarding_sessions WHERE id = ?', [sessionId]);
  let linkSent = before?.link_status || null;
  let reason = '';

  if (isStubApplicant(applicant)) {
    // أُضيف للنظام بمرفقاته الأساسية ولم يسجّل بياناته بعد: يُدعى للتسجيل برابطه الشخصي،
    // وبعد تسجيله يصله رابط باقي المستندات (routes/apply.js) — لا رابطان معاً.
    const r = await inviteStubToRegister(applicant, entry, req);
    // «invited» لا «sent»: ما خرج دعوة التسجيل لا رابط المستندات — وإلا ظنّ المسار بعد
    // تسجيله أن الرابط أُرسل فلم يرسله
    linkSent = r.status === 'sent' ? 'invited' : r.status;
    reason = r.reason;
  } else if (session && (session.status === 'submitted' || Number(session.progress) >= 100)) {
    linkSent = 'not_needed';
  } else if (linkSent !== 'sent') {
    const completeLink = publicLink(sysReq, token);
    const r = await deliverOnboardingLink(applicant, completeLink, 'موظف مؤقت من لوحة العمليات');
    linkSent = r.status;
    reason = r.reason;
    // رابط الاستكمال وصله ← نسخة للمجموعة (التذكير بعد 3 أيام لا يُنسخ)
    if (linkSent === 'sent') notifyHireGroup(entry, applicant, completeLink, 'complete').catch(() => {});
  }

  // المقارنة تُحسب هنا لا في SQL: «? = 'sent'» تقارن معاملاً مُعَدّاً بنص ثابت، وفي قاعدة
  // الإنتاج يأخذ كلٌّ منهما ترتيب حروف مختلفاً (general_ci مقابل unicode_ci) فيرفض الخادم
  // الاستعلام «Illegal mix of collations» — بعد أن يكون الرابط قد أُرسل (22 نوفمبر 2026).
  await db.run(
    `UPDATE onboarding_employment
        SET link_status = ?, link_error = ?, link_sent_at = IF(? = 1 AND link_sent_at IS NULL, NOW(), link_sent_at)
      WHERE session_id = ?`,
    [linkSent, ['sent', 'not_needed', 'invited'].includes(linkSent) ? null : String(reason || '').slice(0, 250), linkSent === 'sent' ? 1 : 0, sessionId]
  );

  return {
    ok: true,
    applicant_id: applicant.id,
    applicant_created: created,
    session_id: sessionId,
    session: sessionState,
    // للطرف الآخر: «أُرسل له شيء» — دعوة التسجيل أو رابط المستندات
    link_sent: linkSent === 'invited' ? 'sent' : linkSent,
    invited_to_register: linkSent === 'invited' || undefined,
    reason: reason || undefined,
  };
}

// ساعات مقبولة بتوقيت الرياض — لا رسالة منتصف الليل
function daytimeInRiyadh() {
  const hour = Number(new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hour12: false, timeZone: 'Asia/Riyadh' }).format(new Date()));
  return hour >= 9 && hour < 20;
}

/**
 * تذكير واحد لكل موظف مؤقت وصله الرابط ولم يكمل مستنداته بعد ثلاثة أيام.
 * «الحجز» قبل الإرسال (reminded_at) يمنع تكرار التذكير لو تعدّدت نسخ الخادم.
 */
async function remindQuickAdds() {
  if (!featureOn() || process.env.QUICK_ADD_REMINDER === 'false') return 0;
  if (!daytimeInRiyadh()) return 0;

  const rows = await db.all(
    `SELECT e.id, e.applicant_id, s.token
       FROM onboarding_employment e
       JOIN onboarding_sessions s ON s.id = e.session_id
      WHERE e.quick_add = 1 AND e.profile_completed_at IS NULL
        AND e.link_status = 'sent' AND e.reminded_at IS NULL
        AND e.link_sent_at < NOW() - INTERVAL ${REMIND_AFTER_DAYS} DAY
        AND s.revoked_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > NOW())
        AND s.status <> 'submitted'
      ORDER BY e.id LIMIT 20`
  );

  let sent = 0;
  for (const row of rows) {
    const claim = await db.run('UPDATE onboarding_employment SET reminded_at = NOW() WHERE id = ? AND reminded_at IS NULL', [row.id]);
    if (!claim.affectedRows) continue;
    const applicant = await db.get('SELECT * FROM applicants WHERE id = ?', [row.applicant_id]);
    if (!applicant) continue;
    const r = await deliverOnboardingLink(applicant, publicLink(systemReq(null), row.token), 'تذكير للموظف المؤقت');
    if (r.status === 'sent') sent++;
    else console.warn(`[Onboarding remind] applicant #${row.applicant_id}: ${r.reason}`);
  }
  return sent;
}

let reminderTimer = null;
function startQuickAddReminders() {
  if (reminderTimer) return;
  reminderTimer = setInterval(() => {
    remindQuickAdds().catch(e => console.error('[Onboarding remind]', e.message));
    // ومن دُعي للتسجيل (لم يكن له طلب) ولم يسجّل بعد — نفس القاعدة: مرة واحدة ونهاراً
    if (daytimeInRiyadh()) {
      try { require('./leads').remindQuickHires().catch(e => console.error('[Leads remind]', e.message)); } catch (e) { /* ميزة التوصيات غير محمّلة */ }
    }
  }, 60 * 60 * 1000);
  reminderTimer.unref();
}

// اعتماد اكتمال ملف الموظف المؤقت — النظام الأساسي يفحص الأساسيات ويرفض بقائمة الناقص
async function completeContext(req, res) {
  if (!featureOn()) { res.status(503).json({ error: 'الميزة غير مفعّلة' }); return null; }
  if (!artalsys.isConfigured()) { res.status(409).json({ error: 'تكامل النظام الأساسي غير مهيأ' }); return null; }
  const ctx = await syncContext(req.params.applicantId, req);
  if (ctx.error) { res.status(ctx.code).json({ error: ctx.error }); return null; }
  if (!ctx.employment?.quick_add) { res.status(409).json({ error: 'هذا الملف ليس لموظف مؤقت من لوحة العمليات' }); return null; }
  const employeeId = await resolveEmployeeId(ctx.applicant, ctx.employment);
  if (!employeeId) { res.status(422).json({ error: 'الموظف غير موجود في النظام الأساسي' }); return null; }
  return { ...ctx, employeeId, nationalId: ctx.payload.person.national_id };
}

adminRouter.get('/complete-preview/:applicantId', async (req, res) => {
  try {
    const ctx = await completeContext(req, res);
    if (!ctx) return;
    const r = await artalsys.completeEmployee(ctx.employeeId, ctx.nationalId, { dryRun: true });
    if (r.status === 422 && Array.isArray(r.json?.missing)) return res.json({ ok: true, ready: false, missing: r.json.missing });
    if (!r.ok) return remoteFailure(res, r);
    res.json({ ok: true, ready: true, missing: [], completed: Boolean(r.json.completed) });
  } catch (err) {
    console.error('[Onboarding complete-preview]', err.message);
    res.status(502).json({ error: err.message });
  }
});

adminRouter.post('/complete/:applicantId', sendLimiter, async (req, res) => {
  try {
    const ctx = await completeContext(req, res);
    if (!ctx) return;
    const r = await artalsys.completeEmployee(ctx.employeeId, ctx.nationalId);
    if (!r.ok) return remoteFailure(res, r);

    const actor = req.session?.adminName || req.session?.adminUser || null;
    await db.run(
      'UPDATE onboarding_employment SET profile_completed_at = COALESCE(profile_completed_at, NOW()), profile_completed_by = COALESCE(profile_completed_by, ?) WHERE session_id = ?',
      [actor, ctx.session.id]
    );
    const line = `اعتُمد اكتمال ملف الموظف #${ctx.employeeId} — لم يعد «مؤقتاً» في نظام الموظفين`;
    db.run('INSERT INTO applicant_notes (applicant_id, content, type, user_name) VALUES (?, ?, ?, ?)',
      [ctx.applicant.id, line, 'follow_up', actor]).catch(() => {});
    db.logActivity(ctx.applicant.id, 'اعتماد اكتمال ملف الموظف', null, `موظف #${ctx.employeeId}`, actor).catch(() => {});
    db.audit(req.session?.adminId, req.session?.adminUser || 'system', 'onboarding_complete',
      'applicant', ctx.applicant.id, ctx.applicant.full_name, line, req.ip).catch(() => {});

    res.json({ ok: true, employeeId: ctx.employeeId });
  } catch (err) {
    console.error('[Onboarding complete]', err.message);
    res.status(502).json({ error: err.message });
  }
});

// ═══ بوابة المرفقات الأساسية — طلب إضافة موظف من لوحة العمليات ═══════════════
//
//  قرار الموارد البشرية: لا يُضاف موظف لنظام الموظفين ولا تصله بيانات الدخول إلا وله
//  مرفقان على الأقل: الهوية والآيبان. فزر «إضافة موظف» هناك صار
//  طلباً يسألنا (POST /api/hooks/hire-request):
//    • لهما وهويته تطابق ← نجيب «جاهز» فيُنشأ فوراً.
//    • ليست له ← نفتح له رحلةً تعمل «بوابةً»: تعرضهما وحدهما وزر «تم». حين يضغطه
//      والقراءة الآلية سليمة والهوية تطابق ما أدخلته العمليات يُنشأ الموظف هناك.
//  بعدها يعود المسار المعتاد: يصلنا quick-hire فيُدعى ليسجّل بياناته ويكمل الباقي لاحقاً،
//  والفريق يراجع ويزامن بأزراره — لا مزامنة تلقائية لبيانات المستندات.

// قرار الموارد البشرية (2026-12-06): الهوية والآيبان فقط — العنوان الوطني صار مع باقي
// المستندات في رحلة الاستكمال بعد الإضافة (BASE_KEYS)، لا شرطاً للإضافة.
const GATE_DOCS = ['id_iqama', 'iban'];
const GATE_KEYS = { id_iqama: 'id', iban: 'iban' };
const GATE_REQUIRED = GATE_DOCS.join(',');

const gateOpen = (session) => Boolean(session?.hire_request_id)
  && (session.gate_status === 'pending' || session.gate_status === 'needs_review');

// سجل أساسي أنشأناه من بيانات لوحة العمليات (اسم وهوية وجوال) ولم يسجّل صاحبه بياناته بعد
const isStubApplicant = (a) => Boolean(a) && a.source === 'لوحة العمليات' && !a.consent_at && !a.email;

/**
 * حالة المرفقات الأساسية لرحلة: أيها اكتمل، ورقم الهوية المقروء من المستند ومصدره.
 * «اكتمل» بقاعدة الرحلة نفسها (isDone): أكّده المرشح ولم يُرفض، أو اعتمده فريق التوظيف.
 */
function gateState(session, byType, fieldsByType) {
  const docs = {};
  for (const type of GATE_DOCS) docs[GATE_KEYS[type]] = isDone(byType[type] || null);

  const idField = fieldsByType?.id_iqama?.id_number || null;
  const idNumber = idField && idField.valid ? String(idField.value || '').trim() : '';
  const idDoc = byType.id_iqama || null;

  return {
    docs,
    complete: GATE_DOCS.every(t => docs[GATE_KEYS[t]]),
    missing: GATE_DOCS.filter(t => !docs[GATE_KEYS[t]]).map(t => rules.DOC_TYPES[t].label),
    idNumber,
    idMatches: Boolean(idNumber) && idNumber === String(session.gate_national_id || '').trim(),
    // قرأته الآلة (ocr/ai) أم كتبه المرشح بيده؟ والمعتمد من فريق التوظيف يُغني عن السؤال
    idMachineRead: Boolean(idField) && idField.source !== 'user',
    idApprovedByStaff: Boolean(idDoc && idDoc.review === 'green' && idDoc.hr_decided_at),
  };
}

// سطر المرحلة في صفحة التوصيات — نفس ما يراه الطرف الآخر
async function setLeadStage(requestId, stage, extra = {}) {
  if (!requestId) return;
  const sets = ['stage = ?'];
  const params = [String(stage).slice(0, 120)];
  for (const [k, v] of Object.entries(extra)) { sets.push(`${k} = ?`); params.push(v); }
  await db.run(`UPDATE leads SET ${sets.join(', ')} WHERE hire_request_id = ?`, [...params, requestId]).catch(() => {});
}

/**
 * استقبال طلب الإضافة. آمن للتكرار: إعادة الطلب نفسه لا تنشئ سجلاً ثانياً ولا ترسل
 * الرابط مرتين.
 *
 * @param {{requestId:number, nationalId:string, fullName:?string, phone:?string,
 *          jobTitle:?string, zone:?string, addedBy:?string}} entry
 */
async function hireRequest(entry, req) {
  const sysReq = systemReq(req);

  const rows = await db.all(
    `SELECT a.*, (SELECT MAX(s.id) FROM onboarding_sessions s WHERE s.applicant_id = a.id) AS last_session
       FROM applicants a WHERE a.id_number = ?`,
    [entry.nationalId]
  );
  rows.sort((x, y) => (Number(y.last_session || 0) - Number(x.last_session || 0)) || (y.id - x.id));
  let applicant = rows[0] || null;

  // ① له المرفقات الأساسية وهويته في المستند تطابق؟ ← جاهز: يُنشأ هناك فوراً
  if (applicant && applicant.last_session) {
    const session = await db.get('SELECT * FROM onboarding_sessions WHERE id = ?', [applicant.last_session]);
    const { byType, fieldsByType } = await loadDocs(session.id);
    const state = gateState({ ...session, gate_national_id: entry.nationalId }, byType, fieldsByType);
    if (state.complete && state.idMatches) {
      await db.run(
        `UPDATE onboarding_sessions SET hire_request_id = ?, gate_national_id = ?, gate_status = 'fulfilled', gate_fulfilled_at = NOW(), gate_note = NULL WHERE id = ?`,
        [entry.requestId, entry.nationalId, session.id]
      );
      db.run('INSERT INTO applicant_notes (applicant_id, content, type, user_name) VALUES (?, ?, ?, ?)',
        [applicant.id, `طلبت لوحة العمليات إضافته لنظام الموظفين${entry.addedBy ? ` (${entry.addedBy})` : ''} — مرفقاته الأساسية مكتملة فأُضيف مباشرة.`, 'follow_up', QUICK_ACTOR]).catch(() => {});
      return { ok: true, ready: true, applicant_id: applicant.id, docs: state.docs };
    }
  }

  // ② ليس جاهزاً: نحتاج سجلاً نعلّق عليه رحلة المرفقات — من بيانات العمليات إن لم يكن له طلب
  let created = false;
  if (!applicant) {
    if (!entry.phone) return { ok: false, code: 422, error: 'رقم جوال غير صالح — لا يمكن مراسلته برابط المرفقات' };
    if (!entry.fullName) return { ok: false, code: 422, error: 'الاسم ناقص' };
    // سجل أساسي (اسم وهوية وجوال) — يكمل بياناته بنفسه لاحقاً من نموذج التسجيل فيُحدَّث هذا
    // السجل نفسه. «تم التعيين» حتى لا يدخل طابور فرز المتقدمين الجدد.
    const ins = await db.run(
      `INSERT INTO applicants (full_name, id_number, phone, source, status) VALUES (?, ?, ?, 'لوحة العمليات', 'hired')`,
      [entry.fullName.slice(0, 200), entry.nationalId, entry.phone]
    );
    applicant = await db.get('SELECT * FROM applicants WHERE id = ?', [ins.insertId]);
    created = true;
  }

  // ③ الرحلة: الجديدة تطلب الأساسية وحدها؛ القائمة تبقى بمطلوباتها والبوابة تعرض الأساسية
  const { token, sessionId } = await ensureSession(sysReq, applicant, { required: GATE_REQUIRED });
  const before = await db.get('SELECT * FROM onboarding_sessions WHERE id = ?', [sessionId]);
  const first = Number(before.hire_request_id) !== Number(entry.requestId);
  await db.run(
    `UPDATE onboarding_sessions
        SET hire_request_id = ?, gate_national_id = ?, gate_employee_id = NULL, gate_fulfilled_at = NULL,
            gate_status = IF(hire_request_id = ? AND gate_status = 'needs_review', 'needs_review', 'pending'),
            gate_link_status = IF(hire_request_id = ?, gate_link_status, NULL)
      WHERE id = ?`,
    [entry.requestId, entry.nationalId, entry.requestId, entry.requestId, sessionId]
  );

  // ④ صفحة التوصيات: سطر للطلب يتابعه فريق التوظيف — له رابط التسجيل الذي يُرسل بعد الإضافة
  let leadId = null;
  try {
    const leads = require('./leads');
    if (leads.featureOn()) {
      leadId = await leads.hireRequestLead({ ...entry, stage: 'بانتظار المرفقات الأساسية (الهوية، الآيبان)' }, req);
    }
  } catch (e) { console.error('[Onboarding hire-request] lead:', e.message); }

  if (first) {
    const details = [
      entry.addedBy ? `بواسطة ${entry.addedBy}` : null,
      entry.zone ? `الموقع: ${entry.zone}` : null,
      entry.jobTitle ? `المسمّى: ${entry.jobTitle}` : null,
    ].filter(Boolean).join(' · ');
    const line = `طلبت لوحة العمليات إضافته لنظام الموظفين${details ? ` (${details})` : ''}. لا يُضاف حتى يرفع الهوية والآيبان.`;
    db.run('INSERT INTO applicant_notes (applicant_id, content, type, user_name) VALUES (?, ?, ?, ?)',
      [applicant.id, line.slice(0, 2000), 'follow_up', QUICK_ACTOR]).catch(() => {});
    db.logActivity(applicant.id, 'طلب إضافة من لوحة العمليات', null, `طلب #${entry.requestId}`, QUICK_ACTOR).catch(() => {});
    db.audit(null, QUICK_ACTOR, 'hire_request', 'applicant', applicant.id, applicant.full_name, line.slice(0, 500), req?.ip || null).catch(() => {});
  }

  // ⑤ رابط المرفقات — مرة واحدة لكل طلب
  let linkSent = first ? null : (before.gate_link_status || null);
  let reason = '';
  if (linkSent !== 'sent') {
    const gateLink = publicLink(sysReq, token);
    const r = await deliverOnboardingLink(applicant, gateLink, 'المرفقات الأساسية — طلب إضافة من لوحة العمليات');
    linkSent = r.status;
    reason = r.reason;
    await db.run('UPDATE onboarding_sessions SET gate_link_status = ?, gate_note = ? WHERE id = ?',
      [linkSent, linkSent === 'sent' ? null : String(reason || '').slice(0, 250), sessionId]);
    // وصل الموظفَ الرابط ← نسخة للمجموعة، مرة لكل إرسال ناجح
    if (linkSent === 'sent') notifyHireGroup(entry, applicant, gateLink).catch(() => {});
  }

  const { byType, fieldsByType } = await loadDocs(sessionId);
  const state = gateState({ gate_national_id: entry.nationalId }, byType, fieldsByType);

  return {
    ok: true, ready: false,
    applicant_id: applicant.id, applicant_created: created, lead_id: leadId, session_id: sessionId,
    link_sent: linkSent, reason: reason || undefined, docs: state.docs,
  };
}

/** إلغاء الطلب من لوحة العمليات: تُغلق البوابة (الرحلة نفسها تبقى إن كانت لمتقدم قائم). */
async function cancelHireRequest(requestId) {
  const r = await db.run(
    `UPDATE onboarding_sessions SET gate_status = 'cancelled', gate_note = 'أُلغي الطلب من لوحة العمليات'
      WHERE hire_request_id = ? AND gate_status IN ('pending', 'needs_review')`,
    [requestId]
  );
  await db.run(
    `UPDATE leads SET stage = 'أُلغي طلب الإضافة من لوحة العمليات', status = IF(status = 'applied', status, 'closed'),
            close_reason = IF(status = 'applied', close_reason, 'أُلغي طلب الإضافة من لوحة العمليات'), closed_at = IF(status = 'applied', closed_at, NOW())
      WHERE hire_request_id = ?`,
    [requestId]
  ).catch(() => {});
  return { ok: true, cancelled: r.affectedRows };
}

/**
 * زر «تم»: يفحص المرفقات الأساسية ومطابقة الهوية ثم يطلب إنشاء الموظف في نظام الموظفين.
 * byStaff = فريق التوظيف راجع وضغط «تفعيل» — يُغني عن شرط القراءة الآلية لرقم الهوية.
 *
 * @returns {Promise<{code:number, body:object}>}
 */
async function activateGate(session, { byStaff = false, actor = null } = {}) {
  if (!gateOpen(session)) {
    if (session.gate_status === 'fulfilled') return { code: 200, body: { ok: true, already: true } };
    return { code: 409, body: { error: 'لا يوجد طلب إضافة قائم على هذا الرابط' } };
  }

  const applicant = await db.get('SELECT * FROM applicants WHERE id = ?', [session.applicant_id]);
  const { byType, fieldsByType } = await loadDocs(session.id);
  const state = gateState(session, byType, fieldsByType);
  const review = async (reason) => {
    await db.run("UPDATE onboarding_sessions SET gate_status = 'needs_review', gate_note = ? WHERE id = ?", [String(reason).slice(0, 250), session.id]);
    await setLeadStage(session.hire_request_id, `يحتاج مراجعة: ${reason}`);
    artalsys.hireRequestEvent(session.hire_request_id, 'needs_review', { reason: String(reason).slice(0, 250) });
  };

  if (!state.complete) {
    return { code: 422, body: { error: `لم يكتمل بعد: ${state.missing.join('، ')}. ارفع كل مستند وراجِع بياناته ثم اضغط «تأكيد».`, missing: state.missing, docs: state.docs } };
  }

  if (!state.idMatches) {
    await review(`رقم الهوية في المستند (${state.idNumber || 'غير مقروء'}) لا يطابق ما أدخلته لوحة العمليات (${session.gate_national_id})`);
    return { code: 422, body: { error: 'رقم الهوية في المستند المرفوع لا يطابق رقم هويتك المسجّل عندنا. ارفع هويتك أنت، أو تواصل مع فريق التوظيف.', mismatch: true, docs: state.docs } };
  }

  // «عبر القراءة الآلية»: رقم كتبه المرشح بيده لا يفتح الباب وحده — يراجعه الفريق ثم يفعّل
  if (!byStaff && !state.idMachineRead && !state.idApprovedByStaff) {
    await review('رقم الهوية أُدخل يدوياً لا بالقراءة الآلية — يحتاج مراجعة المستند');
    return { code: 202, body: { ok: false, review: true, message: 'استلمنا مستنداتك. فريق التوظيف يراجعها الآن وسيُفعَّل حسابك بعد المراجعة.', docs: state.docs } };
  }

  let r;
  try {
    r = await artalsys.fulfillHireRequest(session.hire_request_id, state.idNumber);
  } catch (e) {
    return { code: 502, body: { error: 'تعذّر الاتصال بنظام الموظفين الآن — أعد المحاولة بعد قليل.', detail: e.message } };
  }

  if (!r.ok) {
    const why = r.json?.error || `HTTP ${r.status}`;
    // ملغى أو غير موجود هناك: البوابة تُغلق. غير ذلك (جوال لموظف آخر…) يراجعه الفريق.
    if (r.status === 404 || why === 'الطلب ملغى') {
      await cancelHireRequest(session.hire_request_id);
      return { code: 409, body: { error: 'أُلغي طلب إضافتك. تواصل مع فريق التوظيف.' } };
    }
    await review(`تعذّر إنشاؤه في نظام الموظفين: ${why}`);
    return { code: 409, body: { error: 'تعذّر تفعيل حسابك الآن. فريق التوظيف سيتواصل معك.', detail: why } };
  }

  const employeeId = Number(r.json.employee_id) || null;
  // نظام الموظفين أنشأه بقيم «غير معروف» (ميلاد 1900-01-01، بلا آيبان) — نملؤها فوراً
  // بما قُرئ آلياً من المرفقات الأساسية. «already» = أُنشئ قبلاً وقد يكون الفريق عدّله: لا نلمسه.
  const auto = r.json.already ? null : await applyGateDocs(session, employeeId).catch(e => ({ error: e.message }));
  // البوابة تُغلق والرحلة تتّسع لباقي المستندات الأساسية — يكملها لاحقاً من الرابط نفسه
  const required = [...new Set([...requiredList(session), ...rules.BASE_KEYS])].join(',');
  await db.run(
    `UPDATE onboarding_sessions SET gate_status = 'fulfilled', gate_fulfilled_at = NOW(), gate_employee_id = ?, gate_note = NULL, required_docs = ? WHERE id = ?`,
    [employeeId, required, session.id]
  );
  await recomputeProgress({ ...session, required_docs: required });
  await setLeadStage(session.hire_request_id, `أُضيف لنظام الموظفين #${employeeId} — بانتظار تسجيل بياناته واستكمال ملفه`, { ext_employee_id: employeeId });

  const line = `اكتملت مرفقاته الأساسية (الهوية، الآيبان) وطابقت هويته — أُضيف إلى نظام الموظفين برقم ${employeeId}${byStaff ? ` بتفعيل ${actor || 'فريق التوظيف'}` : ''} وأُرسلت له بيانات الدخول.`;
  db.run('INSERT INTO applicant_notes (applicant_id, content, type, user_name) VALUES (?, ?, ?, ?)',
    [applicant.id, line, 'follow_up', actor || QUICK_ACTOR]).catch(() => {});
  db.logActivity(applicant.id, 'أُضيف لنظام الموظفين — اكتملت المرفقات الأساسية', null, `موظف #${employeeId}`, actor || QUICK_ACTOR).catch(() => {});
  db.audit(null, actor || QUICK_ACTOR, 'hire_request_fulfilled', 'applicant', applicant.id, applicant.full_name, line.slice(0, 500), null).catch(() => {});

  if (auto?.error) console.error(`[Onboarding gate → auto apply] #${employeeId}: ${auto.error}`);
  return { code: 200, body: { ok: true, employee_id: employeeId } };
}

// المصادر التي يوثق بها دون مراجعة: قرأتها الآلة من المستند، أو اشتقّتها قاعدة، أو صحّحها
// فريق التوظيف. ما كتبه المرشح بيده (user) لا يُرسل تلقائياً — يراجعه الفريق ثم يطبّقه.
const TRUSTED_SOURCES = new Set(['ocr', 'ai', 'rule', 'hr']);

/**
 * يملأ ملف الموظف المُنشأ للتو من المرفقات الأساسية: الميلاد وانتهاء الهوية والجنسية والاسم
 * الإنجليزي (الهوية)، العنوان (العنوان الوطني)، الآيبان والبنك (الشهادة) — المقروء آلياً فقط.
 * الاسم العربي لا يُمسّ (أدخلته العمليات وبه يُعرف)، والمنطقة لا تُستنتج من المدينة.
 * نظام الموظفين يتجاهل الفارغ، فالحقل الذي لم يُقرأ يبقى كما هو هناك.
 *
 * @returns {Promise<{applied: string[], typed: string[]}>}
 */
async function applyGateDocs(session, employeeId) {
  if (!employeeId || !artalsys.isConfigured()) return { applied: [], typed: [] };
  const applicant = await db.get('SELECT id, id_number, full_name FROM applicants WHERE id = ?', [session.applicant_id]);
  const { fieldsByType } = await loadDocs(session.id);

  const trusted = {};
  const typed = [];
  // العنوان الوطني ليس من البوابة، لكن من رفعه قبل إضافته يُملأ عنوانه كما كان
  for (const type of [...GATE_DOCS, 'national_address']) {
    trusted[type] = {};
    for (const [key, f] of Object.entries(fieldsByType[type] || {})) {
      if (!f.valid || !String(f.value || '').trim()) continue;
      if (TRUSTED_SOURCES.has(f.source)) trusted[type][key] = f;
      else typed.push(rules.fieldDef(type, key)?.label || key);
    }
  }

  const { payload } = payloadBuilder.build({
    applicant: { id: applicant.id, id_number: applicant.id_number },
    fieldsByType: trusted, employment: null, sessionId: session.id,
  });
  const nationalId = String(applicant.id_number);
  const p = payload.person;
  const a = payload.address;
  const sections = {
    person: { national_id: nationalId, birth_date: p.birth_date, birth_date_hijri: p.birth_date_hijri,
      national_id_expiry: p.national_id_expiry, nationality: p.nationality, name_en: p.name_en },
    address: { city: trusted.national_address?.city ? a.city : null, street: a.street,
      building_number: a.building_number, postal_code: a.postal_code },
    bank: payload.bank,
  };

  const applied = [];
  const failed = [];
  for (const [section, data] of Object.entries(sections)) {
    const values = Object.entries(data).filter(([k, v]) => k !== 'national_id' && v != null && v !== '');
    if (!values.length) continue;
    const body = section === 'person' ? { person: data } : { person: { national_id: nationalId }, [section]: data };
    try {
      const r = await artalsys.updateEmployee(employeeId, section, body);
      if (!r.ok) { failed.push(`${SECTION_LABELS[section]}: ${r.json?.error || `HTTP ${r.status}`}`); continue; }
      const changes = describeChanges(r.json.changes);
      await db.run(
        'INSERT INTO onboarding_sync_log (session_id, applicant_id, employee_id, section, changes, actor) VALUES (?, ?, ?, ?, ?, ?)',
        [session.id, applicant.id, employeeId, section, JSON.stringify(r.json.changes || {}).slice(0, 60000), 'النظام — من المستندات عند الإضافة']
      );
      if (changes.length) applied.push(`${SECTION_LABELS[section]} (${changes.map(c => c.label).join('، ')})`);
    } catch (e) {
      failed.push(`${SECTION_LABELS[section]}: ${e.message}`);
    }
  }

  const line = [
    applied.length ? `مُلئ ملفه في نظام الموظفين #${employeeId} مما قُرئ آلياً من مرفقاته: ${applied.join(' · ')}.` : null,
    typed.length ? `لم يُرسل ما كتبه بيده (${[...new Set(typed)].join('، ')}) — راجعه ثم طبّقه من «تحديث أقسام الملف».` : null,
    failed.length ? `تعذّر: ${failed.join(' · ')} — طبّقه يدوياً.` : null,
    'بيانات التوظيف (الراتب والمسمّى والموقع) تُطبَّق من قسمها بعد إدخالها.',
  ].filter(Boolean).join(' ');
  db.run('INSERT INTO applicant_notes (applicant_id, content, type, user_name) VALUES (?, ?, ?, ?)',
    [applicant.id, line.slice(0, 2000), 'follow_up', QUICK_ACTOR]).catch(() => {});
  return { applied, typed, failed };
}

// المرشح يضغط «تم» في صفحة المرفقات الأساسية
publicRouter.post('/:token/activate', uploadLimiter, resolveToken, async (req, res) => {
  try {
    const r = await activateGate(req.obSession);
    res.status(r.code).json(r.body);
  } catch (err) {
    console.error('[Onboarding activate]', err.message);
    res.status(500).json({ error: 'تعذّر إتمام الطلب — أعد المحاولة بعد قليل.' });
  }
});

// فريق التوظيف راجع المستندات (رقم هوية أُدخل يدوياً مثلاً) ويفعّل بنفسه
adminRouter.post('/activate/:applicantId', sendLimiter, async (req, res) => {
  if (!featureOn()) return res.status(503).json({ error: 'الميزة غير مفعّلة' });
  if (!artalsys.isConfigured()) return res.status(409).json({ error: 'تكامل النظام الأساسي غير مهيأ' });
  try {
    const session = await db.get('SELECT * FROM onboarding_sessions WHERE applicant_id = ? ORDER BY id DESC LIMIT 1', [req.params.applicantId]);
    if (!session) return res.status(404).json({ error: 'لا توجد رحلة استكمال لهذا المتقدم' });
    const r = await activateGate(session, { byStaff: true, actor: req.session?.adminName || req.session?.adminUser || null });
    res.status(r.code === 202 ? 200 : r.code).json(r.body);
  } catch (err) {
    console.error('[Onboarding admin activate]', err.message);
    res.status(502).json({ error: err.message });
  }
});

/**
 * أُضيف للنظام ولم يسجّل بياناته بعد: دعوة التسجيل برابطه الشخصي من صفحة التوصيات.
 * توصيته تحمل رقم الموظف، فحين يسجّل يكمل routes/apply.js الطريق (رابط باقي المستندات).
 */
async function inviteStubToRegister(applicant, entry, req) {
  try {
    const leads = require('./leads');
    if (!leads.featureOn()) return { status: 'skipped', reason: 'ميزة التوصيات غير مفعّلة' };
    const r = await leads.quickHireLead({ ...entry, nationalId: applicant.id_number, phone: applicant.phone, fullName: applicant.full_name }, req);
    return { status: r.link_sent || 'skipped', reason: r.reason || r.error || '' };
  } catch (e) {
    return { status: 'failed', reason: e.message || 'خطأ غير معروف' };
  }
}

// ─── لوحدة وكيل التوظيف (modules/staffing/docs.js) ──────────────────────────
//  إضافتان لا تغيّران شيئاً مما فوقهما — تستعملان الأدوات نفسها:
//  مرشح نجح في مقابلة حملة تُفتح له رحلة المرفقات الأساسية (الهوية والآيبان) ويصله
//  الرابط، فحين تضغط العمليات «طلب إضافة» يجد hireRequest مرفقاته مكتملة فيُنشأ فوراً.
async function campaignGateLink(applicantId, label = 'المرفقات الأساسية — نجح في مقابلة حملة توظيف') {
  if (!featureOn()) return { ok: false, status: 'skipped', reason: 'ميزة الاستكمال غير مفعّلة' };
  const applicant = await db.get('SELECT id, full_name, phone, id_number, region, city, landing_page FROM applicants WHERE id = ?', [applicantId]);
  if (!applicant) return { ok: false, status: 'skipped', reason: 'المتقدم غير موجود' };
  const sysReq = systemReq(null);
  const { token, sessionId } = await ensureSession(sysReq, applicant, { required: GATE_REQUIRED });
  const link = publicLink(sysReq, token);
  const r = await deliverOnboardingLink(applicant, link, label);
  return { ok: r.status === 'sent', status: r.status, reason: r.reason || '', sessionId, link };
}

/** هل اكتملت المرفقات الأساسية لآخر رحلة للمتقدم، وهويتها تطابق رقم هويته؟ قراءة فقط */
async function gateReadiness(applicantId) {
  const applicant = await db.get('SELECT id, id_number FROM applicants WHERE id = ?', [applicantId]);
  if (!applicant) return null;
  const session = await db.get('SELECT * FROM onboarding_sessions WHERE applicant_id = ? ORDER BY id DESC LIMIT 1', [applicantId]);
  if (!session) return { complete: false, idMatches: false, missing: GATE_DOCS.map(t => rules.DOC_TYPES[t].label), sessionId: null, fulfilled: false };
  const { byType, fieldsByType } = await loadDocs(session.id);
  const st = gateState({ ...session, gate_national_id: applicant.id_number }, byType, fieldsByType);
  return {
    complete: st.complete, idMatches: st.idMatches, missing: st.missing, sessionId: session.id,
    fulfilled: session.gate_status === 'fulfilled', employeeId: session.gate_employee_id || null,
  };
}

module.exports = {
  publicRouter, adminRouter, featureOn, quickHire, localPhone, remindQuickAdds, startQuickAddReminders,
  hireRequest, cancelHireRequest, isStubApplicant, GATE_DOCS, notifyHireGroup, hireGroupText,
  campaignGateLink, gateReadiness,
};
