/**
 * link.js — الربط مع النظام الرئيسي (artalsys.com) في الاتجاهين.
 *
 * من النظام الرئيسي إلينا (routes/need.js):
 *   POST /api/hooks/staffing-need          طلب «بدء البحث» لوردية فيها نقص (أو تعديله بنفس need_id)
 *   POST /api/hooks/staffing-need/cancel   سُدّ النقص من طريق آخر أو أُلغي
 *   GET  /api/hooks/staffing-need/:need_id ملخص الحملة
 *   المصادقة: ترويسة X-Secret = STAFFING_HOOK_SECRET أو HOOK_API_SECRET أو EXT_API_SECRET
 *   (من متغيرات البيئة فقط — لا سرّ افتراضي في الكود).
 *
 * منّا إليه (طابور campaign_outbox):
 *   POST {ARTALSYS_URL}/api/hooks/staffing/need/:need_id/event   بسرّ ARTALSYS_PUSH_SECRET
 *   الأحداث: opened · wave_sent · interview_booked · candidate_ready · hired · filled · stalled · closed
 *   تُحفظ أولاً ثم تُرسل من الدورة، ويُعاد ما فشل بمهلة متزايدة — تعطّل الطرف الآخر لا يوقف الحملة.
 *
 * كله خلف المفتاح staffing_link_enabled (مطفأ افتراضياً): مطفأ = المسارات ترد 404، والطابور لا يرسل.
 */

const crypto = require('crypto');
const db = require('../../database/db');
const S = require('./settings');

const MAX_ATTEMPTS = 8;
const BACKOFF_MIN = [1, 5, 15, 30, 60, 180, 360, 720];
const TYPES = ['opened', 'wave_sent', 'interview_booked', 'candidate_ready', 'hired', 'filled', 'stalled', 'closed'];

function secrets() {
  return [process.env.STAFFING_HOOK_SECRET, process.env.HOOK_API_SECRET, process.env.EXT_API_SECRET]
    .map(v => String(v || '').trim()).filter(v => v.length >= 12);
}

function secretOk(provided) {
  const given = Buffer.from(String(provided ?? ''), 'utf8');
  return secrets().some(sec => {
    const exp = Buffer.from(sec, 'utf8');
    return exp.length === given.length && crypto.timingSafeEqual(exp, given);
  });
}

async function featureOn() {
  return S.on(await S.get(), 'staffing_link_enabled');
}

// ─── التحقق من طلب النقص ─────────────────────────────────────────────────────
const str = (v, max) => (v == null ? '' : String(v).trim().slice(0, max));
const posInt = (v) => { const n = Number.parseInt(v, 10); return Number.isInteger(n) && n > 0 ? n : null; };

function validateNeed(b) {
  if (!b || typeof b !== 'object') return { error: 'invalid_payload' };
  const need_id = posInt(b.need_id);
  if (!need_id) return { error: 'need_id مطلوب' };
  const lat = Number(b.lat), lng = Number(b.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < 16 || lat > 33 || lng < 34 || lng > 56) {
    return { error: 'إحداثيات الموقع (lat, lng) ناقصة أو خارج المملكة' };
  }
  const count = posInt(b.count);
  if (!count || count > 200) return { error: 'العدد المطلوب (count) بين 1 و200' };
  const radius = b.radius_km == null || b.radius_km === '' ? 15 : posInt(b.radius_km);
  if (!radius || radius > 100) return { error: 'نصف القطر (radius_km) بين 1 و100' };
  const gender = ['male', 'female', 'any'].includes(b.gender) ? b.gender : (b.gender == null || b.gender === '' ? 'any' : null);
  if (!gender) return { error: 'الجنس (gender) male أو female أو any' };
  const deadline = b.deadline ? (/^\d{4}-\d{2}-\d{2}/.test(String(b.deadline)) ? String(b.deadline).slice(0, 10) : null) : null;
  if (b.deadline && !deadline) return { error: 'المهلة (deadline) بصيغة YYYY-MM-DD' };
  const card = b.site_card && typeof b.site_card === 'object' ? b.site_card : {};
  const zone = str(b.zone_name, 160);
  const shift = str(b.shift, 60);
  const title = str(b.title, 160) || [zone || `موقع #${posInt(b.zone_id) || need_id}`, shift].filter(Boolean).join(' — ');
  return {
    value: {
      need_id, lat, lng, count, radius_km: radius, gender, deadline,
      shift_id: posInt(b.shift_id), zone_id: posInt(b.zone_id),
      zone_name: zone || null, project_name: str(b.project_name, 160) || null, area_name: str(b.area_name, 120) || null,
      shift: shift || null, title: title.slice(0, 160), city: str(b.city, 60) || null,
      job_title: str(b.job_title, 100) || null, requested_by: str(b.requested_by, 100) || null,
      site_card: {
        salary: str(card.salary, 300), hours: str(card.hours, 300), days_off: str(card.days_off, 200),
        location: str(card.location, 300), notes: str(card.notes, 500),
      },
    },
  };
}

