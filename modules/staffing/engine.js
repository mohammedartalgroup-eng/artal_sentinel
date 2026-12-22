/**
 * engine.js — محرّك حملات التوظيف: من نقص في موقع إلى التعيين.
 *
 * الرحلة:
 *   حملة (يدوية، أو من «بدء البحث» في النظام الرئيسي) → قائمة مرشحين بقواعد ثابتة
 *   ونقاط يُحفظ سببها → يعتمدها المدير بإرسال الموجة الأولى → دورة في الخلفية ترسل
 *   رسالة واحدة كل 20 ثانية على الأكثر بسقف يومي وساعات إرسال → الرد يصل عبر
 *   الـ webhook (inbound.js) فيُفهم بقواعد ثابتة (والنص الحر بالنموذج إن فُعّل) →
 *   المهتم تُعرض عليه 3 مواعيد ويحجز → الموظف يسجّل نتيجة المقابلة → الناجح يصله
 *   رابط المرفقات → اكتمالها يُبلَّغ للنظام الرئيسي «جاهز» → العمليات تضغط «طلب إضافة»
 *   → التعيين يُلتقط ويُحسب → اكتمال العدد يغلق الحملة.
 *
 * كل خطوة آلية خلف مفتاحها في settings.js، وكلها مطفأة افتراضياً. بإطفاء
 * wa_campaigns_enabled لا يخرج أي إرسال، وتبقى البيانات كما هي.
 *
 * الضمانات:
 *  • الاختيار والترتيب والتوقيت قواعد ثابتة يُعرف سببها؛ النموذج يصنّف فقط.
 *  • لا يُغيَّر أي جدول قائم إلا ما يغيّره مسار المقابلات نفسه عند الحجز (booking.js).
 *  • رسالة جماعية واحدة كل 20 ثانية على الأكثر مهما تعددت نسخ الخادم (قفل في القاعدة).
 *  • «إيقاف» تُحترم دائماً، حتى والحملات مطفأة.
 *
 * ⚠️ لا يرمي عند التحميل.
 */

const crypto = require('crypto');
const schema = require('./schema');
const S = require('./settings');
const geo = require('./geo');
const T = require('./texts');
const channel = require('./channel');
const booking = require('./booking');
const db = schema.db;

const SEND_GAP_MS = 20000;
const MAX_WAVE = 30;
const STALE_SENDING_MIN = 10;
const MAX_SLOT_ROUNDS = 3;
const MAX_QUESTIONS = 3;
const RECONCILE_EVERY_MS = 2 * 60 * 1000;
const READY_CHECK_MIN = 10;
const SYS = 'وكيل التوظيف';

const STATE_LABELS = {
  pool: 'في القائمة', queued: 'في انتظار الإرسال', sending: 'يُرسل الآن', contacted: 'أُرسلت — بانتظار الرد',
  send_failed: 'تعذّر الإرسال', no_reply: 'لم يرد', interested: 'مهتم', slots_offered: 'عُرضت عليه مواعيد',
  interview_booked: 'مقابلة محجوزة', interviewed: 'تمت المقابلة', passed: 'نجح في المقابلة', docs_pending: 'يرفع المرفقات',
  ready: 'جاهز للتعيين', hired: 'تعيّن', declined: 'غير مهتم', needs_review: 'يحتاج موظفاً', not_suitable: 'لا يناسب',
  opted_out: 'طلب الإيقاف', removed: 'أُزيل', released: 'أُغلقت الحملة قبله',
};
const STATUS_LABELS = { draft: 'مسودة — بانتظار الاعتماد', active: 'نشطة', paused: 'متوقفة مؤقتاً', closed: 'مغلقة' };

const NOT_SENT = ['pool', 'queued', 'sending', 'send_failed', 'removed'];
// «مشغول»: لا يدخل حملة أخرى نشطة
const BUSY_STATES = ['queued', 'sending', 'contacted', 'interested', 'slots_offered', 'interview_booked', 'interviewed',
  'passed', 'docs_pending', 'ready', 'needs_review'];
// في الطريق إلى التعيين — يُحسب عند تقدير حجم الموجة التالية
const HOPEFUL = ['interested', 'slots_offered', 'interview_booked', 'interviewed', 'passed', 'docs_pending', 'ready'];
// ما يضبطه الموظف يدوياً من صفحة الحملة
const STAFF_STATES = ['contacted', 'interested', 'declined', 'needs_review', 'interviewed', 'passed', 'not_suitable', 'hired', 'removed', 'pool'];
const sqlList = (list) => list.map(s => `'${s}'`).join(', ');

// ─── الإعدادات ───────────────────────────────────────────────────────────────
const settings = () => S.get();
const invalidate = () => S.invalidate();

async function enabled() {
  if (!schema.state.ok) return false;
  return S.on(await settings(), 'wa_campaigns_enabled');
}

// ─── وقت الرياض ──────────────────────────────────────────────────────────────
function riyadhMinutes(ms = Date.now()) {
  const d = new Date(ms + 3 * 3600e3);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}
const riyadhDate = (ms = Date.now()) => new Date(ms + 3 * 3600e3).toISOString().slice(0, 10);
function hhmm(v, fallback) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(v || '').trim());
  if (!m) return fallback;
  const h = Number(m[1]), mi = Number(m[2]);
  return h < 24 && mi < 60 ? h * 60 + mi : fallback;
}
function withinHours(s, ms = Date.now()) {
  const from = hhmm(s.campaign_send_from, 9 * 60);
  const to = hhmm(s.campaign_send_to, 21 * 60);
  const now = riyadhMinutes(ms);
  return from <= to ? now >= from && now < to : now >= from || now < to;
}

// ─── فهم الرد بقواعد ثابتة ───────────────────────────────────────────────────
const norm = (list) => new Set(list.map(geo.normalizeAr));
const YES = norm(['نعم', 'نعم انا جاهز', 'نعم، أنا جاهز', 'انا جاهز', 'جاهز', 'نعم جاهز', 'ايوه', 'ايوا', 'ايوة', 'ايه', 'اي', 'اكيد', 'تمام',
  'موافق', 'اوكي', 'ok', 'okay', 'yes', '1', 'مهتم', 'نعم مهتم', 'انا مهتم', 'ابشر', 'حاضر', 'طيب', 'اكيد جاهز']);
const NO = norm(['لا', 'لا ارغب حاليا', 'لا أرغب حالياً', 'لا ارغب', 'لا ارغب حاليا شكرا', 'غير مهتم', 'مو مهتم', 'ماني مهتم', 'لا شكرا',
  'لا شكرا لك', '2', 'ما ابي', 'مابي', 'لا اريد', 'no', 'لا مو مهتم', 'توظفت', 'لا توظفت']);
const STOP = ['ايقاف', 'stop', 'لا تراسلني', 'لا ترسلوا لي', 'الغاء الاشتراك', 'unsubscribe'].map(geo.normalizeAr);
const RESLOT = norm(['غير مناسب', 'مو مناسب', 'ما يناسبني', 'لا يناسبني', 'ما يناسب', 'ولا واحد', 'ولا موعد', 'غيرها',
  'مواعيد اخرى', 'موعد اخر', 'وقت اخر', 'غير مناسبة', 'مو مناسبة']);

function classifyReply(text) {
  const t = geo.normalizeAr(text);
  if (!t) return 'unclear';
  if (STOP.some(w => t === w || t.startsWith(w + ' '))) return 'stop';
  if (t.length > 40) return 'unclear';
  if (YES.has(t)) return 'yes';
  if (NO.has(t)) return 'no';
  return 'unclear';
}
const isReslot = (text) => RESLOT.has(geo.normalizeAr(text));

// ─── السجل ───────────────────────────────────────────────────────────────────
async function event(campaignId, candidateId, type, data = null, actor = null) {
  try {
    await db.run('INSERT INTO campaign_events (campaign_id, candidate_id, type, data, actor) VALUES (?, ?, ?, ?, ?)',
      [campaignId, candidateId, type, data == null ? null : JSON.stringify(data).slice(0, 4000), actor ? String(actor).slice(0, 100) : null]);
  } catch (e) { console.error('[Staffing] event:', e.message); }
}

async function activity(applicantId, action, value) {
  try { await db.logActivity(applicantId, String(action).slice(0, 100), null, value ? String(value).slice(0, 250) : null, `${SYS}`); }
  catch (e) { console.error('[Staffing] activity:', e.message); }
}

// ─── الإبلاغ للنظام الرئيسي (طابور) ───────────────────────────────────────────
async function report(c, type, data = {}) {
  if (!c?.need_id) return;
  try { await require('./link').enqueue(c, type, data); }
  catch (e) { console.error('[Staffing] report:', e.message); }
}

// ─── إنشاء الحملة ────────────────────────────────────────────────────────────
function cityList() {
  try { return require('../../routes/regions').SA_REGIONS.flatMap(r => r.cities); } catch { return []; }
}

const clipStr = (v, max) => String(v ?? '').trim().slice(0, max);

function siteCardOf(input) {
  const src = input.site_card && typeof input.site_card === 'object' ? input.site_card : {
    salary: input.card_salary, hours: input.card_hours, days_off: input.card_days_off, location: input.card_location, notes: input.card_notes,
  };
  return {
    salary: clipStr(src.salary, 300), hours: clipStr(src.hours, 300), days_off: clipStr(src.days_off, 200),
    location: clipStr(src.location, 300), notes: clipStr(src.notes, 500),
  };
}

