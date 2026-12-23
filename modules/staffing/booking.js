/**
 * booking.js — عرض مواعيد المقابلة على المهتم وحجز ما يختاره.
 *
 * يعيد خطوات «جدولة مقابلة» في routes/interviews.js نفسها بالأدوات نفسها (تقويم Google،
 * شبكة المواعيد في utils/slots.js، إشعار المقابلة في utils/notify.js، مراقب رابط Meet)
 * — دون أن يلمس ذلك الملف: المقابلة التي يحجزها الوكيل صف عادي في جدول interviews
 * يظهر في صفحة المقابلات ويُعدَّل ويُلغى منها كأي مقابلة.
 *
 * شروطه (وإلا يبقى المهتم «مهتماً» ويحجز له الموظف بيده):
 *   ميزة المقابلات مفعّلة، وحساب Google مربوط، ومقابِل واحد على الأقل للحملة.
 *
 * ⚠️ لا يرمي: offer و book تعودان بنتيجة، والفشل بعد إنشاء الحدث لا يحذفه.
 */

const db = require('../../database/db');
const SL = require('../../utils/slots');

const google = () => require('../../utils/google');
const notify = () => require('../../utils/notify');
const meetWatch = () => require('../../utils/meetLinkWatch');
const M = () => require('../../utils/interviewMsg');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PIPE = ['pending', 'reviewed', 'shortlisted', 'interviewed', 'hired'];
const OFFER = 3;

function emailList(v) {
  return [...new Set(String(v || '').split(/[,\s]+/).map(e => e.trim().toLowerCase()).filter(e => EMAIL_RE.test(e)))];
}

/** المقابِلون: بريد مستخدمين نشطين فقط (كما في صفحة المقابلات) */
async function interviewers(campaign, s) {
  const wanted = emailList(campaign?.interviewers || s.campaign_interviewers);
  if (!wanted.length) return { emails: [], names: {} };
  const rows = await db.all('SELECT username, full_name FROM admin_users WHERE is_active = 1');
  const ok = rows.filter(u => wanted.includes(String(u.username || '').toLowerCase()));
  return { emails: ok.map(u => u.username).slice(0, 5), names: Object.fromEntries(ok.map(u => [u.username, u.full_name || u.username])) };
}

/** هل يستطيع الوكيل الحجز لهذه الحملة الآن؟ */
async function available(campaign, s) {
  if (!db.INTERVIEWS_SCHEMA_OK) return { ok: false, reason: 'ميزة المقابلات غير مهيأة' };
  if (s.interviews_enabled !== 'true') return { ok: false, reason: 'ميزة المقابلات موقوفة' };
  const conn = await google().getConnection().catch(() => ({ connected: false }));
  if (!conn.connected) return { ok: false, reason: 'حساب Google غير مربوط' };
  const iv = await interviewers(campaign, s);
  if (!iv.emails.length) return { ok: false, reason: 'لم يُحدَّد مقابِل للحملة ولا مقابِل افتراضي' };
  return { ok: true, conn, ...iv };
}

async function takenKeys(fromMs) {
  const rows = await db.all(
    "SELECT slot_key FROM interviews WHERE status IN ('pending','scheduled') AND slot_key IS NOT NULL AND start_at >= ?",
    [new Date(fromMs)]
  );
  return rows.map(r => r.slot_key);
}

/** اختيار 3 مواعيد: أول موعد في كل يوم من أول ثلاثة أيام متاحة، وإلا المتتالية */
function pick(days, exclude = []) {
  const ex = new Set(exclude);
  const perDay = days.map(d => d.slots.filter(x => !ex.has(x.key)).map(x => ({ ...x, day: d.label }))).filter(l => l.length);
  const out = [];
  for (const l of perDay) { if (out.length < OFFER) out.push(l[0]); }
  for (const l of perDay) for (const x of l.slice(1)) { if (out.length < OFFER && !out.some(o => o.key === x.key)) out.push(x); }
  return out.sort((a, b) => a.startMs - b.startMs).slice(0, OFFER)
    .map(x => ({ key: x.key, label: `${x.day} — الساعة ${x.time}` }));
}

/**
 * @returns {Promise<{ok:boolean, slots?:Array<{key,label}>, reason?:string}>}
 */
async function offer(campaign, s, { exclude = [] } = {}) {
  try {
    const av = await available(campaign, s);
    if (!av.ok) return { ok: false, reason: av.reason };
    const rules = SL.parseRules(s);
    const now = Date.now();
    const p = SL.localParts(now);
    const timeMinMs = SL.fromLocal(p.y, p.mo, p.d);
    const timeMaxMs = timeMinMs + rules.horizonDays * 86400000;
    const { busy } = await google().freeBusy({ timeMinMs, timeMaxMs, calendarIds: [av.conn.email, ...av.emails].filter(Boolean) });
    const days = SL.computeSlots({ nowMs: now, rules, busy, taken: await takenKeys(timeMinMs) });
    const slots = pick(days, exclude);
    if (!slots.length) return { ok: false, reason: 'لا مواعيد متاحة في التقويم' };
    return { ok: true, slots };
  } catch (e) {
    console.error('[Staffing] slots:', e.message);
    return { ok: false, reason: `تعذّر قراءة التقويم — ${e.message}`.slice(0, 200) };
  }
}