// ─── الطابور ─────────────────────────────────────────────────────────────────
async function counts(campaignId) {
  const rows = await db.all('SELECT state, COUNT(*) AS n FROM campaign_candidates WHERE campaign_id = ? GROUP BY state', [campaignId]);
  return Object.fromEntries(rows.map(r => [r.state, Number(r.n)]));
}

async function enqueue(c, type, data = {}) {
  if (!c?.need_id || !TYPES.includes(type)) return;
  const c2 = await db.get('SELECT count_needed, count_hired, status FROM staffing_campaigns WHERE id = ?', [c.id]);
  const payload = {
    type, campaign_id: c.id, at: new Date().toISOString(),
    count_needed: c2?.count_needed ?? c.count_needed, count_hired: c2?.count_hired ?? c.count_hired, status: c2?.status ?? c.status,
    by_state: await counts(c.id).catch(() => ({})),
    ...data,
  };
  await db.run('INSERT INTO campaign_outbox (campaign_id, need_id, type, payload) VALUES (?, ?, ?, ?)',
    [c.id, c.need_id, type, JSON.stringify(payload).slice(0, 60000)]);
}

let flushing = false;
async function flush(s) {
  if (flushing || !S.on(s, 'staffing_link_enabled')) return { sent: 0 };
  const artalsys = require('../../utils/artalsys');
  if (!artalsys.isConfigured()) return { sent: 0, why: 'not_configured' };
  flushing = true;
  let sent = 0;
  try {
    const due = await db.all(
      "SELECT * FROM campaign_outbox WHERE status = 'pending' AND next_try_at <= NOW() ORDER BY id ASC LIMIT 10"
    );
    for (const row of due) {
      // حجز الصف: نسخة واحدة ترسله
      const claim = await db.run(
        "UPDATE campaign_outbox SET next_try_at = NOW() + INTERVAL 2 MINUTE WHERE id = ? AND status = 'pending' AND next_try_at <= NOW()", [row.id]
      );
      if (claim.affectedRows !== 1) continue;
      let ok = false, err = '';
      try {
        const res = await fetch(`${artalsys.baseUrl()}/api/hooks/staffing/need/${row.need_id}/event`, {
          method: 'POST',
          headers: { 'X-Secret': process.env.ARTALSYS_PUSH_SECRET, Accept: 'application/json', 'Content-Type': 'application/json' },
          body: row.payload,
          signal: AbortSignal.timeout(10000),
        });
        const text = await res.text();
        ok = res.ok;
        if (!ok) err = `HTTP ${res.status} ${text.slice(0, 160)}`;
        // 404 = الطلب حُذف هناك أو الوحدة مطفأة: لا فائدة من الإعادة الطويلة
        if (res.status === 404 && row.attempts >= 2) err = `${err} (أُوقفت الإعادة)`;
      } catch (e) { err = e.message || 'خطأ شبكة'; }

      if (ok) {
        await db.run("UPDATE campaign_outbox SET status = 'sent', sent_at = NOW(), attempts = attempts + 1, last_error = NULL WHERE id = ?", [row.id]);
        sent++;
      } else {
        const attempts = row.attempts + 1;
        const give = attempts >= MAX_ATTEMPTS || /أُوقفت الإعادة/.test(err);
        await db.run(
          `UPDATE campaign_outbox SET attempts = ?, last_error = ?, status = ?, next_try_at = NOW() + INTERVAL ? MINUTE WHERE id = ?`,
          [attempts, String(err).slice(0, 255), give ? 'failed' : 'pending', BACKOFF_MIN[Math.min(attempts, BACKOFF_MIN.length) - 1], row.id]
        );
        console.warn(`[Staffing] outbox #${row.id} ${row.type} → need ${row.need_id}: ${err}`);
      }
    }
  } finally {
    flushing = false;
  }
  return { sent };
}

async function retryFailed(campaignId) {
  const r = await db.run(
    "UPDATE campaign_outbox SET status = 'pending', attempts = 0, next_try_at = NOW() WHERE campaign_id = ? AND status = 'failed'", [campaignId]
  );
  return { requeued: r.affectedRows };
}

async function view() {
  const s = await S.get();
  const artalsys = require('../../utils/artalsys');
  const [pending, failed, last] = await Promise.all([
    db.get("SELECT COUNT(*) AS n FROM campaign_outbox WHERE status = 'pending'").catch(() => ({ n: 0 })),
    db.get("SELECT COUNT(*) AS n FROM campaign_outbox WHERE status = 'failed'").catch(() => ({ n: 0 })),
    db.get("SELECT MAX(sent_at) AS at FROM campaign_outbox WHERE status = 'sent'").catch(() => ({ at: null })),
  ]);
  return {
    enabled: S.on(s, 'staffing_link_enabled'),
    secretSet: secrets().length > 0,
    pushReady: artalsys.isConfigured(),
    eventsUrl: `${artalsys.baseUrl()}/api/hooks/staffing/need/{need_id}/event`,
    pending: Number(pending?.n || 0), failed: Number(failed?.n || 0), lastSent: last?.at || null,
  };
}

module.exports = { featureOn, secretOk, validateNeed, enqueue, flush, retryFailed, view, TYPES };