function validate(input, { needCity = true } = {}) {
  const out = {
    title: clipStr(input.title, 160), city: clipStr(input.city, 60), job_title: clipStr(input.job_title, 100) || null,
    gender: ['male', 'female', 'any'].includes(input.gender) ? input.gender : null,
    radius_km: Number.parseInt(input.radius_km, 10), count_needed: Number.parseInt(input.count_needed, 10),
    deadline: /^\d{4}-\d{2}-\d{2}$/.test(String(input.deadline || '')) ? input.deadline : null,
    site: input.site || geo.parseLatLng(input.location),
    site_card: siteCardOf(input),
    interviewers: booking.emailList(input.interviewers).join(',') || null,
  };
  if (out.title.length < 3) return { error: 'اكتب اسم الموقع (3 أحرف على الأقل)' };
  if (needCity && !cityList().includes(out.city)) return { error: 'اختر المدينة من القائمة' };
  if (!out.site) return { error: 'إحداثيات الموقع غير مفهومة — الصق «خط العرض، خط الطول» أو رابط خرائط Google الكامل' };
  if (!out.gender) return { error: 'اختر الجنس المطلوب' };
  if (!Number.isInteger(out.radius_km) || out.radius_km < 1 || out.radius_km > 100) return { error: 'نصف القطر بين 1 و100 كم' };
  if (!Number.isInteger(out.count_needed) || out.count_needed < 1 || out.count_needed > 200) return { error: 'العدد المطلوب بين 1 و200' };
  return { value: out };
}

