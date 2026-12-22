/**
 * ai.js — فهم الرد الحر بنموذج لغوي (Gemini افتراضياً، بنفس مفتاح قراءة المستندات).
 *
 * يُستدعى فقط حين تعجز القواعد الثابتة (الأزرار، 1/2، نعم/لا) عن فهم الرد، وفقط إن
 * فُعّل campaign_ai_enabled. النموذج يصنّف ولا يكتب: يعيد نية من قائمة مغلقة،
 * والمحرّك يختار الإجراء والنص المعتمد. ولا يرى الاسم ولا الهوية ولا الجوال.
 *
 * ⚠️ لا يرمي: أي فشل (مفتاح، مهلة، JSON) = { intent: 'unclear' } فيُحوَّل لموظف.
 */

const db = require('../../database/db');
const S = require('./settings');

const INTENTS = ['interested', 'not_interested', 'question', 'condition', 'slot_choice', 'reschedule', 'stop', 'unclear'];
const TOPICS = ['salary', 'hours', 'days_off', 'location', 'other'];
const TIMEOUT_MS = 12000;

const STAGE = {
  contacted: 'سألناه: هل أنت جاهز لشاغر حارس أمن قريب منك؟ (1 نعم، 2 لا)',
  slots_offered: 'عرضنا عليه مواعيد مقابلة مرقّمة وطلبنا رقم الموعد',
};

function buildPrompt({ state, text, slotCount }) {
  return [
    'أنت مصنّف ردود لفريق توظيف حراس أمن في السعودية. أعد JSON فقط بلا شرح.',
    '',
    `آخر ما أرسلناه للمتقدم: ${STAGE[state] || STAGE.contacted}`,
    slotCount ? `عدد المواعيد المعروضة: ${slotCount}` : '',
    `رد المتقدم: «${String(text || '').slice(0, 600)}»`,
    '',
    'الصيغة: {"intent": "...", "topic": "...", "slot": null, "confidence": 0.0}',
    `intent واحدة من: ${INTENTS.join(', ')}`,
    '- interested: يقبل أو مهتم دون شرط · not_interested: يعتذر أو توظف أو لا يرغب',
    '- question: يسأل عن تفصيل (الراتب، الدوام، الإجازات، مكان الموقع) دون أن يقرر',
    '- condition: مهتم لكن بشرط يخالف ما عُرض (دوام آخر، مدينة أخرى، راتب أعلى)',
    '- slot_choice: اختار موعداً معروضاً — ضع رقمه (يبدأ من 1) في slot',
    '- reschedule: المواعيد المعروضة لا تناسبه · stop: يطلب ألا نراسله مجدداً',
    '- unclear: أي شيء آخر',
    `topic للسؤال وحده، واحدة من: ${TOPICS.join(', ')} — وإلا null`,
    'confidence بين 0 و1: مدى تأكدك.',
  ].filter(Boolean).join('\n');
}

async function usedToday() {
  const r = await db.get("SELECT COUNT(*) AS c FROM campaign_events WHERE type = 'ai' AND created_at > NOW() - INTERVAL 24 HOUR");
  return Number(r?.c || 0);
}

/**
 * @returns {Promise<{intent:string, topic:?string, slot:?number, confidence:number, error?:string}>}
 */
async function classify({ state, text, slotCount = 0 }) {
  const none = (error) => ({ intent: 'unclear', topic: null, slot: null, confidence: 0, error });
  try {
    const s = await S.get();
    if (!S.on(s, 'campaign_ai_enabled')) return none('disabled');
    const ai = require('../../utils/aiExtract');
    if (!ai.isConfigured()) return none('no_key');
    if (await usedToday() >= S.int(s, 'campaign_ai_daily_cap', 1, 10000)) return none('daily_cap');

    const out = await Promise.race([
      ai.generateJson(buildPrompt({ state, text, slotCount })),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), TIMEOUT_MS)),
    ]);
    if (!out || typeof out !== 'object') return none('bad_json');
    const intent = INTENTS.includes(out.intent) ? out.intent : 'unclear';
    const topic = TOPICS.includes(out.topic) ? out.topic : null;
    const slot = Number.isInteger(Number(out.slot)) && Number(out.slot) >= 1 && Number(out.slot) <= Math.max(1, slotCount) ? Number(out.slot) : null;
    const confidence = Math.max(0, Math.min(1, Number(out.confidence) || 0));
    return { intent, topic, slot, confidence };
  } catch (e) {
    console.error('[Staffing] ai:', e.message);
    return none(String(e.message).slice(0, 80));
  }
}

module.exports = { classify, INTENTS, TOPICS, _internal: { buildPrompt } };
