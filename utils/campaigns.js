/**
 * campaigns.js — محرّك حملات التوظيف (المرحلة 2: حملة يدوية تجريبية).
 *
 * الرحلة: المدير ينشئ حملة لموقع (مدينة، إحداثيات، نصف قطر، عدد) → تُبنى قائمة
 * المرشحين بقواعد ثابتة وتُرتب بنقاط يُحفظ سببها → يراجعها ويحذف من يشاء ثم
 * يعتمد موجة → دورة في الخلفية ترسل رسالة «التحقق من الجاهزية» واحدة تلو أخرى
 * بمباعدة وسقف يومي → الرد يصل عبر الـ webhook (utils/waInbound.js) فيُصنَّف
 * تلقائياً إن كان زراً أو كلمة واضحة، وإلا «يحتاج متابعة» يتابعه الموظف.
 *
 * ضمانات:
 *  • مطفأة افتراضياً (wa_campaigns_enabled) — دورة الإرسال لا ترسل شيئاً حتى تُفعَّل.
 *  • لا ذكاء اصطناعي في هذه المرحلة: الاختيار والتصنيف قواعد ثابتة.
 *  • لا رسالة إلا الأولى (قالب screening القائم) — لا ردود آلية ولا تذكير.
 *  • إن تعذّر الإرسال لسبب في الإعداد (قالب أو قناة) تتوقف الحملة وحدها مؤقتاً.
 *  • رسالة واحدة كل 20 ثانية على الأقل مهما تعددت نسخ الخادم، وسقف كل 24 ساعة.
 *
 * ⚠️ لا يرمي عند التحميل.
 */

const crypto = require('crypto');
const campaignsDb = require('../database/campaigns-db');
const geo = require('./geo');
const db = campaignsDb.db;

const SEND_GAP_MS = 20000;
const MAX_WAVE = 30;
const STALE_SENDING_MIN = 10;

const STATE_LABELS = {
  pool: 'في القائمة', queued: 'في انتظار الإرسال', sending: 'يُرسل الآن', contacted: 'أُرسلت — بانتظار الرد',
  send_failed: 'تعذّر الإرسال', interested: 'مهتم', declined: 'غير مهتم', needs_review: 'يحتاج متابعة',
  interviewed: 'تمت المقابلة', passed: 'نجح', hired: 'تعيّن', not_suitable: 'لا يناسب',
  opted_out: 'طلب الإيقاف', removed: 'أُزيل', released: 'أُغلقت الحملة قبله',
};
const STATUS_LABELS = { draft: 'مسودة — بانتظار الاعتماد', active: 'نشطة', paused: 'متوقفة مؤقتاً', closed: 'مغلقة' };
// ما يحق للموظف ضبطه يدوياً من صفحة الحملة
const STAFF_STATES = ['interested', 'declined', 'needs_review', 'interviewed', 'passed', 'not_suitable', 'hired', 'removed', 'pool'];
// حالات «مشغول» تمنع إدخال المتقدم في حملة أخرى نشطة
const BUSY_STATES = ['queued', 'sending', 'contacted', 'interested', 'needs_review', 'interviewed', 'passed'];

// ─── الإعدادات ───────────────────────────────────────────────────────────────
let cache = { at: 0, value: null };
async function settings() {
  if (cache.value && Date.now() - cache.at < 15000) return cache.value;
  cache = { at: Date.now(), value: await db.getSettings() };
  return cache.value;
}
function invalidate() { cache.at = 0; }

async function enabled() {
  if (!campaignsDb.state.ok) return false;
  return (await settings()).wa_campaigns_enabled === 'true';
}

/** إعدادات الإرسال للحملات: «قناة الحملات» تحل محل «مزوّد الإرسال» دون أن تمسه */
function sendSettings(s) {
  const out = { ...s };
  if (s.wa_campaign_provider === 'openwa' || s.wa_campaign_provider === 'chatwoot') out.wa_provider = s.wa_campaign_provider;
  if (out.wa_provider !== 'openwa' && /^\d+$/.test(String(s.wa_campaign_inbox_id || ''))) out.wa_inbox_id = s.wa_campaign_inbox_id;
  return out;
}