async function createCampaign(input, actor) {
  if (!schema.state.ok) throw new Error('مخطط الوحدة غير جاهز');
  const v = validate(input);
  if (v.error) return { error: v.error };
  const c = v.value;
  const r = await db.run(
    `INSERT INTO staffing_campaigns (title, city, city_source, job_title, gender, site_lat, site_lng, radius_km, count_needed, deadline, site_card, interviewers, created_by)
     VALUES (?, ?, 'manual', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [c.title, c.city, c.job_title, c.gender, c.site.lat, c.site.lng, c.radius_km, c.count_needed, c.deadline,
     JSON.stringify(c.site_card), c.interviewers, actor]
  );
  await event(r.insertId, null, 'created', { city: c.city, radius_km: c.radius_km, count: c.count_needed }, actor);
  const pool = await buildPool(r.insertId, actor);
  return { id: r.insertId, pool };
}

/** تعديل حملة قائمة. المدينة والإحداثيات قبل الاعتماد فقط، والقائمة تُعاد حينها */
async function editCampaign(id, input, actor) {
  const c = await getCampaign(id);
  if (!c) throw new Error('الحملة غير موجودة');
  if (c.status === 'closed') throw new Error('الحملة مغلقة');
  const merged = {
    title: input.title ?? c.title, city: c.status === 'draft' ? (input.city ?? c.city) : c.city,
    job_title: input.job_title ?? c.job_title, gender: input.gender ?? c.gender,
    radius_km: input.radius_km ?? c.radius_km, count_needed: input.count_needed ?? c.count_needed,
    deadline: input.deadline === undefined ? (c.deadline ? riyadhDate(new Date(c.deadline).getTime()) : '') : input.deadline,
    site: { lat: Number(c.site_lat), lng: Number(c.site_lng) },
    site_card: input.card_salary !== undefined || input.site_card ? siteCardOf(input) : c.site_card,
    interviewers: input.interviewers ?? c.interviewers,
  };
  // حملة من النظام الرئيسي قد تصل بلا مدينة (لم تُستنتج): تُعدَّل بقية حقولها، والمدينة تُختار لاحقاً
  const v = validate(merged, { needCity: Boolean(merged.city) });
  if (v.error) throw new Error(v.error);
  const n = v.value;
  if (n.count_needed < c.count_hired) throw new Error(`تعيّن ${c.count_hired} فعلاً — لا يقل العدد عنهم`);
  await db.run(
    `UPDATE staffing_campaigns SET title = ?, city = ?, city_source = IF(city <> ?, 'manual', city_source), job_title = ?, gender = ?,
            radius_km = ?, count_needed = ?, deadline = ?, site_card = ?, interviewers = ? WHERE id = ?`,
    [n.title, n.city, n.city, n.job_title, n.gender, n.radius_km, n.count_needed, n.deadline, JSON.stringify(n.site_card), n.interviewers, c.id]
  );
  await event(c.id, null, 'edited', { city: n.city, radius_km: n.radius_km, count: n.count_needed, gender: n.gender }, actor);
  let pool = null;
  if (c.status === 'draft' && n.city) pool = await buildPool(c.id, actor);
  return { ok: true, pool };
}

async function getCampaign(id) {
  const c = await db.get('SELECT * FROM staffing_campaigns WHERE id = ?', [id]);
  if (!c) return null;
  c.site_card = (() => { try { return JSON.parse(c.site_card || '{}') || {}; } catch { return {}; } })();
  c.pool_summary = (() => { try { return JSON.parse(c.pool_summary || 'null'); } catch { return null; } })();
  return c;
}

async function tableExists(name) {
  const [rows] = await db.query('SHOW TABLES LIKE ?', [name]);
  return rows.length > 0;
}

// ─── بناء القائمة (الفلترة والترتيب) ─────────────────────────────────────────
function scoreOf(a, c, dist, prevReleased) {
  let score = 0;
  const reasons = [];
  const add = (n, why) => { score += n; reasons.push(`${n > 0 ? '+' : ''}${n} ${why}`); };
  if (dist != null) {
    if (dist <= 5) add(30, `يبعد ${dist.toFixed(1)} كم`);
    else if (dist <= 10) add(20, `يبعد ${dist.toFixed(1)} كم`);
    else add(10, `يبعد ${dist.toFixed(1)} كم`);
  } else {
    reasons.push('0 حيّه غير معروف المسافة');
  }
  if (a.status === 'shortlisted' || a.status === 'interviewed') add(20, a.status === 'shortlisted' ? 'مرشح للمقابلة' : 'تمت مقابلته');
  if (a.status === 'on_hold') add(15, 'احتياطي');
  if (a.status === 'on_hold_women' && c.gender !== 'male') add(15, 'احتياطي نساء');
  const ageDays = (Date.now() - new Date(a.created_at).getTime()) / 864e5;
  if (ageDays <= 30) add(15, 'قدّم خلال 30 يوماً');
  else if (ageDays <= 90) add(5, 'قدّم خلال 90 يوماً');
  if (Number(a.has_car) === 1) add(10, 'يملك سيارة');
  if (Number(a.rating) > 0) add(5 * Number(a.rating), `تقييم ${a.rating}/5`);
  if (prevReleased) add(10, 'أبدى اهتماماً في حملة سابقة');
  return { score, reasons };
}

async function buildPool(campaignId, actor = null) {
  const c = await getCampaign(campaignId);
  if (!c) throw new Error('الحملة غير موجودة');
  if (c.status !== 'draft') throw new Error('تُعاد القائمة قبل الاعتماد فقط');
  if (!c.city) throw new Error('حدّد مدينة الموقع أولاً');

  const [hasIv, hasOb] = await Promise.all([tableExists('interviews'), tableExists('onboarding_sessions')]);
  const params = [c.city];
  let genderSql = '';
  if (c.gender !== 'any') { genderSql = 'AND a.gender = ?'; params.push(c.gender); }
  params.push(c.id, c.id);

  const rows = await db.all(
    `SELECT a.id, a.full_name, a.phone, a.city, a.neighborhood, a.gender, a.status, a.rating, a.has_car, a.created_at
       FROM applicants a
       JOIN (SELECT id_number, MAX(id) AS id FROM applicants GROUP BY id_number) last ON last.id = a.id
      WHERE a.city = ?
        AND a.status NOT IN ('rejected', 'hired')
        AND (a.ext_found IS NULL OR a.ext_found = 0)
        ${genderSql}
        AND a.phone REGEXP '^05[0-9]{8}$'
        AND NOT EXISTS (SELECT 1 FROM contact_opt_outs o WHERE o.phone = a.phone)
        AND NOT EXISTS (
          SELECT 1 FROM campaign_candidates cc JOIN staffing_campaigns oc ON oc.id = cc.campaign_id
           WHERE cc.applicant_id = a.id AND oc.id <> ? AND oc.status IN ('active', 'paused')
             AND cc.state IN (${sqlList(BUSY_STATES)}))
        AND NOT EXISTS (
          SELECT 1 FROM campaign_candidates cc
           WHERE cc.phone = a.phone AND cc.campaign_id <> ?
             AND (cc.contacted_at > NOW() - INTERVAL 14 DAY
                  OR (cc.state = 'declined' AND cc.replied_at > NOW() - INTERVAL 60 DAY)))
        ${hasIv ? "AND NOT EXISTS (SELECT 1 FROM interviews i WHERE i.applicant_id = a.id AND i.status IN ('pending', 'scheduled') AND i.start_at > NOW())" : ''}
        ${hasOb ? "AND NOT EXISTS (SELECT 1 FROM onboarding_sessions s WHERE s.applicant_id = a.id AND s.status IN ('not_started', 'in_progress') AND (s.expires_at IS NULL OR s.expires_at > NOW()))" : ''}`,
    params
  );

  const [removedRows, releasedRows] = await Promise.all([
    db.all("SELECT applicant_id FROM campaign_candidates WHERE campaign_id = ? AND state = 'removed'", [c.id]),
    db.all("SELECT DISTINCT phone FROM campaign_candidates WHERE state = 'released' AND campaign_id <> ?", [c.id]),
  ]);
  const removed = new Set(removedRows.map(r => r.applicant_id));
  const released = new Set(releasedRows.map(r => r.phone));

  const site = { lat: Number(c.site_lat), lng: Number(c.site_lng) };
  const resolve = await geo.cityResolver(c.city, { site, googleBudget: 100 });
  const summary = { matched: rows.length, removed: 0, far: 0, unknown: 0, near: 0, bySource: {} };
  const picked = [];
  for (const a of rows) {
    if (removed.has(a.id)) { summary.removed++; continue; }
    const p = a.neighborhood ? await resolve(a.neighborhood) : null;
    const dist = p ? geo.haversineKm(site, p) : null;
    if (dist != null && dist > c.radius_km) { summary.far++; continue; }
    if (dist == null) summary.unknown++; else summary.near++;
    if (p) summary.bySource[p.source] = (summary.bySource[p.source] || 0) + 1;
    const { score, reasons } = scoreOf(a, c, dist, released.has(a.phone));
    picked.push([c.id, a.id, a.phone, score, JSON.stringify(reasons), dist == null ? null : Number(dist.toFixed(2)), p ? p.source : null]);
  }

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    await conn.query("DELETE FROM campaign_candidates WHERE campaign_id = ? AND state = 'pool'", [c.id]);
    for (let i = 0; i < picked.length; i += 300) {
      const chunk = picked.slice(i, i + 300);
      await conn.query(
        `INSERT IGNORE INTO campaign_candidates (campaign_id, applicant_id, phone, score, score_reasons, distance_km, geo_source)
         VALUES ${chunk.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', ')}`,
        chunk.flat()
      );
    }
    await conn.query('UPDATE staffing_campaigns SET pool_summary = ? WHERE id = ?', [JSON.stringify({ ...summary, pool: picked.length, at: new Date().toISOString() }), c.id]);
    await conn.commit();
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
  await event(c.id, null, 'pool_built', { ...summary, pool: picked.length }, actor);
  return { ...summary, pool: picked.length };
}

// ─── الموجات والحالة ─────────────────────────────────────────────────────────
function waveWaitHours(c, s) {
  const h = S.int(s, 'campaign_wave_wait_h', 1, 168);
  if (!c.deadline) return h;
  const daysLeft = (new Date(c.deadline).getTime() - Date.now()) / 864e5;
  return daysLeft < 5 ? Math.max(1, Math.round(h / 2)) : h;
}

async function queueWave(campaignId, actor, { size: wanted = null } = {}) {
  const c = await getCampaign(campaignId);
  if (!c) throw new Error('الحملة غير موجودة');
  if (c.status === 'closed') throw new Error('الحملة مغلقة');
  if (!c.city) throw new Error('حدّد مدينة الموقع أولاً');
  const s = await settings();
  const remaining = Math.max(1, c.count_needed - c.count_hired);
  const size = Math.max(1, Math.min(MAX_WAVE, wanted || remaining * 3));
  const wave = c.wave_no + 1;

  const ids = (await db.all(
    `SELECT id FROM campaign_candidates WHERE campaign_id = ? AND state = 'pool'
      ORDER BY score DESC, (distance_km IS NULL), distance_km ASC, id ASC LIMIT ${size}`, [c.id]
  )).map(r => r.id);
  if (!ids.length) return { queued: 0, wave: c.wave_no };

  await db.run(
    `UPDATE campaign_candidates SET state = 'queued', wave_no = ?, next_action_at = NOW()
      WHERE id IN (${ids.map(() => '?').join(', ')}) AND state = 'pool'`, [wave, ...ids]
  );
  await db.run(
    `UPDATE staffing_campaigns SET status = IF(status = 'paused', 'paused', 'active'), wave_no = ?, stalled_at = NULL,
            next_wave_at = NOW() + INTERVAL ? HOUR,
            approved_by = COALESCE(approved_by, ?), approved_at = COALESCE(approved_at, NOW())
      WHERE id = ?`, [wave, waveWaitHours(c, s), actor, c.id]
  );
  await event(c.id, null, 'wave_queued', { wave, size: ids.length }, actor);
  await report(c, 'wave_sent', { wave, size: ids.length });
  return { queued: ids.length, wave };
}

async function setStatus(campaignId, status, actor, { reason = null } = {}) {
  const c = await getCampaign(campaignId);
  if (!c) throw new Error('الحملة غير موجودة');
  if (!['active', 'paused', 'closed'].includes(status)) throw new Error('حالة غير معروفة');
  if (c.status === 'closed') throw new Error('الحملة مغلقة');
  if (status === 'active' && c.status === 'draft') throw new Error('ابدأ بإرسال الموجة الأولى');
  if (status === 'closed') return closeCampaign(c, reason || 'manual', actor);
  await db.run('UPDATE staffing_campaigns SET status = ? WHERE id = ?', [status, c.id]);
  await event(c.id, null, `status_${status}`, null, actor);
  return { ok: true };
}

/**
 * إغلاق الحملة: ما لم يُرسل يعود للقائمة، ومن كان في منتصف الطريق «أُغلقت قبله»
 * (يُحفظ أنه أبدى اهتماماً: +10 في الحملة التالية). من له مقابلة محجوزة أو بعدها يبقى
 * كما هو — قراره للموظف. reason: filled | cancelled | manual
 */
async function closeCampaign(c, reason, actor) {
  const s = await settings();
  const busy = await db.get(`SELECT COUNT(*) AS n FROM campaign_candidates WHERE campaign_id = ? AND state IN (${sqlList(BUSY_STATES)})`, [c.id]);
  await db.run("UPDATE campaign_candidates SET state = 'pool', next_action_at = NULL, pending_msg = NULL WHERE campaign_id = ? AND state = 'queued'", [c.id]);
  // من لم يرد يبقى كما هو (الحملة المغلقة لا تحجزه عن غيرها) — ولا رسالة له
  const closeMsg = S.on(s, 'campaign_close_msg') ? 'closed' : null;
  await db.run(
    `UPDATE campaign_candidates SET state = 'released', pending_msg = ?, next_action_at = NULL
      WHERE campaign_id = ? AND state IN ('interested', 'slots_offered', 'needs_review')`,
    [closeMsg, c.id]
  );
  await db.run(
    `UPDATE staffing_campaigns SET status = 'closed', closed_at = NOW(), close_reason = ?,
            filled_at = IF(? = 'filled', NOW(), filled_at) WHERE id = ?`,
    [String(reason).slice(0, 255), reason, c.id]
  );
  await event(c.id, null, 'status_closed', { reason }, actor);
  if (reason === 'filled') await report(c, 'filled', {});
  else if (reason !== 'cancelled') await report(c, 'closed', { reason });
  return { ok: true, stopped_candidates: Number(busy?.n || 0) };
}

async function candidateRow(campaignId, candidateId) {
  return db.get('SELECT * FROM campaign_candidates WHERE id = ? AND campaign_id = ?', [candidateId, campaignId]);
}

async function markHired(cc, c, actor, via) {
  const upd = await db.run(
    "UPDATE campaign_candidates SET state = 'hired', hired_at = NOW(), next_action_at = NULL, pending_msg = NULL WHERE id = ? AND state <> 'hired'", [cc.id]
  );
  if (upd.affectedRows !== 1) return false;
  await db.run('UPDATE staffing_campaigns SET count_hired = count_hired + 1 WHERE id = ?', [c.id]);
  await event(c.id, cc.id, 'state', { from: cc.state, to: 'hired', via }, actor);
  await activity(cc.applicant_id, 'حملة توظيف: تعيّن', c.title);
  const a = await db.get('SELECT id_number, full_name FROM applicants WHERE id = ?', [cc.applicant_id]);
  await report(c, 'hired', { national_id: a?.id_number || null, applicant_id: cc.applicant_id, name: a?.full_name || null, via });
  return true;
}

async function setCandidateState(campaignId, candidateId, next, actor) {
  if (!STAFF_STATES.includes(next)) throw new Error('حالة غير معروفة');
  const cc = await candidateRow(campaignId, candidateId);
  if (!cc) throw new Error('المرشح غير موجود في الحملة');
  const c = await getCampaign(campaignId);
  if (next === 'removed' && !['pool', 'queued'].includes(cc.state)) throw new Error('يُزال قبل الإرسال فقط');
  if (next === 'pool' && cc.state !== 'removed') throw new Error('الإرجاع للقائمة لمن أُزيل فقط');
  if (!['pool', 'removed'].includes(next) && ['pool', 'queued', 'sending', 'removed'].includes(cc.state)) {
    throw new Error('لم تُرسل له رسالة بعد');
  }
  if (next === 'contacted' && cc.state !== 'needs_review') throw new Error('الإعادة للوكيل لمن يحتاج موظفاً فقط');
  if (next === 'hired') {
    await markHired(cc, c, actor, 'staff');
    return { ok: true };
  }
  await db.run(
    `UPDATE campaign_candidates SET state = ?, next_action_at = NULL, pending_msg = NULL,
            handoff_reason = IF(? = 'needs_review', COALESCE(handoff_reason, 'حوّله موظف'), NULL),
            handoff_auto = 0 WHERE id = ?`,
    [next, next, cc.id]
  );
  if (cc.state === 'hired') await db.run('UPDATE staffing_campaigns SET count_hired = GREATEST(count_hired - 1, 0) WHERE id = ?', [campaignId]);
  await event(campaignId, cc.id, 'state', { from: cc.state, to: next }, actor);
  if (!['pool', 'removed'].includes(next)) await activity(cc.applicant_id, 'حملة توظيف', STATE_LABELS[next]);

  // نجح في المقابلة → رابط المرفقات الأساسية (إن فُعّل)
  let docs = null;
  if (next === 'passed') docs = await sendDocsLink({ ...cc, state: 'passed' }, c, actor);
  return { ok: true, docs };
}

/** رابط المرفقات الأساسية لمن نجح (routes/onboarding.js → campaignGateLink) */
async function sendDocsLink(cc, c, actor) {
  const s = await settings();
  if (!S.on(s, 'wa_campaigns_enabled') || !S.on(s, 'campaign_docs_on_pass')) return { status: 'skipped', reason: 'إرسال رابط المرفقات تلقائياً مطفأ' };
  let ob;
  try { ob = require('../../routes/onboarding'); } catch { return { status: 'skipped', reason: 'ميزة الاستكمال غير محمّلة' }; }
  try {
    const r = await ob.campaignGateLink(cc.applicant_id);
    if (r.sessionId) await db.run('UPDATE campaign_candidates SET onboarding_session_id = ? WHERE id = ?', [r.sessionId, cc.id]);
    if (r.status === 'sent') {
      await db.run("UPDATE campaign_candidates SET state = 'docs_pending', send_error = NULL WHERE id = ? AND state = 'passed'", [cc.id]);
      await event(c.id, cc.id, 'docs_link', { session: r.sessionId }, actor);
      await activity(cc.applicant_id, 'حملة توظيف: أُرسل رابط المرفقات الأساسية', c.title);
    } else {
      await db.run('UPDATE campaign_candidates SET send_error = ? WHERE id = ?', [String(`رابط المرفقات: ${r.reason}`).slice(0, 255), cc.id]);
      await event(c.id, cc.id, 'docs_link_failed', { reason: r.reason }, actor);
    }
    return { status: r.status, reason: r.reason };
  } catch (e) {
    console.error('[Staffing] docs link:', e.message);
    return { status: 'failed', reason: e.message };
  }
}

// ─── الإرسال الجماعي (دورة الخلفية) ──────────────────────────────────────────
async function sentToday() {
  const r = await db.get(
    "SELECT COUNT(*) AS c FROM campaign_events WHERE type IN ('sent', 'reminded', 'closed_msg') AND created_at > NOW() - INTERVAL 24 HOUR"
  );
  return Number(r?.c || 0);
}

async function nextBulk() {
  // 1) الرسائل الأولى  2) التذكير  3) «اكتمل العدد» — الأقدم موجةً أولاً
  const first = await db.get(
    `SELECT cc.id, 'first' AS kind FROM campaign_candidates cc JOIN staffing_campaigns c ON c.id = cc.campaign_id
      WHERE cc.state = 'queued' AND c.status = 'active' AND cc.next_action_at <= NOW()
      ORDER BY cc.wave_no ASC, cc.score DESC, cc.id ASC LIMIT 1`
  );
  if (first) return first;
  return db.get(
    `SELECT cc.id, cc.pending_msg AS kind FROM campaign_candidates cc JOIN staffing_campaigns c ON c.id = cc.campaign_id
      WHERE (cc.pending_msg = 'reminder' AND cc.state = 'contacted' AND c.status = 'active')
         OR (cc.pending_msg = 'closed' AND cc.state = 'released')
      ORDER BY FIELD(cc.pending_msg, 'reminder', 'closed'), cc.id ASC LIMIT 1`
  );
}

async function bulkTick(s) {
  if (!withinHours(s)) return { sent: 0, why: 'hours' };
  const next = await nextBulk();
  if (!next) return { sent: 0, why: 'empty' };
  if (await sentToday() >= S.int(s, 'campaign_daily_cap', 1, 1000)) return { sent: 0, why: 'cap' };

  // قفل المباعدة: نسخة واحدة فقط تفوز بكل نافذة 20 ثانية
  const now = Date.now();
  const lock = await db.run(
    "UPDATE settings SET value = ? WHERE `key` = 'campaign_last_send_ms' AND CAST(value AS UNSIGNED) <= ?",
    [String(now), now - SEND_GAP_MS]
  );
  if (lock.affectedRows !== 1) return { sent: 0, why: 'gap' };

  const token = crypto.randomUUID();
  if (next.kind === 'first') {
    const claim = await db.run("UPDATE campaign_candidates SET state = 'sending', claim = ? WHERE id = ? AND state = 'queued'", [token, next.id]);
    if (claim.affectedRows !== 1) return { sent: 0, why: 'raced' };
    return sendFirst(next.id, s);
  }
  const claim = await db.run("UPDATE campaign_candidates SET pending_msg = NULL, claim = ? WHERE id = ? AND pending_msg = ?", [token, next.id, next.kind]);
  if (claim.affectedRows !== 1) return { sent: 0, why: 'raced' };
  return next.kind === 'reminder' ? sendReminder(next.id, s) : sendClosedMsg(next.id, s);
}

async function loadForSend(candidateId) {
  const cc = await db.get('SELECT * FROM campaign_candidates WHERE id = ?', [candidateId]);
  if (!cc) return {};
  const c = await getCampaign(cc.campaign_id);
  const a = await db.get('SELECT id, full_name, phone, region, city, landing_page, ext_found, email FROM applicants WHERE id = ?', [cc.applicant_id]);
  const optedOut = a ? await db.get('SELECT 1 AS x FROM contact_opt_outs WHERE phone = ?', [a.phone]) : null;
  return { cc, c, a, optedOut };
}

async function sendFirst(candidateId, s) {
  const { cc, c, a, optedOut } = await loadForSend(candidateId);
  if (!cc) return { sent: 0, why: 'gone' };
  if (!a || Number(a.ext_found) === 1 || optedOut) {
    const why = !a ? 'حُذف المتقدم' : (optedOut ? 'طلب الإيقاف' : 'صار موظفاً في النظام الرئيسي');
    await db.run("UPDATE campaign_candidates SET state = 'removed', claim = NULL, send_error = ? WHERE id = ?", [why, cc.id]);
    await event(c.id, cc.id, 'skipped', { why }, SYS);
    return { sent: 0, why: 'skipped' };
  }

  const r = await channel.sendBulk({ applicant: a, campaign: c, s, kind: 'first', actor: `حملة #${c.id}` });
  if (r.status === 'sent') {
    await db.run(
      `UPDATE campaign_candidates SET state = 'contacted', contacted_at = NOW(), claim = NULL, send_error = NULL,
              channel = ?, session_ref = COALESCE(?, session_ref) WHERE id = ?`, [r.channel || null, r.session_ref || null, cc.id]
    );
    await event(c.id, cc.id, 'sent', { ref: r.ref || null, channel: r.channel }, SYS);
    await activity(a.id, 'حملة توظيف: أُرسلت رسالة التحقق من الجاهزية', c.title);
    return { sent: 1 };
  }
  if (r.status === 'skipped') {
    // سبب في الإعداد (قالب أو قناة) يصيب كل الرسائل: تعود للانتظار وتتوقف الحملة وحدها
    await db.run("UPDATE campaign_candidates SET state = 'queued', claim = NULL WHERE id = ?", [cc.id]);
    await pauseAuto(c, r.reason);
    return { sent: 0, why: 'paused', reason: r.reason };
  }
  await db.run("UPDATE campaign_candidates SET state = 'send_failed', claim = NULL, send_error = ? WHERE id = ?",
    [String(r.reason || 'فشل الإرسال').slice(0, 255), cc.id]);
  await event(c.id, cc.id, 'send_failed', { reason: r.reason }, SYS);
  return { sent: 0, why: 'failed' };
}

