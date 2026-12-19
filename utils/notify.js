/**
 * notify.js
 * إشعار المتقدم بموعد مقابلته — واتساب (Chatwoot أو OpenWA حسب الإعدادات) وبريد (SMTP) معاً.
 *
 * ⚠️ العقد الأهم في هذا الملف: **لا يرمي أبداً**. يُنادى بعد أن يكون اجتماع
 *    Google قد أُنشئ فعلاً، فلا يجوز لفشل رسالة أن يُفشل الجدولة أو يحذف
 *    الاجتماع. كل قناة معزولة عن الأخرى، وكل محاولة تُسجَّل في
 *    interview_messages بحالتها وسبب فشلها — الفشل الصامت هو العدو هنا.
 *
 * القنوات تعمل بالتوازي لا بالتسلسل: زمن الاستجابة = أبطأ قناة، لا مجموعهما.
 */

const db       = require('../database/db');
const mailer   = require('./mailer');
const chatwoot = require('./chatwoot');
const openwa   = require('./openwa');
const waLog    = require('./waLog');
const tplStore = require('./waTplStore');
const waGroup  = require('./waGroup');
const M        = require('./interviewMsg');

const KINDS = ['scheduled', 'rescheduled', 'cancelled'];
const clip = (s, n = 255) => String(s == null ? '' : s).slice(0, n);

// سبب موحّد لتأجيل الإشعار حين يتأخر رابط Meet عند Google — يظهر للموظف في
// شارة القناة نصاً، فيعرف أن الرسالة لم تخرج أصلاً (لا أنها خرجت ناقصة)
const NO_LINK_REASON = 'رابط Meet لم يجهز بعد — يُرسل الإشعار تلقائياً عند وصوله، أو حدّث الرابط ثم أعد الإرسال';

// ─── مزوّد الإرسال ───────────────────────────────────────────────────────────
//  Chatwoot (قوالب معتمدة — الافتراضي) أو OpenWA (رقم واتساب عادي، نص حر).
//  الاختيار من الإعدادات، وكل ما عدا الإرسال نفسه مشترك: القالب واسمه
//  ومتغيّراته، والتسجيل، وفحص التسليم.
const waProvider = (settings) => (settings?.wa_provider === 'openwa' ? 'openwa' : 'chatwoot');

/** هل مزوّد الإرسال المختار مهيأ؟ — يحل محل chatwoot.isConfigured() في المسارات */
function waReady(settings) {
  return waProvider(settings) === 'openwa' ? openwa.isConfigured() : chatwoot.isConfigured();
}

function waNotReadyReason(settings) {
  return waProvider(settings) === 'openwa' ? 'تكامل OpenWA غير مهيأ' : 'تكامل Chatwoot غير مهيأ';
}

// ─── قراءة إعداد القالب لنوع إشعار معيّن ─────────────────────────────────────
function templateFor(settings, kind) {
  return {
    // الاسم من الإعدادات، أو الافتراضي مع OpenWA (utils/waTemplates.js → nameFor)
    name:     require('./waTemplates').nameFor(settings, kind),
    language: String(settings[`wa_tpl_${kind}_lang`] || 'ar').trim(),
    category: String(settings[`wa_tpl_${kind}_cat`]  || 'UTILITY').trim(),
    vars:     String(settings[`wa_tpl_${kind}_vars`] || '').trim(),
    shape:    settings.wa_params_shape === 'structured' ? 'structured' : 'numbered',
    // قناة الإرسال جزء من إعداد القالب: القراءة والتحقق والإرسال من صندوق واحد
    inbox:    chatwoot.inboxFor(settings),
  };
}

// خيارات بناء النص — مشتركة بين القناتين حتى لا يذكر البريد وظيفة والواتساب أخرى.
// المسمّى المثبَّت على المقابلة يغلب دائماً: إعادة الإرسال بعد أسابيع يجب أن
// ترسل نفس النص الذي وافق عليه الموظف وقت الجدولة، لا اشتقاقاً جديداً.
function msgOpts(interview, settings) {
  return {
    companyName: settings.company_name,
    reason: interview.reason,
    jobTitle: interview.jobTitle || '',
    settings,
  };
}