function channelStatus(s) {
  const notify = require('./notify');
  const WT = require('./waTemplates');
  const eff = sendSettings(s);
  const provider = notify.waProvider(eff);
  const tplName = WT.nameFor(eff, 'screening');
  const ready = notify.waReady(eff) && Boolean(tplName);
  return {
    provider, inbox: provider === 'chatwoot' ? (eff.wa_inbox_id || '') : '', tplName: tplName || '',
    ready, reason: !notify.waReady(eff) ? notify.waNotReadyReason(eff) : (!tplName ? 'لم يُحدَّد اسم قالب «التحقق من الجاهزية» في الإعدادات' : ''),
    sameAsNotify: !s.wa_campaign_provider,
  };
}

// ─── وقت الرياض ──────────────────────────────────────────────────────────────
function riyadhMinutes(ms = Date.now()) {
  const d = new Date(ms + 3 * 3600e3);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}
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

// ─── تصنيف الرد ──────────────────────────────────────────────────────────────
//  قواعد ثابتة لا ذكاء اصطناعي: الأزرار ونعم/لا الواضحة وحدها. ما سواها يحتاج موظفاً.
const YES = new Set(['نعم', 'نعم انا جاهز', 'انا جاهز', 'جاهز', 'نعم جاهز', 'ايوه', 'ايوا', 'ايوة', 'ايه', 'اي', 'اكيد', 'تمام',
  'موافق', 'اوكي', 'ok', 'okay', 'yes', '1', 'مهتم', 'نعم مهتم', 'انا مهتم', 'ابشر', 'حاضر', 'طيب', 'اكيد جاهز']);
const NO = new Set(['لا', 'لا ارغب حاليا', 'لا ارغب', 'لا ارغب حاليا شكرا', 'غير مهتم', 'مو مهتم', 'ماني مهتم', 'لا شكرا', 'لا شكرا لك',
  '2', 'ما ابي', 'مابي', 'لا اريد', 'no', 'لا مو مهتم', 'توظفت', 'لا توظفت']);
const STOP = ['ايقاف', 'stop', 'لا تراسلني', 'لا ترسلوا لي', 'الغاء الاشتراك', 'unsubscribe'];

function classifyReply(text) {
  const t = geo.normalizeAr(text);
  if (!t) return 'unclear';
  if (STOP.some(w => t === w || t.startsWith(w + ' '))) return 'stop';
  if (t.length > 40) return 'unclear';
  if (YES.has(t)) return 'yes';
  if (NO.has(t)) return 'no';
  return 'unclear';
}

// ─── السجل ───────────────────────────────────────────────────────────────────
async function event(campaignId, candidateId, type, data = null, actor = null) {
  try {
    await db.run('INSERT INTO campaign_events (campaign_id, candidate_id, type, data, actor) VALUES (?, ?, ?, ?, ?)',
      [campaignId, candidateId, type, data == null ? null : JSON.stringify(data).slice(0, 4000), actor ? String(actor).slice(0, 100) : null]);
  } catch (e) { console.error('[Campaigns] event:', e.message); }
}

async function activity(applicantId, action, value) {
  try { await db.logActivity(applicantId, action, null, value ? String(value).slice(0, 250) : null, 'النظام (حملة)'); }
  catch (e) { console.error('[Campaigns] activity:', e.message); }
}

// ─── إنشاء الحملة ────────────────────────────────────────────────────────────
function cityList() {
  try { return require('../routes/regions').SA_REGIONS.flatMap(r => r.cities); } catch { return []; }
}