async function pauseAuto(c, reason) {
  const upd = await db.run("UPDATE staffing_campaigns SET status = 'paused' WHERE id = ? AND status = 'active'", [c.id]);
  if (upd.affectedRows === 1) {
    await event(c.id, null, 'paused_auto', { reason }, SYS);
    alertGroup(`⚠️ أُوقفت حملة التوظيف «${c.title}» مؤقتاً: ${reason}`).catch(() => {});
  }
}

async function sendReminder(candidateId, s) {
  const { cc, c, a, optedOut } = await loadForSend(candidateId);
  if (!cc || cc.state !== 'contacted') return { sent: 0, why: 'gone' };
  if (!a || optedOut || Number(a.ext_found) === 1) {
    await db.run('UPDATE campaign_candidates SET claim = NULL, reminders = reminders + 1, reminded_at = NOW() WHERE id = ?', [cc.id]);
    return { sent: 0, why: 'skipped' };
  }
  const r = await channel.sendBulk({ applicant: a, campaign: c, s, kind: 'reminder', actor: `حملة #${c.id}` });
  // التذكير مرة واحدة: يُحسب ولو فشل، حتى لا يُعاد بلا نهاية
  await db.run('UPDATE campaign_candidates SET claim = NULL, reminders = reminders + 1, reminded_at = NOW(), send_error = ? WHERE id = ?',
    [r.status === 'sent' ? null : String(`التذكير: ${r.reason || r.status}`).slice(0, 255), cc.id]);
  if (r.status === 'sent') {
    await event(c.id, cc.id, 'reminded', { ref: r.ref || null }, SYS);
    return { sent: 1 };
  }
  if (r.status === 'skipped') await pauseAuto(c, r.reason);
  await event(c.id, cc.id, 'remind_failed', { reason: r.reason }, SYS);
  return { sent: 0, why: r.status };
}

async function sendClosedMsg(candidateId, s) {
  const { cc, c, a, optedOut } = await loadForSend(candidateId);
  if (!cc || !a || optedOut) { if (cc) await db.run('UPDATE campaign_candidates SET claim = NULL WHERE id = ?', [cc.id]); return { sent: 0, why: 'skipped' }; }
  const text = T.render(s, 'closed', { name: a.full_name, city: c.city, job: c.job_title, site: c.title });
  const r = await channel.sendReply({ cc, applicant: a, text, s, kind: 'campaign_closed', actor: `حملة #${c.id}` });
  await db.run('UPDATE campaign_candidates SET claim = NULL WHERE id = ?', [cc.id]);
  if (r.status === 'sent') { await event(c.id, cc.id, 'closed_msg', null, SYS); return { sent: 1 }; }
  return { sent: 0, why: r.status };
}