/**
 * القالب المعتمد بالاسم — من Chatwoot أو من النسخة المحفوظة عندنا (utils/waTplStore.js).
 *
 * OpenWA يقرأ المحفوظ أولاً: لا يحتاج Chatwoot قائماً ولا ينتظره، والنص هو نفسه.
 * Chatwoot يقرأ الحي أولاً (هو مرسِل القالب، والحي أحدث)، وكل قراءة حيّة ناجحة
 * تُحدّث المحفوظ — فيبقى المحفوظ مطابقاً ما دام Chatwoot يعمل أحياناً.
 *
 * @returns {Promise<{found:object|null|undefined, names?:string[]}>}
 *          found = القالب | null (Chatwoot يعمل والاسم غير موجود) | undefined (لا مصدر متاح)
 */
async function lookupTemplate(tpl, provider) {
  if (provider === 'openwa') {
    const stored = await tplStore.find(tpl.name, tpl.language);
    if (stored) return { found: stored };
  }
  try {
    const found = await chatwoot.findTemplate(tpl.name, tpl.language, { inbox: tpl.inbox });
    if (found) {
      await tplStore.save([found], tpl.inbox);
      return { found };
    }
    // ذكر الأسماء الموجودة يحوّل الخطأ من لغز إلى خطوة واحدة: انسخ الاسم الصحيح
    return { found: null, names: await chatwoot.templateNames({ inbox: tpl.inbox }) };
  } catch (e) {
    console.error('[Notify] template lookup:', e.message);
    if (provider === 'openwa') return { found: undefined };   // المحفوظ جُرّب أعلاه
    const stored = await tplStore.find(tpl.name, tpl.language);
    return { found: stored || undefined };
  }
}

/**
 * يبني نص الرسالة من القالب المعتمد نفسه، ويتحقق من عدد المتغيّرات قبل الإرسال.
 *
 * لماذا من القالب لا من نص مكتوب عندنا؟ لأن أي نسخة يدوية تتقادم لحظة
 * تعديل القالب في ميتا، فيقرأ الموظف نصاً ويصل المتقدم نصٌ آخر. وكذلك
 * يمنع الخطأ #132000 قبل وقوعه بدل تفسير رسالة غامضة بعده.
 *
 * لا يرمي: تعذّر كل المصادر يُرجع { ok:true } بالنص الاحتياطي، فانقطاع مؤقت
 * لا يمنع محاولة الإرسال.
 *
 * full = القالب كاملاً بعنوانه وتذييله — لمزوّد النص الحر (OpenWA) حيث هذا
 *        النص هو ما يصل المتقدم فعلاً لا ما يراه الوكيل فقط.
 *
 * @returns {{ok:boolean, reason?:string, content?:string}}
 */
async function resolveTemplateBody(tpl, params, fallbackText, { full = false, provider = 'chatwoot' } = {}) {
  const { found, names = [] } = await lookupTemplate(tpl, provider);
  if (found === undefined) {
    console.error(`[Notify] template «${tpl.name}» unavailable (no Chatwoot, no stored copy) — fallback text`);
    return { ok: true, content: fallbackText };
  }
  if (!found) {
    const hint = names.length ? ` — الموجود لديك: ${names.slice(0, 6).join('، ')}` : '';
    return {
      ok: false,
      reason: `القالب «${tpl.name}» غير موجود في قوالب قناة الإرسال المختارة${hint}`,
    };
  }
  const need = chatwoot.templateVarCount(found);
  const have = Object.keys(params || {}).length;
  if (need !== have) {
    return {
      ok: false,
      reason: `عدد المتغيّرات لا يطابق القالب: يحتاج ${need} ونرسل ${have} — صحّح «ترتيب المتغيّرات» في الإعدادات`,
    };
  }
  return { ok: true, content: (full ? chatwoot.renderFullText : chatwoot.renderTemplate)(found, params) };
}

