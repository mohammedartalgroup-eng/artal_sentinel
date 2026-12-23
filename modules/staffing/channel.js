/**
 * channel.js — قناة إرسال الحملات، مستقلة عن «مزوّد الإرسال» للإشعارات.
 *
 * ثلاثة إعدادات تخص الحملات وحدها:
 *   wa_campaign_provider  '' (نفس مزوّد الإشعارات) | openwa | chatwoot
 *   wa_campaign_inbox_id  صندوق Chatwoot للحملات (فارغ = صندوق الإشعارات)
 *   wa_campaign_session   جلسة OpenWA مخصصة للحملات. حين تُضبط يرسل الوكيل منها وحدها،
 *                          ولا ينتقل إلى رقم التوظيف أبداً — فحظرها لا يمس الإشعارات.
 *
 * الرسالة الجماعية (أولى، تذكير):
 *   • Chatwoot: قالب «التحقق من الجاهزية» المعتمد (لا نص حر خارج نافذة الـ 24 ساعة).
 *   • OpenWA:   نص من texts.js.
 * الرد داخل المحادثة يلتصق بالقناة والرقم اللذين ردّ منهما المتقدم، وعلى Chatwoot لا
 * يخرج نص حر إلا داخل نافذة الـ 24 ساعة من آخر رسالة منه.
 *
 * كل إرسال يُسجَّل في applicant_messages وسجل الاستقرار (wa_send_log) كبقية النظام.
 * ⚠️ لا يرمي: كل دالة تعود بـ { status: 'sent'|'skipped'|'failed', reason }.
 */

const db = require('../../database/db');
const T = require('./texts');

const notify = () => require('../../utils/notify');
const openwa = () => require('../../utils/openwa');
const chatwoot = () => require('../../utils/chatwoot');
const waLog = () => require('../../utils/waLog');
const WT = () => require('../../utils/waTemplates');

const WINDOW_MS = 23.5 * 3600e3;   // هامش قبل نهاية نافذة الـ 24 ساعة
const clip = (s, n = 255) => String(s == null ? '' : s).slice(0, n);

/** القناة الفعلية للحملات */
function effective(s) {
  const provider = ['openwa', 'chatwoot'].includes(s.wa_campaign_provider) ? s.wa_campaign_provider : notify().waProvider(s);
  const inbox = /^\d+$/.test(String(s.wa_campaign_inbox_id || '')) ? Number(s.wa_campaign_inbox_id) : chatwoot().inboxFor(s);
  const session = String(s.wa_campaign_session || '').trim();
  return { provider, inbox, session: provider === 'openwa' ? session : '' };
}

/** إعدادات تمرَّر لـ notify (قالب Chatwoot) — نسخة لا تمس الأصل */
function templateSettings(s) {
  const e = effective(s);
  return { ...s, wa_provider: 'chatwoot', wa_inbox_id: String(e.inbox || '') };
}

/** هل قناة الحملات جاهزة للرسالة الأولى؟ (لا ينادي المزوّد — للعرض والتحقق السريع) */
function status(s) {
  const e = effective(s);
  if (e.provider === 'chatwoot') {
    const tplName = WT().nameFor(templateSettings(s), 'screening');
    const ok = chatwoot().isConfigured();
    return {
      ...e, tplName: tplName || '', ready: ok && Boolean(tplName), sameAsNotify: !s.wa_campaign_provider,
      reason: !ok ? 'تكامل Chatwoot غير مهيأ' : (!tplName ? 'لم يُحدَّد اسم قالب «التحقق من الجاهزية» في الإعدادات' : ''),
    };
  }
  const ok = openwa().isConfigured();
  return { ...e, tplName: '', ready: ok, sameAsNotify: !s.wa_campaign_provider, reason: ok ? '' : 'تكامل OpenWA غير مهيأ' };
}

async function logApplicant(applicantId, kind, r, actor) {
  try {
    await db.run(
      `INSERT INTO applicant_messages (applicant_id, channel, kind, status, target, provider_ref, error, created_by)
       VALUES (?, 'whatsapp', ?, ?, ?, ?, ?, ?)`,
      [applicantId, clip(kind, 40), r.status, clip(r.target, 160), clip(r.ref, 120), clip(r.reason), clip(actor, 100)]
    );
  } catch (e) { console.error('[Staffing] applicant log:', e.message); }
}