// ─── الرد داخل المحادثة ──────────────────────────────────────────────────────
async function say(cc, c, a, s, key, vars = {}, kind = `campaign_${key}`) {
  const text = T.render(s, key, { name: a.full_name, city: c.city, job: c.job_title, site: c.title, ...vars });
  const r = await channel.sendReply({ cc, applicant: a, text, s, kind, actor: `حملة #${c.id}` });
  await event(c.id, cc.id, r.status === 'sent' ? 'msg' : 'msg_failed', { key, reason: r.reason || undefined }, SYS);
  return r;
}

async function moveState(cc, next, extra = {}, actor = 'المتقدم') {
  const sets = ['state = ?'];
  const params = [next];
  for (const [k, v] of Object.entries(extra)) { sets.push(`${k} = ?`); params.push(v); }
  params.push(cc.id, cc.state);
  const upd = await db.run(`UPDATE campaign_candidates SET ${sets.join(', ')} WHERE id = ? AND state = ?`, params);
  if (upd.affectedRows === 1) {
    await event(cc.campaign_id, cc.id, 'state', { from: cc.state, to: next }, actor);
    return true;
  }
  return false;
}

async function handoff(cc, c, a, s, reason, { auto = false, notifyApplicant = true } = {}) {
  const ok = await moveState(cc, 'needs_review', { handoff_reason: String(reason).slice(0, 255), handoff_auto: auto ? 1 : 0 });
  if (!ok) return;
  await activity(cc.applicant_id, 'حملة توظيف: يحتاج موظفاً', reason);
  if (!auto && notifyApplicant && S.on(s, 'campaign_replies')) await say({ ...cc, state: 'needs_review' }, c, a, s, 'handoff');
}

async function offerSlots(cc, c, a, s, { exclude = [], actor = SYS } = {}) {
  const o = await booking.offer(c, s, { exclude });
  if (!o.ok) {
    await event(c.id, cc.id, 'slots_unavailable', { reason: o.reason }, actor);
    if (cc.state === 'slots_offered') {
      await handoff(cc, c, a, s, `لا مواعيد بديلة — ${o.reason}`, { notifyApplicant: false });
      if (S.on(s, 'campaign_replies')) await say({ ...cc, state: 'needs_review' }, c, a, s, 'noslots');
    }
    return { ok: false, reason: o.reason };
  }
  const list = o.slots.map((x, i) => `${i + 1}) ${x.label}`).join('\n');
  const r = await say(cc, c, a, s, 'slots', { slots: list });
  if (r.status !== 'sent') return { ok: false, reason: r.reason };
  await db.run(
    "UPDATE campaign_candidates SET state = 'slots_offered', slots = ?, slot_rounds = slot_rounds + 1 WHERE id = ?",
    [JSON.stringify(o.slots), cc.id]
  );
  if (cc.state !== 'slots_offered') await event(c.id, cc.id, 'state', { from: cc.state, to: 'slots_offered' }, actor);
  return { ok: true, slots: o.slots };
}

async function tryBook(cc, c, a, s, n) {
  const slots = (() => { try { return JSON.parse(cc.slots || '[]'); } catch { return []; } })();
  const slot = slots[n - 1];
  if (!slot) return handoff(cc, c, a, s, 'اختار موعداً غير معروض', { auto: true });
  const r = await booking.book({ campaign: c, applicantId: a.id, slotKey: slot.key, s });
  if (r.ok) {
    await moveState(cc, 'interview_booked', { interview_id: r.interviewId, slots: null });
    await activity(a.id, 'حملة توظيف: حجز مقابلة', slot.label);
    if (S.on(s, 'campaign_replies')) await say({ ...cc, state: 'interview_booked' }, c, a, s, 'booked');
    await report(c, 'interview_booked', { national_id: await nationalId(a.id), applicant_id: a.id, start_local: r.iv?.startLocal || null });
    return;
  }
  if (r.already) {
    await moveState(cc, 'interview_booked', { interview_id: r.interviewId, slots: null });
    return;
  }
  if (r.taken && cc.slot_rounds < MAX_SLOT_ROUNDS) {
    await event(c.id, cc.id, 'slot_taken', { key: slot.key }, SYS);
    await offerSlots(cc, c, a, s, { exclude: slots.map(x => x.key) });
    return;
  }
  await handoff(cc, c, a, s, `تعذّر الحجز تلقائياً — ${r.reason}`, { notifyApplicant: false });
  if (S.on(s, 'campaign_replies')) await say({ ...cc, state: 'needs_review' }, c, a, s, 'noslots');
}

async function nationalId(applicantId) {
  const r = await db.get('SELECT id_number FROM applicants WHERE id = ?', [applicantId]).catch(() => null);
  return r?.id_number || null;
}

const TOPIC_FIELDS = { salary: 'salary', hours: 'hours', days_off: 'days_off', location: 'location' };
const TOPIC_LABELS = { salary: 'الراتب', hours: 'الدوام', days_off: 'الإجازات', location: 'مكان الموقع' };

async function afterInterested(cc, c, a, s) {
  await activity(a.id, 'حملة توظيف: مهتم', c.title);
  if (!S.on(s, 'campaign_booking')) return;
  await offerSlots({ ...cc, state: 'interested' }, c, a, s);
}

/** رد في مرحلة «أُرسلت — بانتظار الرد» (أو «لم يرد» أو تحويل آلي سابق) */
async function onAnswer(cc, c, a, s, text) {
  const v = classifyReply(text);
  if (v === 'yes') {
    if (await moveState(cc, 'interested', { handoff_reason: null, handoff_auto: 0 })) await afterInterested({ ...cc, state: 'interested' }, c, a, s);
    return;
  }
  if (v === 'no') {
    if (await moveState(cc, 'declined', { handoff_reason: null, handoff_auto: 0 })) {
      await activity(a.id, 'حملة توظيف: غير مهتم', c.title);
      if (S.on(s, 'campaign_replies')) await say({ ...cc, state: 'declined' }, c, a, s, 'declined');
    }
    return;
  }

  const ai = await classifyAi(cc, c, 'contacted', text);
  const min = S.num(s, 'campaign_ai_min_conf', 0, 1);
  if (ai && ai.confidence >= min) {
    if (ai.intent === 'interested') return onAnswer(cc, c, a, s, 'نعم');
    if (ai.intent === 'not_interested') return onAnswer(cc, c, a, s, 'لا');
    if (ai.intent === 'question') {
      const field = TOPIC_FIELDS[ai.topic];
      const value = field ? String(c.site_card?.[field] || '').trim() : '';
      if (value && cc.questions < MAX_QUESTIONS) {
        await db.run('UPDATE campaign_candidates SET questions = questions + 1 WHERE id = ?', [cc.id]);
        await say(cc, c, a, s, 'answer', { answer: `${TOPIC_LABELS[ai.topic]}: ${value}` });
        return;
      }
      return handoff(cc, c, a, s, `سؤال عن ${TOPIC_LABELS[ai.topic] || 'تفصيل'} لا تجيب عنه بطاقة الموقع`);
    }
    if (ai.intent === 'condition') return handoff(cc, c, a, s, `مهتم بشرط: «${String(text).slice(0, 120)}»`);
  }
  // لا يُفهم: يحتاج موظفاً — والتحويل «آلي» فيعود الوكيل يقرأ رده التالي
  if (cc.state !== 'needs_review') await handoff(cc, c, a, s, 'رد غير واضح', { auto: true });
}

/** رد في مرحلة «عُرضت عليه مواعيد» */
async function onSlotReply(cc, c, a, s, text) {
  const slots = (() => { try { return JSON.parse(cc.slots || '[]'); } catch { return []; } })();
  const n = booking.parseChoice(text, slots.length);
  if (n) return tryBook(cc, c, a, s, n);
  if (isReslot(text)) {
    if (cc.slot_rounds < MAX_SLOT_ROUNDS) return offerSlots(cc, c, a, s, { exclude: slots.map(x => x.key) });
    return handoff(cc, c, a, s, 'لم تناسبه المواعيد المعروضة');
  }
  const v = classifyReply(text);
  if (v === 'no') return onAnswer({ ...cc }, c, a, s, 'لا');

  const ai = await classifyAi(cc, c, 'slots_offered', text, slots.length);
  if (ai && ai.confidence >= S.num(s, 'campaign_ai_min_conf', 0, 1)) {
    if (ai.intent === 'slot_choice' && ai.slot) return tryBook(cc, c, a, s, ai.slot);
    if (ai.intent === 'reschedule') return onSlotReply(cc, c, a, s, 'غير مناسب');
    if (ai.intent === 'not_interested') return onAnswer(cc, c, a, s, 'لا');
  }
  return handoff(cc, c, a, s, 'رد غير واضح على المواعيد');
}

async function classifyAi(cc, c, state, text, slotCount = 0) {
  const s = await settings();
  if (!S.on(s, 'campaign_ai_enabled')) return null;
  const r = await require('./ai').classify({ state, text, slotCount });
  await event(c.id, cc.id, 'ai', { intent: r.intent, topic: r.topic, slot: r.slot, confidence: r.confidence, error: r.error }, SYS);
  return r.error ? null : r;
}