/**
 * يحسم نص القالب ثم يرسله عبر مزوّد الإرسال المختار.
 *
 * OpenWA بلا قوالب: يصل المتقدم نص القالب المعتمد نفسه — من النسخة المحفوظة
 * عندنا أو من Chatwoot — معبّأً، فلا تتغيّر الرسالة بتغيّر المزوّد. والتعبئة فيه بالترقيم دائماً —
 * «بنية المكوّنات» شكلٌ يخص Chatwoot وحده.
 *
 * يرمي عند فشل الإرسال نفسه (كما يرمي chatwoot.sendTemplate)، ويُرجع
 * { skipped } حين يُمنع قبل الإرسال.
 *
 * كل عملية إرسال — ناجحة أو فاشلة — تُكتب في سجل الاستقرار (utils/waLog.js).
 * المتخطّاة قبل الإرسال لا تُكتب: سببها إعداد عندنا لا تعثّر المزوّد.
 *
 * @returns {Promise<{skipped?:string, ref?:string, track?:object}>}
 *          track = ما يحتاجه فحص التسليم المؤجَّل (watchDelivery)
 */
async function sendTemplateVia({ recipient, tpl, vars, fallback, settings, kind }) {
  const provider = waProvider(settings);
  const viaOpenwa = provider === 'openwa';
  const params = M.buildProcessedParams(vars, tpl.vars, viaOpenwa ? 'numbered' : tpl.shape);

  const body = await resolveTemplateBody(tpl, params, fallback, { full: viaOpenwa, provider });
  if (!body.ok) return { skipped: body.reason };

  const t0 = Date.now();
  try {
    let ref, track;
    if (viaOpenwa) {
      // رقم التوظيف أولاً، فإن انفصل أو حُظر يرسل الرقم الاحتياطي (openwa.applicantSessions)
      track = await openwa.sendApplicant({ phone: recipient.phone, text: body.content });
      ref = `owa:${track.messageId}`;
    } else {
      track = await chatwoot.sendTemplate({
        name: recipient.full_name, phone: recipient.phone, content: body.content,
        inbox: tpl.inbox,
        template: {
          name: tpl.name, language: tpl.language, category: tpl.category,
          processed_params: params,
        },
      });
      ref = track.conversationId ? `conv:${track.conversationId}` : '';
    }
    // نجاح بعد إعادة: يُكتب معه خطأ المحاولة التي تجاوزها — هو ما يُراجَع
    track.logId = await waLog.record({
      provider, kind, outcome: 'sent', attempts: track.attempts || 1, ref,
      errorCode: track.lastError?.code, error: track.lastError?.detail, latencyMs: Date.now() - t0,
    });
    return { ref, track };
  } catch (e) {
    await waLog.record({
      provider, kind, outcome: 'failed', attempts: e.attempts || 1,
      errorCode: e.status ? `HTTP_${e.status}` : (e.code || 'ERROR'),
      error: e.detail || e.message, latencyMs: Date.now() - t0,
    });
    throw e;
  }
}

// حالة رسالة أُرسلت — من المزوّد الذي أرسلها، لا من المختار الآن: تبديل
// المزوّد خلال مهلة الفحص يجب ألّا يسأل Chatwoot عن رسالة خرجت من OpenWA.
const trackStatus = (sent) => (sent?.provider === 'openwa' ? openwa.messageStatus(sent) : chatwoot.messageStatus(sent));

// ─── فحص التسليم بعد الإرسال ─────────────────────────────────────────────────
//  Chatwoot يقبل الطلب ثم يأتي رفض المزوّد أو ميتا بعد 10–15 ثانية (قالب
//  مرفوض، مشكلة دفع، تجاوز الحد اليومي). بلا هذا الفحص يبقى السجل «أُرسل»
//  لرسالة لم تصل — وهو بالضبط الفشل الصامت الذي يمنعه هذا الملف.
//
//  مؤجَّل لا داخل الطلب: انتظار 15 ثانية عند كل جدولة يُعطّل الموظف من أجل
//  حالة نادرة. الفحص الثاني لمن بقيت «sent» بلا حسم في الأول.
//  أفضل جهد: إعادة تشغيل الخادم خلال المهلة تُسقط الفحص، والحالة تبقى «أُرسل».
const CHECK_AT_MS = [20000, 90000];
const LATE_FAIL = (reason) => clip(`رُفضت بعد الإرسال: ${reason || 'بلا سبب من المزوّد'}`);