function eventSpec({ applicant, startMs, endMs, emails, interviewId, settings, interviewerNames, jobTitle, campaign }) {
  const mail = String(applicant.email || '').trim();
  const attendees = emails.map(email => ({ email }));
  if (settings.notify_applicant_attendee !== 'false' && EMAIL_RE.test(mail) && !emails.some(e => e.toLowerCase() === mail.toLowerCase())) {
    attendees.push({ email: mail, displayName: applicant.full_name || undefined, optional: false });
  }
  return {
    summary: `مقابلة توظيف — ${applicant.full_name}`,
    description: [
      'مقابلة توظيف أونلاين عبر Google Meet',
      `المتقدم: ${applicant.full_name}`,
      jobTitle ? `الوظيفة: ${jobTitle}` : null,
      `الجوال: ${applicant.phone || '—'}`,
      `رقم الطلب: #${applicant.id}`,
      interviewerNames ? `المقابلون: ${interviewerNames}` : null,
      `حجزها وكيل التوظيف — حملة #${campaign.id} (${campaign.title})`,
    ].filter(Boolean).join('\n'),
    start: { dateTime: SL.toRfc3339(startMs), timeZone: 'Asia/Riyadh' },
    end:   { dateTime: SL.toRfc3339(endMs),   timeZone: 'Asia/Riyadh' },
    attendees,
    conferenceData: { createRequest: { requestId: `artal-${applicant.id}-${interviewId}-${startMs}`, conferenceSolutionKey: { type: 'hangoutsMeet' } } },
    guestsCanModify: false, guestsCanInviteOthers: false, guestsCanSeeOtherGuests: false,
    reminders: { useDefault: true },
    extendedProperties: { private: { artal_applicant_id: String(applicant.id), artal_interview_id: String(interviewId), artal_campaign_id: String(campaign.id) } },
  };
}

/**
 * حجز موعد اختاره المرشح. خطوات routes/interviews.js نفسها: الصف قفل → Free/Busy →
 * حدث Google بلا إعادة محاولة → تثبيت → الآثار الجانبية كلٌّ في try مستقل → الإشعار.
 * @returns {Promise<{ok:boolean, interviewId?:number, taken?:boolean, reason?:string, iv?:object}>}
 */