/** رسالة من رقمنا ليست من إرسال الوكيل = موظف كتب بيده → يتوقف الوكيل عن هذا المرشح */
async function onOutgoing(row, s) {
  if (!S.on(s, 'campaign_handoff_detect')) return null;
  const cc = await db.get(
    `SELECT cc.* FROM campaign_candidates cc JOIN staffing_campaigns c ON c.id = cc.campaign_id
      WHERE cc.phone = ? AND c.status IN ('active', 'paused')
        AND (cc.state IN ('contacted', 'no_reply', 'interested', 'slots_offered') OR (cc.state = 'needs_review' AND cc.handoff_auto = 1))
      ORDER BY cc.id DESC LIMIT 1`, [row.phone]
  );
  if (!cc) return null;
  // إرسالنا نحن (الوكيل أو أي مسار آلي في النظام) خلال الدقائق الأخيرة
  const ours = await db.get(
    `SELECT 1 AS x FROM campaign_events WHERE candidate_id = ? AND type IN ('sent', 'reminded', 'msg', 'closed_msg', 'docs_link')
        AND created_at > NOW() - INTERVAL 5 MINUTE
     UNION SELECT 1 FROM applicant_messages WHERE applicant_id = ? AND created_at > NOW() - INTERVAL 5 MINUTE LIMIT 1`,
    [cc.id, cc.applicant_id]
  ).catch(() => null);
  if (ours) return null;
  const c = await getCampaign(cc.campaign_id);
  const a = await db.get('SELECT id, full_name, phone FROM applicants WHERE id = ?', [cc.applicant_id]);
  await handoff(cc, c, a || {}, s, 'موظف تولّى المحادثة من الجوال أو Chatwoot', { notifyApplicant: false });
  return { candidate: cc.id, state: 'needs_review' };
}

/** حدث جلسة OpenWA: إنذار حظر أو انفصال على رقم تراسل منه الحملات → إيقاف مؤقت */
async function onSessionEvent(row, s) {
  if (row.channel !== 'openwa') return null;
  const bad = row.event === 'session.restriction' || row.event === 'session.disconnected'
    || (row.event === 'session.status' && /disconnect|failed|banned|logout|conflict/i.test(String(row.body || '')));
  if (!bad) return null;
  const e = channel.effective(s);
  if (e.provider !== 'openwa') return null;
  const ours = e.session ? row.session_ref === e.session
    : require('../../utils/openwa').applicantSessions().includes(row.session_ref);
  if (!ours) return null;
  const active = await db.all("SELECT id, title FROM staffing_campaigns WHERE status = 'active'");
  const why = `${row.event === 'session.restriction' ? 'إنذار تقييد' : 'انفصال'} رقم الحملات على OpenWA${row.body ? ` (${String(row.body).slice(0, 80)})` : ''}`;
  for (const c of active) await pauseAuto(c, why);
  return { paused: active.length };
}

/**
 * كل ما يصل من inbound.js: رسالة واردة، أو صادرة من رقمنا، أو حدث جلسة.
 * لا يرمي إلا لخطأ قاعدة (يلتقطه المستدعي).
 */
async function onInbound(row) {
  if (!schema.state.ok || !row) return null;
  const s = await settings();
  if (row.direction === 'sys') return S.on(s, 'wa_campaigns_enabled') ? onSessionEvent(row, s) : null;
  if (!/^05\d{8}$/.test(String(row.phone || ''))) return null;
  if (row.direction === 'out') return S.on(s, 'wa_campaigns_enabled') ? onOutgoing(row, s) : null;
  if (row.direction !== 'in') return null;

  const cc = await db.get(
    `SELECT cc.* FROM campaign_candidates cc JOIN staffing_campaigns c ON c.id = cc.campaign_id
      WHERE cc.phone = ? AND c.status IN ('active', 'paused') AND cc.state NOT IN ('pool', 'queued', 'sending', 'removed')
      ORDER BY (cc.contacted_at IS NULL), cc.contacted_at DESC LIMIT 1`, [row.phone]
  );
  if (!cc) return null;

  const text = String(row.body || '').trim();
  await db.run(
    `UPDATE campaign_candidates SET replied_at = NOW(), last_inbound_at = NOW(), last_reply = ?,
            channel = ?, session_ref = COALESCE(?, session_ref) WHERE id = ?`,
    [text.slice(0, 500) || `[${row.msg_type || 'رسالة'}]`, row.channel, row.session_ref || null, cc.id]
  );
  const fresh = { ...cc, channel: row.channel, session_ref: row.session_ref || cc.session_ref, last_inbound_at: new Date() };
  await event(cc.campaign_id, cc.id, 'reply', { text: text.slice(0, 200) }, 'المتقدم');

  // «إيقاف» تُحترم دائماً — حتى والحملات مطفأة
  if (classifyReply(text) === 'stop') {
    await db.run("INSERT IGNORE INTO contact_opt_outs (phone, source) VALUES (?, ?)", [row.phone, `حملة #${cc.campaign_id}`]);
    if (cc.state !== 'opted_out' && cc.state !== 'hired') {
      await moveState(cc, 'opted_out', { next_action_at: null, pending_msg: null });
      await activity(cc.applicant_id, 'حملة توظيف: طلب إيقاف الرسائل', text.slice(0, 120));
      if (S.on(s, 'wa_campaigns_enabled') && S.on(s, 'campaign_replies')) {
        const c = await getCampaign(cc.campaign_id);
        const a = await db.get('SELECT id, full_name, phone FROM applicants WHERE id = ?', [cc.applicant_id]);
        if (a) await say({ ...fresh, state: 'opted_out' }, c, a, s, 'optout');
      }
    }
    return { candidate: cc.id, state: 'opted_out' };
  }
  if (!S.on(s, 'wa_campaigns_enabled')) return { candidate: cc.id, recorded: true };

  const c = await getCampaign(cc.campaign_id);
  const a = await db.get('SELECT id, full_name, phone, email FROM applicants WHERE id = ?', [cc.applicant_id]);
  if (!a) return null;
  if (!text) {
    if (['contacted', 'no_reply'].includes(cc.state)) await handoff(fresh, c, a, s, `أرسل ${row.msg_type || 'مرفقاً'} بلا نص`, { auto: true });
    return { candidate: cc.id };
  }
  if (['contacted', 'no_reply'].includes(cc.state) || (cc.state === 'needs_review' && Number(cc.handoff_auto) === 1)) {
    await onAnswer(fresh, c, a, s, text);
  } else if (cc.state === 'slots_offered') {
    await onSlotReply(fresh, c, a, s, text);
  }
  // بقية المراحل (مقابلة محجوزة وما بعدها، أو يتابعه موظف): يُحفظ الرد ويراه الموظف فقط
  const after = await db.get('SELECT state FROM campaign_candidates WHERE id = ?', [cc.id]);
  return { candidate: cc.id, state: after?.state };
}

// ─── المتابعة الدورية (بلا رسائل إلا ما يقرره مفتاحه) ─────────────────────────
let lastReconcile = 0;

async function reconcile(s, { force = false } = {}) {
  if (!force && Date.now() - lastReconcile < RECONCILE_EVERY_MS) return;
  lastReconcile = Date.now();
  const H = S.int(s, 'campaign_no_reply_h', 1, 168);

  // ① التعيين: موظف في النظام الرئيسي (employees-hired)، أو «تم التعيين»، أو بوابة مرفقات أُنجزت
  const hiredSql = (withGate) => `SELECT cc.* FROM campaign_candidates cc
       JOIN staffing_campaigns c ON c.id = cc.campaign_id
       JOIN applicants a ON a.id = cc.applicant_id
      WHERE c.status IN ('active', 'paused') AND cc.state IN ('needs_review', ${sqlList(HOPEFUL)})
        AND (a.ext_found = 1 OR a.status = 'hired'
             ${withGate ? "OR EXISTS (SELECT 1 FROM onboarding_sessions os WHERE os.applicant_id = a.id AND os.gate_status = 'fulfilled' AND os.gate_fulfilled_at > cc.created_at)" : ''})
      LIMIT 200`;
  // أعمدة البوابة يضيفها مخطط الاستكمال بعد الإقلاع (أو لا يضيفها إن تعطّل) — بدونها يُكتفى بالإشارتين الأخريين
  const hiredRows = await db.all(hiredSql(true))
    .catch(e => { if (!['ER_BAD_FIELD_ERROR', 'ER_NO_SUCH_TABLE'].includes(e.code)) throw e; return db.all(hiredSql(false)); });
  for (const cc of hiredRows) {
    const c = await getCampaign(cc.campaign_id);
    await markHired(cc, c, SYS, 'artalsys');
  }
  // صار موظفاً قبل أن يتقدم في الحملة: يخرج منها
  await db.run(
    `UPDATE campaign_candidates cc JOIN applicants a ON a.id = cc.applicant_id
        SET cc.state = 'removed', cc.send_error = 'صار موظفاً في النظام الرئيسي', cc.pending_msg = NULL
      WHERE cc.state IN ('pool', 'queued', 'contacted', 'no_reply') AND a.ext_found = 1`
  );

  // ② مقابلة أُلغيت من صفحة المقابلات → يحتاج موظفاً
  const cancelled = await db.all(
    `SELECT cc.* FROM campaign_candidates cc JOIN interviews i ON i.id = cc.interview_id
      WHERE cc.state = 'interview_booked' AND i.status = 'cancelled' LIMIT 100`
  ).catch(() => []);
  for (const cc of cancelled) {
    if (await moveState(cc, 'needs_review', { handoff_reason: 'أُلغيت مقابلته من صفحة المقابلات', handoff_auto: 0 }, SYS)) {
      await activity(cc.applicant_id, 'حملة توظيف: أُلغيت المقابلة', null);
    }
  }

  // ③ اكتمال المرفقات الأساسية لمن نجح → «جاهز للتعيين» ويُبلَّغ النظام الرئيسي
  let ob = null;
  try { ob = require('../../routes/onboarding'); } catch { /* الاستكمال غير محمّل */ }
  if (ob?.gateReadiness) {
    const pend = await db.all(
      `SELECT cc.* FROM campaign_candidates cc JOIN staffing_campaigns c ON c.id = cc.campaign_id
        WHERE c.status IN ('active', 'paused') AND cc.state IN ('passed', 'docs_pending')
          AND (cc.checked_at IS NULL OR cc.checked_at < NOW() - INTERVAL ${READY_CHECK_MIN} MINUTE) LIMIT 50`
    );
    for (const cc of pend) {
      await db.run('UPDATE campaign_candidates SET checked_at = NOW() WHERE id = ?', [cc.id]);
      const g = await ob.gateReadiness(cc.applicant_id).catch(() => null);
      if (g?.complete && g.idMatches && await moveState(cc, 'ready', { ready_at: new Date() }, SYS)) {
        const c = await getCampaign(cc.campaign_id);
        const a = await db.get('SELECT id_number, full_name, phone FROM applicants WHERE id = ?', [cc.applicant_id]);
        await activity(cc.applicant_id, 'حملة توظيف: جاهز للتعيين', 'اكتملت الهوية والآيبان');
        await report(c, 'candidate_ready', {
          national_id: a?.id_number || null, applicant_id: cc.applicant_id, name: a?.full_name || null, mobile: a?.phone || null,
        });
      }
    }
  }

  // ④ لا رد: التذكير مرة (إن فُعّل) ثم «لم يرد»
  if (S.on(s, 'campaign_reminders')) {
    await db.run(
      `UPDATE campaign_candidates cc JOIN staffing_campaigns c ON c.id = cc.campaign_id
          SET cc.pending_msg = 'reminder'
        WHERE c.status = 'active' AND cc.state = 'contacted' AND cc.reminders = 0 AND cc.pending_msg IS NULL
          AND cc.contacted_at < NOW() - INTERVAL ${H} HOUR`
    );
    await db.run(
      `UPDATE campaign_candidates SET state = 'no_reply', pending_msg = NULL
        WHERE state = 'contacted' AND reminders > 0 AND reminded_at < NOW() - INTERVAL ${H} HOUR`
    );
  } else {
    await db.run(
      `UPDATE campaign_candidates SET state = 'no_reply', pending_msg = NULL
        WHERE state = 'contacted' AND contacted_at < NOW() - INTERVAL ${H * 2} HOUR`
    );
  }

  // ⑤ اكتمل العدد → تُغلق الحملة
  const filled = await db.all("SELECT * FROM staffing_campaigns WHERE status IN ('active', 'paused') AND count_hired >= count_needed");
  for (const c of filled) await closeCampaign(c, 'filled', SYS);

  // ⑥ الموجة التالية، أو إنذار «متعثرة»
  await autoWaves(s);
}