function validate(input) {
  const s = (v, max) => String(v ?? '').trim().slice(0, max);
  const out = {
    title: s(input.title, 160), city: s(input.city, 60), job_title: s(input.job_title, 100) || null,
    gender: ['male', 'female', 'any'].includes(input.gender) ? input.gender : null,
    radius_km: Number.parseInt(input.radius_km, 10), count_needed: Number.parseInt(input.count_needed, 10),
    deadline: /^\d{4}-\d{2}-\d{2}$/.test(String(input.deadline || '')) ? input.deadline : null,
    site: geo.parseLatLng(input.location),
    site_card: {
      salary: s(input.card_salary, 300), hours: s(input.card_hours, 300), notes: s(input.card_notes, 500),
    },
  };
  if (out.title.length < 3) return { error: 'اكتب اسم الموقع (3 أحرف على الأقل)' };
  if (!cityList().includes(out.city)) return { error: 'اختر المدينة من القائمة' };
  if (!out.site) return { error: 'إحداثيات الموقع غير مفهومة — الصق «خط العرض، خط الطول» أو رابط خرائط Google الكامل' };
  if (!out.gender) return { error: 'اختر الجنس المطلوب' };
  if (!Number.isInteger(out.radius_km) || out.radius_km < 1 || out.radius_km > 100) return { error: 'نصف القطر بين 1 و100 كم' };
  if (!Number.isInteger(out.count_needed) || out.count_needed < 1 || out.count_needed > 200) return { error: 'العدد المطلوب بين 1 و200' };
  return { value: out };
}