/** @param {object} sent track من sendTemplateVia — @param {(reason:string)=>Promise} onFailed */
function watchDelivery(sent, onFailed, attempt = 0) {
  if (!sent?.conversationId && !sent?.messageId) return;
  const wait = CHECK_AT_MS[attempt] - (attempt ? CHECK_AT_MS[attempt - 1] : 0);
  const timer = setTimeout(async () => {
    try {
      const st = await trackStatus(sent);
      await waLog.markDelivery(sent.logId, st?.status);
      if (st?.status === 'failed') {
        console.error(`[Notify] whatsapp rejected after send — ${sent.provider === 'openwa' ? `owa ${sent.messageId}` : `conv ${sent.conversationId}`}: ${st.error}`);
        await onFailed(LATE_FAIL(st.error));
      } else if (!['delivered', 'read'].includes(st?.status) && attempt + 1 < CHECK_AT_MS.length) {
        watchDelivery(sent, onFailed, attempt + 1);
      }
    } catch (e) {
      console.error('[Notify] delivery check:', e.message);
    }
  }, wait);
  timer.unref();
}

/**
 * ينتظر الحالة الفعلية داخل الطلب — لزر «إرسال اختبار» وحده، حيث الانتظار
 * هو المطلوب: المدير يسأل «هل تصل؟» لا «هل قُبل الطلب؟».
 * @returns {{status:string, error:string}|null} آخر حالة شوهدت
 */
async function confirmDelivery(sent, { timeoutMs = 18000, everyMs = 2500 } = {}) {
  let last = null;
  for (let waited = 0; waited < timeoutMs; waited += everyMs) {
    await new Promise(r => setTimeout(r, everyMs));
    try {
      last = await trackStatus(sent) || last;
    } catch (e) {
      console.error('[Notify] delivery confirm:', e.message);
    }
    if (['failed', 'delivered', 'read'].includes(last?.status)) break;
  }
  await waLog.markDelivery(sent?.logId, last?.status);
  return last;
}