async function autoWaves(s) {
  const rows = await db.all(
    `SELECT c.*,
            SUM(cc.state IN ('queued', 'sending')) AS pending,
            SUM(cc.state IN (${sqlList(HOPEFUL)})) AS hopeful,
            SUM(cc.state = 'pool') AS pool_left
       FROM staffing_campaigns c LEFT JOIN campaign_candidates cc ON cc.campaign_id = c.id
      WHERE c.status = 'active' GROUP BY c.id`
  );
  for (const c of rows) {
    const remaining = c.count_needed - c.count_hired;
    if (remaining <= 0 || Number(c.pending) > 0) continue;
    const due = !c.next_wave_at || new Date(c.next_wave_at).getTime() <= Date.now();
    const need = remaining - Number(c.hopeful || 0);
    if (S.on(s, 'campaign_auto_waves') && due && need > 0) {
      if (Number(c.pool_left) > 0) {
        await queueWave(c.id, `${SYS} (موجة تلقائية)`, { size: Math.min(MAX_WAVE, need * 3) });
        continue;
      }
      await stalled(c, 'pool_empty', 'نفد المرشحون المطابقون');
      continue;
    }
    if (c.deadline && need > 0) {
      const daysLeft = (new Date(c.deadline).getTime() - Date.now()) / 864e5;
      if (daysLeft <= 1) await stalled(c, 'deadline', 'اقتربت المهلة ولم يكتمل العدد');
    }
  }
}

async function stalled(c, code, label) {
  if (c.stalled_at && Date.now() - new Date(c.stalled_at).getTime() < 24 * 3600e3) return;
  await db.run('UPDATE staffing_campaigns SET stalled_at = NOW() WHERE id = ?', [c.id]);
  await event(c.id, null, 'stalled', { code, label }, SYS);
  await report(c, 'stalled', { reason: code, label, count_needed: c.count_needed, count_hired: c.count_hired });
  alertGroup(`⏳ حملة التوظيف «${c.title}» متعثرة: ${label} (${c.count_hired}/${c.count_needed})`).catch(() => {});
}

// ─── جروب الإدارة: إنذار وملخص يومي ──────────────────────────────────────────
async function alertGroup(text) {
  const s = await settings();
  if (!S.on(s, 'campaign_alerts_enabled')) return;
  const chat = String(s.campaign_group_chat || '').trim();
  if (!/^\d{10,}@g\.us$/.test(chat)) return;
  try { await require('../../utils/openwa').sendToGroup({ chatId: chat, text }); }
  catch (e) { console.error('[Staffing] group alert:', e.message); }
}

async function digestText() {
  const rows = await db.all(
    `SELECT c.id, c.title, c.count_needed, c.count_hired, c.status,
            SUM(cc.state IN ('interested', 'slots_offered')) AS interested,
            SUM(cc.state = 'interview_booked') AS booked,
            SUM(cc.state = 'needs_review') AS review,
            SUM(cc.state = 'ready') AS ready
       FROM staffing_campaigns c LEFT JOIN campaign_candidates cc ON cc.campaign_id = c.id
      WHERE c.status IN ('active', 'paused', 'draft') GROUP BY c.id ORDER BY c.id`
  );
  if (!rows.length) return null;
  // start_local نص بتوقيت الرياض «YYYY-MM-DD HH:MM» — يُقارن بتاريخ الغد هناك
  const tomorrow = await db.get(
    `SELECT COUNT(*) AS n FROM campaign_candidates cc JOIN interviews i ON i.id = cc.interview_id
      WHERE i.status = 'scheduled' AND LEFT(i.start_local, 10) = ?`, [riyadhDate(Date.now() + 864e5)]
  ).catch(() => ({ n: 0 }));
  const lines = rows.map(r => `• ${r.title} — ${STATUS_LABELS[r.status]}: تعيّن ${r.count_hired}/${r.count_needed}`
    + ` · مهتم ${Number(r.interested || 0)} · مقابلات ${Number(r.booked || 0)} · جاهز ${Number(r.ready || 0)}`
    + (Number(r.review) ? ` · ينتظر موظفاً ${r.review}` : ''));
  return ['📋 ملخص حملات التوظيف', ...lines, `مقابلات الغد من الحملات: ${Number(tomorrow?.n || 0)}`].join('\n');
}

async function digestTick(s) {
  if (!S.on(s, 'campaign_digest_enabled')) return;
  const chat = String(s.campaign_group_chat || '').trim();
  if (!/^\d{10,}@g\.us$/.test(chat)) return;
  const today = riyadhDate();
  if (s.campaign_digest_last === today || riyadhMinutes() < hhmm(s.campaign_digest_at, 8 * 60)) return;
  // نسخة واحدة تفوز باليوم
  const won = await db.run("UPDATE settings SET value = ? WHERE `key` = 'campaign_digest_last' AND value <> ?", [today, today]);
  S.invalidate();
  if (won.affectedRows !== 1) return;
  const text = await digestText();
  if (!text) return;
  try { await require('../../utils/openwa').sendToGroup({ chatId: chat, text }); }
  catch (e) { console.error('[Staffing] digest:', e.message); }
}

// ─── الدورة ──────────────────────────────────────────────────────────────────
async function tick() {
  if (!schema.state.ok) return { sent: 0, why: 'schema' };
  const s = await S.fresh();
  // أحداث النظام الرئيسي تُرسل ولو كانت الحملات مطفأة (مفتاحها هو مفتاح الربط)
  await require('./link').flush(s).catch(e => console.error('[Staffing] outbox:', e.message));
  if (!S.on(s, 'wa_campaigns_enabled')) return { sent: 0, why: 'disabled' };

  // إرسال انقطع في منتصفه (إعادة تشغيل): لا يُعاد تلقائياً حتى لا تصل رسالتان
  await db.run(
    `UPDATE campaign_candidates SET state = 'send_failed', claim = NULL,
            send_error = 'انقطع الإرسال — تحقّق من محادثة المتقدم قبل إعادة المحاولة'
      WHERE state = 'sending' AND updated_at < NOW() - INTERVAL ${STALE_SENDING_MIN} MINUTE`
  );
  await reconcile(s).catch(e => console.error('[Staffing] reconcile:', e.message));
  await digestTick(s).catch(e => console.error('[Staffing] digest:', e.message));
  return bulkTick(s);
}

// ─── أفعال الموظف من صفحة الحملة ─────────────────────────────────────────────
async function offerSlotsNow(campaignId, candidateId, actor) {
  const s = await settings();
  if (!S.on(s, 'wa_campaigns_enabled')) throw new Error('الحملات مطفأة');
  const cc = await candidateRow(campaignId, candidateId);
  if (!cc) throw new Error('المرشح غير موجود في الحملة');
  if (!['interested', 'needs_review', 'slots_offered'].includes(cc.state)) throw new Error('تُعرض المواعيد على المهتم أو من يحتاج موظفاً');
  const c = await getCampaign(campaignId);
  const a = await db.get('SELECT id, full_name, phone, email FROM applicants WHERE id = ?', [cc.applicant_id]);
  const r = await offerSlots(cc, c, a, s, { actor });
  if (!r.ok) throw new Error(r.reason || 'تعذّر عرض المواعيد');
  return { ok: true, slots: r.slots.length };
}