async function createCampaign(input, actor) {
  if (!campaignsDb.state.ok) throw new Error('مخطط الحملات غير جاهز');
  const v = validate(input);
  if (v.error) return { error: v.error };
  const c = v.value;
  const r = await db.run(
    `INSERT INTO staffing_campaigns (title, city, job_title, gender, site_lat, site_lng, radius_km, count_needed, deadline, site_card, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [c.title, c.city, c.job_title, c.gender, c.site.lat, c.site.lng, c.radius_km, c.count_needed, c.deadline,
     JSON.stringify(c.site_card), actor]
  );
  await event(r.insertId, null, 'created', { city: c.city, radius_km: c.radius_km, count: c.count_needed }, actor);
  const pool = await buildPool(r.insertId, actor);
  return { id: r.insertId, pool };
}

async function getCampaign(id) {
  const c = await db.get('SELECT * FROM staffing_campaigns WHERE id = ?', [id]);
  if (!c) return null;
  c.site_card = (() => { try { return JSON.parse(c.site_card || '{}'); } catch { return {}; } })();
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
             AND cc.state IN (${BUSY_STATES.map(s => `'${s}'`).join(', ')}))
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
async function queueWave(campaignId, actor) {
  const c = await getCampaign(campaignId);
  if (!c) throw new Error('الحملة غير موجودة');
  if (c.status === 'closed') throw new Error('الحملة مغلقة');
  const remaining = Math.max(1, c.count_needed - c.count_hired);
  const size = Math.min(MAX_WAVE, remaining * 3);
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
    `UPDATE staffing_campaigns SET status = 'active', wave_no = ?,
            approved_by = COALESCE(approved_by, ?), approved_at = COALESCE(approved_at, NOW())
      WHERE id = ?`, [wave, actor, c.id]
  );
  await event(c.id, null, 'wave_queued', { wave, size: ids.length }, actor);
  return { queued: ids.length, wave };
}

async function setStatus(campaignId, status, actor) {
  const c = await getCampaign(campaignId);
  if (!c) throw new Error('الحملة غير موجودة');
  if (!['active', 'paused', 'closed'].includes(status)) throw new Error('حالة غير معروفة');
  if (c.status === 'closed') throw new Error('الحملة مغلقة');
  if (status === 'active' && c.status === 'draft') throw new Error('ابدأ بإرسال الموجة الأولى');
  if (status === 'closed') {
    // ما لم يُرسل يعود للقائمة؛ والمهتم ومن يحتاج متابعة لم يُستكمل: يُحفظ أنه أبدى اهتماماً
    await db.run("UPDATE campaign_candidates SET state = 'pool', next_action_at = NULL WHERE campaign_id = ? AND state = 'queued'", [c.id]);
    await db.run("UPDATE campaign_candidates SET state = 'released' WHERE campaign_id = ? AND state IN ('interested', 'needs_review')", [c.id]);
    await db.run("UPDATE staffing_campaigns SET status = 'closed', closed_at = NOW() WHERE id = ?", [c.id]);
  } else {
    await db.run('UPDATE staffing_campaigns SET status = ? WHERE id = ?', [status, c.id]);
  }
  await event(c.id, null, `status_${status}`, null, actor);
  return { ok: true };
}

async function setCandidateState(campaignId, candidateId, next, actor) {
  if (!STAFF_STATES.includes(next)) throw new Error('حالة غير معروفة');
  const cc = await db.get('SELECT * FROM campaign_candidates WHERE id = ? AND campaign_id = ?', [candidateId, campaignId]);
  if (!cc) throw new Error('المرشح غير موجود في الحملة');
  if (next === 'removed' && !['pool', 'queued'].includes(cc.state)) throw new Error('يُزال قبل الإرسال فقط');
  if (next === 'pool' && cc.state !== 'removed') throw new Error('الإرجاع للقائمة لمن أُزيل فقط');
  if (['pool', 'removed'].includes(next) === false && ['pool', 'queued', 'sending', 'removed'].includes(cc.state)) {
    throw new Error('لم تُرسل له رسالة بعد');
  }
  await db.run('UPDATE campaign_candidates SET state = ?, next_action_at = NULL WHERE id = ?', [next, cc.id]);
  if (cc.state !== 'hired' && next === 'hired') await db.run('UPDATE staffing_campaigns SET count_hired = count_hired + 1 WHERE id = ?', [campaignId]);
  if (cc.state === 'hired' && next !== 'hired') await db.run('UPDATE staffing_campaigns SET count_hired = GREATEST(count_hired - 1, 0) WHERE id = ?', [campaignId]);
  await event(campaignId, cc.id, 'state', { from: cc.state, to: next }, actor);
  if (!['pool', 'removed'].includes(next)) await activity(cc.applicant_id, 'حملة توظيف', STATE_LABELS[next]);
  return { ok: true };
}

// ─── دورة الإرسال ────────────────────────────────────────────────────────────
async function tick() {
  if (!await enabled()) return { sent: 0, why: 'disabled' };
  const s = await db.getSettings();
  if (!withinHours(s)) return { sent: 0, why: 'hours' };

  // إرسال انقطع في منتصفه (إعادة تشغيل): لا يُعاد تلقائياً حتى لا تصل رسالتان
  await db.run(
    `UPDATE campaign_candidates SET state = 'send_failed', claim = NULL,
            send_error = 'انقطع الإرسال — تحقّق من محادثة المتقدم قبل إعادة المحاولة'
      WHERE state = 'sending' AND updated_at < NOW() - INTERVAL ${STALE_SENDING_MIN} MINUTE`
  );

  const next = await db.get(
    `SELECT cc.id, cc.campaign_id FROM campaign_candidates cc
       JOIN staffing_campaigns c ON c.id = cc.campaign_id
      WHERE cc.state = 'queued' AND c.status = 'active' AND cc.next_action_at <= NOW()
      ORDER BY cc.wave_no ASC, cc.score DESC, cc.id ASC LIMIT 1`
  );
  if (!next) return { sent: 0, why: 'empty' };

  const cap = Math.max(1, Number.parseInt(s.campaign_daily_cap, 10) || 150);
  const day = await db.get('SELECT COUNT(*) AS c FROM campaign_candidates WHERE contacted_at > NOW() - INTERVAL 24 HOUR');
  if (Number(day?.c) >= cap) return { sent: 0, why: 'cap' };

  // قفل المباعدة: نسخة واحدة فقط تفوز بكل نافذة 20 ثانية
  const now = Date.now();
  const lock = await db.run(
    "UPDATE settings SET value = ? WHERE `key` = 'campaign_last_send_ms' AND CAST(value AS UNSIGNED) <= ?",
    [String(now), now - SEND_GAP_MS]
  );
  if (lock.affectedRows !== 1) return { sent: 0, why: 'gap' };

  const token = crypto.randomUUID();
  const claim = await db.run(
    "UPDATE campaign_candidates SET state = 'sending', claim = ? WHERE id = ? AND state = 'queued'", [token, next.id]
  );
  if (claim.affectedRows !== 1) return { sent: 0, why: 'raced' };

  return sendOne(next.id, s);
}

async function sendOne(candidateId, s) {
  const cc = await db.get('SELECT * FROM campaign_candidates WHERE id = ?', [candidateId]);
  const c = await getCampaign(cc.campaign_id);
  const a = await db.get(
    'SELECT id, full_name, phone, region, city, landing_page, ext_found FROM applicants WHERE id = ?', [cc.applicant_id]
  );
  const optedOut = a ? await db.get('SELECT 1 AS x FROM contact_opt_outs WHERE phone = ?', [a.phone]) : null;
  if (!a || Number(a.ext_found) === 1 || optedOut) {
    const why = !a ? 'حُذف المتقدم' : (optedOut ? 'طلب الإيقاف' : 'صار موظفاً في النظام الرئيسي');
    await db.run("UPDATE campaign_candidates SET state = 'removed', claim = NULL, send_error = ? WHERE id = ?", [why, cc.id]);
    await event(c.id, cc.id, 'skipped', { why }, 'النظام');
    return { sent: 0, why: 'skipped' };
  }

  const notify = require('./notify');
  const r = await notify.sendApplicantTemplate({
    applicant: a, tplKey: 'screening', kind: 'screening', vars: { city: c.city },
    settings: sendSettings(s), actor: `حملة #${c.id}`,
  });

  if (r.status === 'sent') {
    await db.run(
      "UPDATE campaign_candidates SET state = 'contacted', contacted_at = NOW(), claim = NULL, send_error = NULL WHERE id = ?", [cc.id]
    );
    await event(c.id, cc.id, 'sent', { ref: r.ref || null }, 'النظام');
    await activity(a.id, 'حملة توظيف: أُرسلت رسالة التحقق من الجاهزية', c.title);
    return { sent: 1 };
  }
  if (r.status === 'skipped') {
    // سبب في الإعداد (قالب أو قناة) يصيب كل الرسائل: تعود للانتظار وتتوقف الحملة وحدها
    await db.run("UPDATE campaign_candidates SET state = 'queued', claim = NULL WHERE id = ?", [cc.id]);
    await db.run("UPDATE staffing_campaigns SET status = 'paused' WHERE id = ? AND status = 'active'", [c.id]);
    await event(c.id, cc.id, 'paused_auto', { reason: r.reason }, 'النظام');
    return { sent: 0, why: 'paused', reason: r.reason };
  }
  await db.run(
    "UPDATE campaign_candidates SET state = 'send_failed', claim = NULL, send_error = ? WHERE id = ?",
    [String(r.reason || 'فشل الإرسال').slice(0, 255), cc.id]
  );
  await event(c.id, cc.id, 'send_failed', { reason: r.reason }, 'النظام');
  return { sent: 0, why: 'failed' };
}