/** إرسال نص عبر OpenWA: الجلسة المحددة وحدها، أو أرقام المتقدمين بالترتيب */
async function openwaText({ phone, text, session, kind }) {
  const ow = openwa();
  if (!ow.isConfigured()) return { status: 'skipped', reason: 'تكامل OpenWA غير مهيأ' };
  const t0 = Date.now();
  try {
    let r;
    if (session) {
      const st = await ow.session(session).catch(e => ({ status: '', error: e.message }));
      // جلسة الحملات غير متصلة: لا ننتقل لرقم التوظيف — نتوقف (يوقف الحملة مؤقتاً)
      if (st.status !== 'ready') return { status: 'skipped', reason: `جلسة الحملات غير متصلة (${st.status || st.error || '—'})` };
      r = await ow.sendText({ phone, text, session });
    } else {
      r = await ow.sendApplicant({ phone, text });
    }
    await waLog().record({
      provider: 'openwa', kind, outcome: 'sent', attempts: r.attempts || 1, ref: `owa:${r.messageId}`,
      errorCode: r.lastError?.code, error: r.lastError?.detail, latencyMs: Date.now() - t0,
    }).catch(() => {});
    return { status: 'sent', ref: `owa:${r.messageId}`, channel: 'openwa', session_ref: r.session || session || null, target: phone };
  } catch (e) {
    await waLog().record({
      provider: 'openwa', kind, outcome: 'failed', attempts: e.attempts || 1,
      errorCode: e.status ? `HTTP_${e.status}` : (e.code || 'ERROR'), error: e.detail || e.message, latencyMs: Date.now() - t0,
    }).catch(() => {});
    return { status: 'failed', reason: e.message || 'فشل الإرسال', target: phone };
  }
}

/**
 * الرسالة الجماعية: الأولى أو التذكير.
 * @returns {{status, reason?, ref?, channel?, session_ref?}}
 */
async function sendBulk({ applicant, campaign, s, kind = 'first', actor }) {
  const e = effective(s);
  if (e.provider === 'chatwoot') {
    const r = await notify().sendApplicantTemplate({
      applicant, tplKey: 'screening', kind: kind === 'first' ? 'screening' : 'screening_reminder',
      vars: { city: campaign.city, ...(campaign.job_title ? { jobTitle: campaign.job_title } : {}) },
      settings: templateSettings(s), actor,
    });
    return { ...r, channel: 'chatwoot', session_ref: String(e.inbox || '') };
  }
  const text = T.render(s, kind === 'first' ? 'first' : 'reminder', {
    name: applicant.full_name, city: campaign.city, job: campaign.job_title, site: campaign.title,
  });
  const r = await openwaText({ phone: applicant.phone, text, session: e.session, kind: `campaign_${kind}` });
  await logApplicant(applicant.id, kind === 'first' ? 'campaign_first' : 'campaign_reminder', r, actor);
  return r;
}

/** آخر رسالة واردة من الرقم على قناة (لنافذة Chatwoot) */
async function lastInbound(phone, channel) {
  try {
    const r = await db.get(
      `SELECT MAX(COALESCE(sent_at, created_at)) AS at FROM wa_inbound
        WHERE phone = ? AND channel = ? AND direction = 'in' AND event = 'message'`, [phone, channel]
    );
    return r?.at ? new Date(r.at).getTime() : 0;
  } catch { return 0; }
}

/**
 * رد داخل المحادثة — على القناة والرقم اللذين ردّ منهما المتقدم.
 * @param {object} cc صف المرشح (channel, session_ref, last_inbound_at)
 */
async function sendReply({ cc, applicant, text, s, kind, actor }) {
  const e = effective(s);
  const channel = cc.channel || e.provider;
  let r;
  if (channel === 'chatwoot') {
    const last = Math.max(cc.last_inbound_at ? new Date(cc.last_inbound_at).getTime() : 0, await lastInbound(applicant.phone, 'chatwoot'));
    if (!last || Date.now() - last > WINDOW_MS) {
      r = { status: 'skipped', reason: 'خارج نافذة الـ 24 ساعة في Chatwoot — لا يُرسل نص حر' };
    } else {
      const t0 = Date.now();
      try {
        const inbox = /^\d+$/.test(String(cc.session_ref || '')) ? Number(cc.session_ref) : e.inbox;
        const out = await chatwoot().sendText({ name: applicant.full_name, phone: applicant.phone, content: text, inbox });
        r = { status: 'sent', ref: `conv:${out.conversationId}`, channel: 'chatwoot', session_ref: String(inbox), target: applicant.phone };
        await waLog().record({ provider: 'chatwoot', kind, outcome: 'sent', ref: r.ref, latencyMs: Date.now() - t0 }).catch(() => {});
      } catch (err) {
        r = { status: 'failed', reason: err.message || 'فشل الإرسال', target: applicant.phone };
        await waLog().record({ provider: 'chatwoot', kind, outcome: 'failed', errorCode: err.code || 'ERROR', error: err.message, latencyMs: Date.now() - t0 }).catch(() => {});
      }
    }
  } else {
    // الرقم الذي ردّ عليه، وإلا جلسة الحملات، وإلا أرقام المتقدمين
    r = await openwaText({ phone: applicant.phone, text, session: cc.session_ref || e.session, kind });
  }
  await logApplicant(applicant.id, kind, r, actor);
  return r;
}

module.exports = { effective, status, templateSettings, sendBulk, sendReply, lastInbound, WINDOW_MS };