async function retryDocs(campaignId, candidateId, actor) {
  const cc = await candidateRow(campaignId, candidateId);
  if (!cc || cc.state !== 'passed') throw new Error('رابط المرفقات لمن نجح فقط');
  const c = await getCampaign(campaignId);
  const r = await sendDocsLink(cc, c, actor);
  if (r.status !== 'sent') throw new Error(r.reason || 'تعذّر الإرسال');
  return { ok: true };
}

async function retrySend(campaignId, candidateId, actor) {
  const cc = await candidateRow(campaignId, candidateId);
  if (!cc || cc.state !== 'send_failed') throw new Error('إعادة الإرسال لمن تعذّر إرساله فقط');
  await db.run("UPDATE campaign_candidates SET state = 'queued', next_action_at = NOW(), send_error = NULL WHERE id = ? AND state = 'send_failed'", [cc.id]);
  await event(campaignId, cc.id, 'requeued', null, actor);
  return { ok: true };
}

// ─── من النظام الرئيسي (link.js) ─────────────────────────────────────────────
async function upsertNeed(v) {
  const s = await settings();
  const existing = await db.get('SELECT id FROM staffing_campaigns WHERE need_id = ?', [v.need_id]);
  if (existing) {
    const c = await getCampaign(existing.id);
    if (c.status !== 'closed') {
      const patch = {
        title: v.title, job_title: v.job_title, gender: v.gender, radius_km: v.radius_km,
        count_needed: Math.max(v.count, c.count_hired), deadline: v.deadline || '', site_card: v.site_card,
      };
      await editCampaign(c.id, patch, v.requested_by || 'النظام الرئيسي').catch(e => { throw Object.assign(e, { code: 422 }); });
    }
    const fresh = await getCampaign(c.id);
    return { campaign: fresh, created: false };
  }

  let city = '', citySource = null;
  if (v.city && cityList().includes(v.city)) { city = v.city; citySource = 'payload'; }
  else {
    const g = await geo.inferCity({ lat: v.lat, lng: v.lng }, cityList()).catch(() => null);
    if (g) { city = g.city; citySource = 'inferred'; }
  }
  const r = await db.run(
    `INSERT INTO staffing_campaigns
       (need_id, source, title, city, city_source, job_title, gender, site_lat, site_lng, radius_km, count_needed, deadline, site_card,
        shift_id, zone_id, zone_name, project_name, area_name, shift_label, requested_by, created_by)
     VALUES (?, 'artalsys', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [v.need_id, v.title, city, citySource, v.job_title, v.gender, v.lat, v.lng, v.radius_km, v.count, v.deadline,
     JSON.stringify(v.site_card), v.shift_id, v.zone_id, v.zone_name, v.project_name, v.area_name, v.shift, v.requested_by, 'النظام الرئيسي']
  );
  const id = r.insertId;
  await event(id, null, 'created', { from: 'artalsys', need_id: v.need_id, city, city_source: citySource, count: v.count }, v.requested_by || 'النظام الرئيسي');
  let pool = null;
  if (city) pool = await buildPool(id, 'النظام الرئيسي').catch(e => { console.error('[Staffing] need pool:', e.message); return null; });
  let c = await getCampaign(id);
  if (pool?.pool && S.on(s, 'campaign_auto_approve') && S.on(s, 'wa_campaigns_enabled')) {
    await queueWave(id, `${SYS} (اعتماد تلقائي)`);
    c = await getCampaign(id);
  }
  await report(c, 'opened', { candidates_found: pool?.pool ?? 0, city: city || null, status: c.status });
  return { campaign: c, created: true, pool };
}

async function cancelNeed(needId, reason) {
  const c0 = await db.get('SELECT id FROM staffing_campaigns WHERE need_id = ?', [needId]);
  if (!c0) return null;
  const c = await getCampaign(c0.id);
  if (c.status === 'closed') return { ok: true, stopped_candidates: 0, already: true };
  const r = await closeCampaign(c, 'cancelled', 'النظام الرئيسي');
  if (reason) await event(c.id, null, 'cancel_reason', { reason: String(reason).slice(0, 250) }, 'النظام الرئيسي');
  return r;
}

async function needSummary(needId) {
  const c0 = await db.get('SELECT id FROM staffing_campaigns WHERE need_id = ?', [needId]);
  if (!c0) return null;
  const d = await detail(c0.id, { light: true });
  const c = d.campaign;
  return {
    campaign_id: c.id, status: c.status, city: c.city || null, count_needed: c.count_needed, count_hired: c.count_hired,
    wave_no: c.wave_no, funnel: d.funnel, by_state: d.byState, close_reason: c.close_reason || null,
    updated_at: c.updated_at, ready: d.readyList,
  };
}

// ─── العرض ───────────────────────────────────────────────────────────────────
async function list() {
  return db.all(
    `SELECT c.*,
            SUM(cc.state NOT IN (${sqlList(NOT_SENT)})) AS sent,
            SUM(cc.state IN (${sqlList([...HOPEFUL, 'hired', 'released'])})) AS interested,
            SUM(cc.state = 'needs_review') AS review,
            SUM(cc.state = 'pool') AS pool
       FROM staffing_campaigns c LEFT JOIN campaign_candidates cc ON cc.campaign_id = c.id
      GROUP BY c.id ORDER BY (c.status = 'closed'), c.id DESC LIMIT 100`
  );
}

async function detail(id, { light = false } = {}) {
  const c = await getCampaign(id);
  if (!c) return null;
  const [candidates, counts, events, outbox] = await Promise.all([
    light ? [] : db.all(
      `SELECT cc.*, a.full_name, a.neighborhood, a.status AS app_status, a.gender, a.created_at AS applied_at, a.id_number
         FROM campaign_candidates cc JOIN applicants a ON a.id = cc.applicant_id
        WHERE cc.campaign_id = ?
        ORDER BY FIELD(cc.state, 'needs_review', 'ready', 'docs_pending', 'passed', 'interviewed', 'interview_booked', 'slots_offered',
                       'interested', 'hired', 'sending', 'queued', 'contacted', 'no_reply', 'send_failed', 'pool',
                       'declined', 'not_suitable', 'opted_out', 'released', 'removed'),
                 cc.score DESC, cc.id ASC
        LIMIT 500`, [c.id]
    ),
    db.all('SELECT state, COUNT(*) AS n FROM campaign_candidates WHERE campaign_id = ? GROUP BY state', [c.id]),
    light ? [] : db.all('SELECT type, candidate_id, data, actor, created_at FROM campaign_events WHERE campaign_id = ? ORDER BY id DESC LIMIT 40', [c.id]),
    light ? [] : db.all('SELECT type, status, attempts, last_error, sent_at, created_at FROM campaign_outbox WHERE campaign_id = ? ORDER BY id DESC LIMIT 20', [c.id]),
  ]);
  for (const x of candidates) {
    try { x.reasons = JSON.parse(x.score_reasons || '[]'); } catch { x.reasons = []; }
    try { x.slotList = JSON.parse(x.slots || '[]') || []; } catch { x.slotList = []; }
  }
  const byState = Object.fromEntries(counts.map(r => [r.state, Number(r.n)]));
  const sum = (...k) => k.reduce((t, s) => t + (byState[s] || 0), 0);
  const all = Object.keys(STATE_LABELS);
  const funnel = {
    sent: sum(...all.filter(s => !NOT_SENT.includes(s))),
    replied: sum(...all.filter(s => !NOT_SENT.includes(s) && !['contacted', 'no_reply'].includes(s))),
    interested: sum(...HOPEFUL, 'hired', 'released'),
    booked: sum('interview_booked', 'interviewed', 'passed', 'docs_pending', 'ready', 'hired'),
    interviewed: sum('interviewed', 'passed', 'docs_pending', 'ready', 'hired'),
    ready: sum('ready'),
    hired: sum('hired'),
  };
  const readyList = light ? (await db.all(
    `SELECT a.id_number AS national_id, a.full_name AS name FROM campaign_candidates cc JOIN applicants a ON a.id = cc.applicant_id
      WHERE cc.campaign_id = ? AND cc.state = 'ready'`, [c.id])) : undefined;
  return { campaign: c, candidates, byState, funnel, events, outbox, readyList };
}

async function settingsView() {
  const s = await settings();
  return {
    ready: schema.state.ok, error: schema.state.error,
    enabled: S.on(s, 'wa_campaigns_enabled'),
    channel: channel.status(s),
    geo: await geo.status().catch(() => ({ ready: false, count: 0 })),
    inboundOn: S.on(s, 'wa_inbound_enabled'),
    linkOn: S.on(s, 'staffing_link_enabled'),
  };
}

module.exports = {
  enabled, invalidate, createCampaign, editCampaign, buildPool, queueWave, setStatus, setCandidateState, tick, onInbound,
  offerSlotsNow, retryDocs, retrySend, upsertNeed, cancelNeed, needSummary,
  list, detail, getCampaign, settingsView, cityList, digestText,
  STATE_LABELS, STATUS_LABELS, STAFF_STATES, HOPEFUL, BUSY_STATES,
  _internal: { classifyReply, isReslot, withinHours, scoreOf, validate, sendFirst, reconcile, autoWaves, riyadhDate, bulkTick },
};