async function book({ campaign, applicantId, slotKey, s }) {
  const actor = `وكيل التوظيف (حملة #${campaign.id})`;
  let insertId = null;
  try {
    const av = await available(campaign, s);
    if (!av.ok) return { ok: false, reason: av.reason };
    if (!/^\d{12}$/.test(String(slotKey))) return { ok: false, reason: 'موعد غير صالح' };
    const rules = SL.parseRules(s);
    const startMs = SL.keyToMs(slotKey);
    const endMs = startMs + rules.durationMin * 60000;
    const invalid = SL.validateSlot(startMs, rules, Date.now());
    if (invalid) return { ok: false, taken: true, reason: invalid };

    const applicant = await db.get('SELECT id, full_name, phone, email, status, landing_page, region, city FROM applicants WHERE id = ?', [applicantId]);
    if (!applicant) return { ok: false, reason: 'المتقدم غير موجود' };
    const existing = await db.get("SELECT id FROM interviews WHERE applicant_id = ? AND status IN ('pending','scheduled')", [applicant.id]);
    if (existing) return { ok: false, reason: 'لدى المتقدم مقابلة مجدولة بالفعل', interviewId: existing.id, already: true };

    const namesText = av.emails.map(e => av.names[e] || e).join('، ');
    const jobTitle = String(campaign.job_title || '').trim() || M().deriveJobTitle(applicant, s);
    const site = String(campaign.zone_name || campaign.title || '').slice(0, 120) || null;

    try {
      const ins = await db.run(
        `INSERT INTO interviews
           (applicant_id, start_at, end_at, start_local, duration_min, slot_key, status, interviewers, job_title, candidate_site, created_by, created_by_id)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, NULL)`,
        [applicant.id, new Date(startMs), new Date(endMs), SL.localStamp(startMs), rules.durationMin, slotKey,
         av.emails.join(','), jobTitle, site, actor]
      );
      insertId = ins.insertId;
    } catch (e) {
      if (e.code === 'ER_DUP_ENTRY') return { ok: false, taken: true, reason: 'حُجز هذا الموعد للتو' };
      throw e;
    }

    const { busy } = await google().freeBusy({
      timeMinMs: startMs - rules.bufferMin * 60000, timeMaxMs: endMs + rules.bufferMin * 60000,
      calendarIds: [av.conn.email, ...av.emails].filter(Boolean),
    });
    if (busy.some(b => startMs < b.end && endMs > b.start)) {
      await db.run('DELETE FROM interviews WHERE id = ?', [insertId]);
      return { ok: false, taken: true, reason: 'أصبح الموعد مشغولاً' };
    }

    let ev;
    try {
      ev = await google().createEvent(eventSpec({
        applicant, startMs, endMs, emails: av.emails, interviewId: insertId, settings: s, interviewerNames: namesText, jobTitle, campaign,
      }));
    } catch (e) {
      if (e?.code === 'TIMEOUT') {
        // قد يكون الحدث أُنشئ فعلاً — يبقى الصف للتسوية من صفحة المقابلات (كالمسار اليدوي)
        await db.run('UPDATE interviews SET last_error = ? WHERE id = ?', ['timeout أثناء الإنشاء (وكيل التوظيف)', insertId]).catch(() => {});
        return { ok: false, reason: 'انقطع الاتصال بتقويم Google أثناء الإنشاء — راجع صفحة المقابلات', interviewId: insertId, pendingReview: true };
      }
      await db.run('DELETE FROM interviews WHERE id = ?', [insertId]).catch(() => {});
      return { ok: false, reason: `تعذّر إنشاء الحدث في التقويم — ${e.message}`.slice(0, 200) };
    }

    await db.run(
      "UPDATE interviews SET status = 'scheduled', google_event_id = ?, meet_link = ?, html_link = ?, last_error = NULL WHERE id = ?",
      [ev.eventId, ev.meetLink, ev.htmlLink, insertId]
    );
    console.log(`[Staffing] interview #${insertId} booked — campaign #${campaign.id}, applicant #${applicant.id}`);

    const dateLabel = SL.arabicDate(startMs);
    const timeLabel = SL.localTime(startMs);
    try {
      const ci = PIPE.indexOf(applicant.status);
      if (ci !== -1 && ci < PIPE.indexOf('shortlisted')) {
        await db.run('UPDATE applicants SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', ['shortlisted', applicant.id]);
        await db.logActivity(applicant.id, 'تغيير الحالة', 'تلقائي (جدولة مقابلة)', 'مرشح للمقابلة', actor);
      }
    } catch (e) { console.error('[Staffing] status transition:', e.message); }
    try {
      const lines = [
        `مقابلة أونلاين — ${dateLabel}، الساعة ${timeLabel} (${rules.durationMin} دقيقة)`,
        `المقابلون: ${namesText}`,
        ev.meetLink ? `رابط Meet: ${ev.meetLink}` : 'رابط Meet: قيد الإنشاء',
        `حجزها المتقدم بنفسه من رسالة وكيل التوظيف (حملة #${campaign.id})`,
      ];
      await db.run('INSERT INTO applicant_notes (applicant_id, content, type, user_name) VALUES (?, ?, ?, ?)',
        [applicant.id, lines.join('\n'), 'interview', actor]);
      await db.logActivity(applicant.id, 'جدولة مقابلة', null, `${dateLabel} — ${timeLabel}`, actor);
      await db.audit(null, actor, 'interview_schedule', 'applicant', applicant.id, applicant.full_name, `${SL.localStamp(startMs)} — ${av.emails.join(', ')}`, null);
    } catch (e) { console.error('[Staffing] interview note:', e.message); }

    const iv = {
      id: insertId, startMs, endMs, startLocal: SL.localStamp(startMs), dateLabel, timeLabel,
      durationMin: rules.durationMin, jobTitle, candidateSite: site || '', meetLink: ev.meetLink, htmlLink: ev.htmlLink,
      status: 'scheduled', pendingLink: !ev.meetLink,
      interviewers: av.emails.map(e => ({ email: e, name: av.names[e] || e })),
    };
    // إشعار المقابلة المعتاد (قالب «تمت الجدولة» على قناة الإشعارات) — لا يرمي
    const delivery = await notify().notifyInterview({ applicant, interview: iv, kind: 'scheduled', settings: s, actor });
    if (iv.pendingLink) meetWatch().watchMeetLink({ interview: { ...iv, eventId: ev.eventId }, applicant, settings: s, actor });
    return { ok: true, interviewId: insertId, iv, delivery };
  } catch (e) {
    if (insertId) await db.run("DELETE FROM interviews WHERE id = ? AND status = 'pending'", [insertId]).catch(() => {});
    console.error('[Staffing] book:', e.message);
    return { ok: false, reason: `تعذّر الحجز — ${e.message}`.slice(0, 200) };
  }
}

/** «2» أو «٢» أو «الثاني» أو «الموعد الثالث» → رقم الموعد، وإلا null */
function parseChoice(text, count) {
  const t = String(text || '').replace(/[٠-٩]/g, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).trim();
  const words = { 'الاول': 1, 'الأول': 1, 'اول': 1, 'أول': 1, 'الثاني': 2, 'ثاني': 2, 'الثالث': 3, 'ثالث': 3 };
  let n = null;
  const m = /^(?:الموعد\s*)?(?:رقم\s*)?(\d)\s*$/.exec(t);
  if (m) n = Number(m[1]);
  else {
    const w = t.replace(/^(?:الموعد|موعد)\s+/, '').replace(/[.!؟?،\s]+$/, '');
    if (words[w]) n = words[w];
  }
  return n && n >= 1 && n <= count ? n : null;
}

module.exports = { available, offer, book, parseChoice, interviewers, emailList, _internal: { pick, eventSpec } };