// ─── قراءة الرد (من utils/waInbound.js) ──────────────────────────────────────
async function onInbound(row) {
  if (!campaignsDb.state.ok || !row || row.direction !== 'in' || !/^05\d{8}$/.test(String(row.phone || ''))) return null;
  const cc = await db.get(
    `SELECT cc.id, cc.campaign_id, cc.applicant_id, cc.state FROM campaign_candidates cc
       JOIN staffing_campaigns c ON c.id = cc.campaign_id
      WHERE cc.phone = ? AND cc.state IN ('contacted', 'needs_review') AND c.status IN ('active', 'paused')
      ORDER BY cc.contacted_at DESC LIMIT 1`,
    [row.phone]
  );
  if (!cc) return null;

  const text = String(row.body || '').trim();
  const verdict = classifyReply(text);
  const next = { yes: 'interested', no: 'declined', stop: 'opted_out', unclear: 'needs_review' }[verdict];
  const upd = await db.run(
    `UPDATE campaign_candidates SET state = ?, replied_at = NOW(), last_reply = ?
      WHERE id = ? AND state IN ('contacted', 'needs_review')`,
    [next, text.slice(0, 500) || `[${row.msg_type || 'رسالة'}]`, cc.id]
  );
  if (upd.affectedRows !== 1) return null;
  if (verdict === 'stop') {
    await db.run("INSERT IGNORE INTO contact_opt_outs (phone, source) VALUES (?, ?)", [row.phone, `حملة #${cc.campaign_id}`]);
  }
  await event(cc.campaign_id, cc.id, 'reply', { verdict, text: text.slice(0, 200) }, 'المتقدم');
  await activity(cc.applicant_id, 'حملة توظيف: رد المتقدم', `${STATE_LABELS[next]}${text ? ` — «${text.slice(0, 120)}»` : ''}`);
  return { candidate: cc.id, state: next };
}