/** @returns {number|null} رقم صف السجل — يحتاجه الفحص المؤجَّل ليقلب الحالة */
async function log({ interviewId, applicantId, channel, kind, status, target, ref, error, actor }) {
  try {
    const r = await db.run(
      `INSERT INTO interview_messages
         (interview_id, applicant_id, channel, kind, status, target, provider_ref, error, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [interviewId, applicantId, channel, kind, status,
       clip(target, 160), clip(ref, 120), clip(error), clip(actor, 100)]
    );
    return r.insertId || null;
  } catch (e) {
    // السجل نفسه فشل — نطبع ولا نُفشل الإرسال الذي نجح
    console.error('[Notify] log:', e.message);
    return null;
  }
}

// ─── قناة واتساب ─────────────────────────────────────────────────────────────
async function sendWhatsApp({ applicant, interview, kind, settings, actor }) {
  const out = { channel: 'whatsapp', status: 'skipped', reason: '' };

  if (settings.notify_whatsapp_enabled !== 'true') { out.reason = 'قناة واتساب مُطفأة من الإعدادات'; return out; }
  if (!waReady(settings))                          { out.reason = waNotReadyReason(settings); return out; }

  const phone = chatwoot.toE164(applicant.phone);
  if (!phone) { out.reason = 'لا يوجد رقم جوال صالح'; return out; }

  const tpl = templateFor(settings, kind);
  if (!tpl.name) { out.reason = `لم يُحدَّد قالب واتساب لإشعار «${kind}»`; return out; }

  const opts   = msgOpts(interview, settings);
  const vars   = M.messageVars(applicant, interview, opts);

  // قالب يطلب الرابط والرابط غائب: لا نرسل. البديل — شرطة «—» مكان المتغيّر
  // الفارغ (واتساب يرفض الفارغ) — وصل متقدماً فعلاً فسأل «وين الرابط؟».
  // رسالة لا تخرج يراها الموظف في الشارة ويعيدها؛ الناقصة لا يراها إلا المتقدم.
  const needed = tpl.vars.split(',').map(x => x.trim()).filter(Boolean);
  if (needed.includes('link') && !vars.link) { out.reason = NO_LINK_REASON; return out; }

  const fallback = (M.WA_TEXT[kind] || M.buildWhatsAppText)(applicant, interview, opts);

  try {
    const r = await sendTemplateVia({ recipient: applicant, tpl, vars, fallback, settings, kind });
    if (r.skipped) { out.reason = r.skipped; return out; }
    out.status = 'sent';
    out.ref = r.ref;
    out.target = phone;
    out.track = r.track;           // للفحص المؤجَّل — يُنزع قبل إعادة النتيجة للواجهة
    console.log(`[Notify] whatsapp sent — interview #${interview.id}, ${r.ref}`);
    await mirrorToGroup({ applicant, interview, kind, vars, actor });
  } catch (e) {
    out.status = 'failed';
    out.target = phone;
    out.reason = e.message || 'خطأ غير معروف';
    console.error(`[Notify] whatsapp FAILED — interview #${interview.id}: ${out.reason}`);
  }
  return out;
}

// ─── مرآة المجموعة الداخلية ──────────────────────────────────────────────────
/**
 * نسخة من الموعد إلى مجموعة واتساب داخلية عبر WaAPI — بعد نجاح قالب المتقدم
 * وحده: المجموعة تعكس ما وصل المتقدم فعلاً لا ما نويناه.
 *
 * عمداً خارج كائن delivery: هذه رسالة داخلية، وظهورها كـ«قناة فاشلة» في بطاقة
 * المتقدم يدفع الموظف لإعادة إرسال قالب وصل أصلاً. تُسجَّل في
 * interview_messages بقناة wa_group فيبقى الأثر بلا ضجيج في الواجهة.
 *
 * لا يرمي — الاستدعاء داخل try الخاص بإرسال واتساب، فأي تسرّب خطأ هنا كان
 * سيقلب حالة قناة نجحت إلى failed.
 */
async function mirrorToGroup({ applicant, interview, kind, vars, actor }) {
  try {
    if (!waGroup.isConfigured()) return;
    const results = await waGroup.notifyGroup({
      vars, phone: applicant.phone, interview, kind, actor,
    });
    for (const r of results) {
      await log({
        interviewId: interview.id, applicantId: applicant.id, channel: 'wa_group', kind,
        status: r.status, target: r.chatId, ref: r.ref, error: r.reason, actor,
      });
    }
  } catch (e) {
    console.error('[Notify] wa group mirror:', e.message);
  }
}

// ─── قناة البريد ─────────────────────────────────────────────────────────────
async function sendEmail({ applicant, interview, kind, settings, actor }) {
  const out = { channel: 'email', status: 'skipped', reason: '' };

  if (settings.notify_email_enabled !== 'true') { out.reason = 'قناة البريد مُطفأة من الإعدادات'; return out; }
  if (!mailer.isConfigured())                   { out.reason = 'إعدادات SMTP غير مكتملة'; return out; }

  const to = String(applicant.email || '').trim();
  if (!M.isEmail(to)) { out.reason = 'لا يوجد بريد إلكتروني للمتقدم'; return out; }

  // دعوة بلا زر انضمام تُربك المتقدم كما تربكه رسالة واتساب بلا رابط — تُؤجَّل
  // معها حتى يصل الرابط، فتخرج القناتان معاً برسالة مكتملة
  if (kind === 'scheduled' && !String(interview.meetLink || '').trim()) { out.reason = NO_LINK_REASON; return out; }

  const opts = { ...msgOpts(interview, settings), kind };
  try {
    const r = await mailer.sendMail({
      to,
      subject: M.buildEmailSubject(applicant, interview, opts),
      html:    M.buildEmailHtml(applicant, interview, opts),
      text:    M.buildEmailText(applicant, interview, opts),
    });
    out.status = 'sent';
    out.ref = r.messageId || '';
    out.target = to;
    console.log(`[Notify] email sent — interview #${interview.id} → ${to}`);
  } catch (e) {
    out.status = 'failed';
    out.target = to;
    out.reason = e.message || 'خطأ غير معروف';
    console.error(`[Notify] email FAILED — interview #${interview.id}: ${out.reason}`);
  }
  return out;
}

const SENDERS = { whatsapp: sendWhatsApp, email: sendEmail };

/**
 * يُرسل الإشعار على القنوات المطلوبة ويسجّل كل محاولة.
 * لا يرمي — يُرجع دائماً { whatsapp:{...}, email:{...} }.
 *
 * @param {object}   a
 * @param {object}   a.applicant   { id, full_name, phone, email }
 * @param {object}   a.interview   { id, startMs, durationMin, meetLink, interviewers, reason? }
 * @param {string}   a.kind        scheduled | rescheduled | cancelled
 * @param {object}   a.settings    ناتج db.getSettings()
 * @param {string}   [a.actor]     اسم الموظف — للسجل
 * @param {string[]} [a.channels]  الافتراضي: القناتان
 */
async function notifyInterview({ applicant, interview, kind, settings, actor, channels }) {
  const result = {};
  try {
    if (!KINDS.includes(kind)) kind = 'scheduled';
    const list = (Array.isArray(channels) && channels.length ? channels : ['whatsapp', 'email'])
      .filter(ch => SENDERS[ch]);

    const settled = await Promise.allSettled(
      list.map(ch => SENDERS[ch]({ applicant, interview, kind, settings, actor }))
    );

    for (let i = 0; i < list.length; i++) {
      const ch = list[i];
      const { track, ...r } = settled[i].status === 'fulfilled'
        ? settled[i].value
        : { channel: ch, status: 'failed', reason: settled[i].reason?.message || 'خطأ غير متوقع' };
      result[ch] = r;

      const rowId = await log({
        interviewId: interview.id, applicantId: applicant.id, channel: ch, kind,
        status: r.status, target: r.target, ref: r.ref, error: r.reason, actor,
      });

      // الصف نفسه يُقلب إلى «فشل»: شارة القناة في بطاقة المقابلة تقرأ آخر صف،
      // فيرى الموظف السبب وزر «إعادة الإرسال» دون أي واجهة جديدة
      if (track && rowId) {
        watchDelivery(track, (reason) => db.run(
          "UPDATE interview_messages SET status = 'failed', error = ? WHERE id = ? AND status = 'sent'",
          [reason, rowId]
        ));
      }
    }
  } catch (e) {
    console.error('[Notify] orchestrator:', e.message);   // الحزام الأخير — لا يخرج خطأ من هنا
  }
  return result;
}

// ─── قوالب واتساب غير المرتبطة بمقابلة ───────────────────────────────────────
/**
 * إرسال قالب معتمد لمتقدم مباشرة (طلب استكمال بيانات …) وتسجيله في
 * applicant_messages. لا يرمي — يُعيد { status, reason } دائماً.
 *
 * ⚠️ لا يفحص notify_whatsapp_enabled عمداً: ذاك المفتاح يحكم الإشعار
 *    التلقائي عند الجدولة، بينما هذا فعل يدوي صريح من الموظف بضغطة زر.
 *
 * @param {object} a
 * @param {object} a.applicant  { id, full_name, phone, region, landing_page }
 * @param {string} a.tplKey     مفتاح إعدادات القالب (مثل 'screening')
 * @param {string} a.kind       اسم النوع في السجل (مثل 'screening')
 * @param {object} [a.vars]     تجاوزات المتغيّرات { jobTitle, region, city }
 */
/**
 * الإرسال نفسه — بلا أي تسجيل. مشترك بين قوالب المتقدمين (sendApplicantTemplate)
 * وقوالب من ليس متقدماً بعد (التوصيات — routes/leads.js): المستلم اسم وجوال،
 * والقالب من الإعدادات، والمتغيّرات من messageVars. لا يرمي: كل مسار يعود بحالة.
 *
 * @param {object} a.recipient  { id?, full_name, phone, region?, landing_page? }
 * @returns {Promise<{status:'sent'|'skipped'|'failed', reason:string, target?:string, ref?:string, vars?:object, track?:object}>}
 */
async function deliverTemplate({ recipient, tplKey, kind, vars = {}, settings }) {
  const who = recipient?.id ? `applicant #${recipient.id}` : String(recipient?.phone || '');
  const out = { status: 'skipped', reason: '' };
  try {
    if (!waReady(settings)) { out.reason = waNotReadyReason(settings); return out; }

    const phone = chatwoot.toE164(recipient.phone);
    if (!phone) { out.reason = 'لا يوجد رقم جوال صالح'; return out; }
    out.target = phone;

    const tpl = templateFor(settings, tplKey);
    if (!tpl.name) { out.reason = 'لم يُحدَّد اسم القالب في الإعدادات'; return out; }

    const opts = { companyName: settings.company_name, settings, ...vars };
    const v = M.messageVars(recipient, null, opts);

    // متغيّر فارغ يرفضه واتساب — نوقف قبل الإرسال برسالة مفهومة بدل خطأ Meta الغامض
    const needed = String(tpl.vars || '').split(',').map(x => x.trim()).filter(Boolean);
    const empty = needed.filter(k => !String(v[k] ?? '').trim());
    if (empty.length) {
      out.reason = `متغيّرات ناقصة: ${empty.map(k => M.VAR_LABELS[k] || k).join('، ')}`;
      return out;
    }

    const fallback = (M.WA_TEXT[kind] || M.buildScreeningText)(recipient, null, opts);

    const r = await sendTemplateVia({ recipient, tpl, vars: v, fallback, settings, kind });
    if (r.skipped) { out.reason = r.skipped; return out; }
    out.status = 'sent';
    out.ref = r.ref;
    out.vars = v;
    out.track = r.track;
    console.log(`[Notify] ${kind} sent — ${who}, ${r.ref}`);
  } catch (e) {
    out.status = 'failed';
    out.reason = e.message || 'خطأ غير معروف';
    console.error(`[Notify] ${kind} FAILED — ${who}: ${out.reason}`);
  }
  return out;
}

async function sendApplicantTemplate({ applicant, tplKey, kind, vars = {}, settings, actor }) {
  // الإرسال في دالة مستقلة ليصل كل مسار — بما فيه الخروج المبكر — إلى التسجيل
  // أدناه: المحاولات المتخطّاة تُسجَّل كالفاشلة، لا تختفي.
  const out = await deliverTemplate({ recipient: applicant, tplKey, kind, vars, settings });

  const { track, ...result } = out;
  let rowId = null;
  try {
    const ins = await db.run(
      `INSERT INTO applicant_messages
         (applicant_id, channel, kind, status, target, provider_ref, error, created_by)
       VALUES (?, 'whatsapp', ?, ?, ?, ?, ?, ?)`,
      [applicant.id, kind, result.status, clip(result.target, 160), clip(result.ref, 120),
       clip(result.reason), clip(actor, 100)]
    );
    rowId = ins.insertId || null;
  } catch (e) { console.error('[Notify] applicant log:', e.message); }

  // الرفض المتأخر يُكتب ملاحظةً في ملف المتقدم: المُرسِل سجّل «أُرسلت عبر واتساب»
  // في التايملاين لحظة الإرسال، وهذه القوالب بلا شارة حالة — فالملاحظة هي
  // المكان الوحيد الذي يراه الموظف.
  if (track) {
    const label = require('./waTemplates').get(tplKey)?.noteLabel || kind;
    watchDelivery(track, async (reason) => {
      if (rowId) {
        await db.run(
          "UPDATE applicant_messages SET status = 'failed', error = ? WHERE id = ? AND status = 'sent'",
          [reason, rowId]
        );
      }
      await db.run(
        'INSERT INTO applicant_notes (applicant_id, content, type, user_name) VALUES (?, ?, ?, ?)',
        [applicant.id, `⚠️ لم تصل رسالة واتساب «${label}» — ${reason}`, 'follow_up', 'النظام']
      );
    });
  }

  return result;
}

/**
 * آخر حالة لكل قناة في مقابلة — لعرض شارات «أُرسل / فشل» في بطاقة المتقدم.
 * لا يرمي: أي خطأ يُرجع كائناً فارغاً فتختفي الشارات وحدها.
 */
async function deliveryFor(interviewId) {
  try {
    const rows = await db.all(
      `SELECT m.channel, m.kind, m.status, m.target, m.error, m.created_at
         FROM interview_messages m
         JOIN (SELECT channel, MAX(id) AS id FROM interview_messages
                WHERE interview_id = ? GROUP BY channel) last
           ON last.id = m.id`,
      [interviewId]
    );
    return Object.fromEntries(rows.map(r => [r.channel, r]));
  } catch (e) {
    console.error('[Notify] deliveryFor:', e.message);
    return {};
  }
}

module.exports = {
  notifyInterview, sendApplicantTemplate, deliverTemplate, watchDelivery, deliveryFor, templateFor, confirmDelivery,
  sendTemplateVia, lookupTemplate, waProvider, waReady, waNotReadyReason,
  KINDS, NO_LINK_REASON,
};