// ─── العرض ───────────────────────────────────────────────────────────────────
async function list() {
  return db.all(
    `SELECT c.*,
            SUM(cc.state IN ('contacted','interested','declined','needs_review','interviewed','passed','hired','not_suitable','opted_out','released')) AS sent,
            SUM(cc.state IN ('interested','interviewed','passed','hired','released')) AS interested,
            SUM(cc.state = 'pool') AS pool
       FROM staffing_campaigns c LEFT JOIN campaign_candidates cc ON cc.campaign_id = c.id
      GROUP BY c.id ORDER BY c.id DESC LIMIT 100`
  );
}

async function detail(id) {
  const c = await getCampaign(id);
  if (!c) return null;
  const [candidates, counts, events] = await Promise.all([
    db.all(
      `SELECT cc.*, a.full_name, a.neighborhood, a.status AS app_status, a.gender, a.created_at AS applied_at
         FROM campaign_candidates cc JOIN applicants a ON a.id = cc.applicant_id
        WHERE cc.campaign_id = ?
        ORDER BY FIELD(cc.state, 'needs_review', 'interested', 'interviewed', 'passed', 'hired', 'sending', 'queued',
                       'contacted', 'send_failed', 'pool', 'declined', 'not_suitable', 'opted_out', 'released', 'removed'),
                 cc.score DESC, cc.id ASC
        LIMIT 500`, [c.id]
    ),
    db.all('SELECT state, COUNT(*) AS n FROM campaign_candidates WHERE campaign_id = ? GROUP BY state', [c.id]),
    db.all('SELECT type, data, actor, created_at FROM campaign_events WHERE campaign_id = ? ORDER BY id DESC LIMIT 30', [c.id]),
  ]);
  for (const x of candidates) { try { x.reasons = JSON.parse(x.score_reasons || '[]'); } catch { x.reasons = []; } }
  const byState = Object.fromEntries(counts.map(r => [r.state, Number(r.n)]));
  const sum = (...k) => k.reduce((t, s) => t + (byState[s] || 0), 0);
  const funnel = {
    sent: sum('contacted', 'interested', 'declined', 'needs_review', 'interviewed', 'passed', 'hired', 'not_suitable', 'opted_out', 'released'),
    replied: sum('interested', 'declined', 'needs_review', 'interviewed', 'passed', 'hired', 'not_suitable', 'opted_out', 'released'),
    interested: sum('interested', 'interviewed', 'passed', 'hired', 'released'),
    interviewed: sum('interviewed', 'passed', 'hired'),
    hired: sum('hired'),
  };
  return { campaign: c, candidates, byState, funnel, events };
}

async function settingsView() {
  const s = await settings();
  let inboundOn = false;
  try { inboundOn = await require('./waInbound').featureOn(); } catch { /* المرحلة 1 غير محمّلة */ }
  return {
    ready: campaignsDb.state.ok, error: campaignsDb.state.error,
    enabled: s.wa_campaigns_enabled === 'true',
    provider: s.wa_campaign_provider || '', inbox: s.wa_campaign_inbox_id || '',
    cap: s.campaign_daily_cap || '150', from: s.campaign_send_from || '09:00', to: s.campaign_send_to || '21:00',
    channel: channelStatus(s), geo: await geo.status().catch(() => ({ ready: false, count: 0 })), inboundOn,
  };
}

module.exports = {
  enabled, invalidate, createCampaign, buildPool, queueWave, setStatus, setCandidateState, tick, onInbound,
  list, detail, getCampaign, settingsView, channelStatus, sendSettings, cityList,
  STATE_LABELS, STATUS_LABELS, STAFF_STATES,
  _internal: { classifyReply, withinHours, scoreOf, validate, sendOne },
};
