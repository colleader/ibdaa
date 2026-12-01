/* التحقق الذكي من صور الطالبات — يعمل داخل متصفح المسؤولة فقط، مجاناً.
 * - نموذج الترجمة: Helsinki-NLP opus-mt-ar-en (ترخيص CC-BY 4.0) لترجمة وصف المسابقة العربي.
 * - نموذج الصور: OpenAI CLIP ViT-B/32 (ترخيص MIT) لمقارنة الصورة بوصف المسابقة.
 * - المكتبة: Transformers.js (Apache-2.0). تُنزَّل النماذج مرة واحدة وتُحفظ في المتصفح.
 * الصور لا تُرسل لأي خدمة: تُقرأ من التخزين الخاص وتُحلَّل على جهاز المسؤولة.
 * النتيجة اقتراح فقط — لا شيء يُنشر تلقائياً.
 */
(function () {
  'use strict';
  const LIB = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.7.2';
  const TR_MODEL = 'Xenova/opus-mt-ar-en';
  const CLIP_MODEL = 'Xenova/clip-vit-base-patch32';
  const REL = 0.70;   // فوقها: مرتبطة
  const UNREL = 0.25; // تحتها: غير مرتبطة — وما بينهما: غير متأكد

  // موضوعات عامة للمقارنة؛ يُستبعد الموضوع إن كان وصف المسابقة نفسه عنه
  const W = (s) => new RegExp('\\b(' + s + ')', 'i');
  const GENERIC = [
    ['a photo of a car or vehicle', W('cars?|vehicles?|traffic')],
    ['a photo of a pet animal', W('animals?|pets?\\b|cats?\\b|dogs?|birds?|zoo')],
    ['a photo of food or a meal', W('food|cook|meals?|kitchen|nutrition')],
    ['a selfie photo of a person', W('selfie|portrait')],
    ['a landscape photo of nature, sky or sea', W('nature|landscape|environment|seas?\\b|sky')],
    ['a screenshot of a phone chat', W('chat|messages?')],
    ['a funny meme', W('memes?|humou?r')],
    ['a photo of a sports game or stadium', W('sports?|football|athlet|olymp')],
    ['a cartoon character', W('cartoons?|animat|drawings?|arts?\\b|artistic|paint')],
    ['a video game screenshot', W('video games?|gaming|programming|computers?')],
    ['a photo of a building or street', W('buildings?|architect|city|street|heritage')],
    ['a photo of clothes or fashion', W('cloth|fashion|dress|costume')],
    ['a photo of toys', W('toys?')],
    ['a photo of flowers or plants', W('plants?|flowers?|garden|agricult|trees?')],
    ['a blurry dark photo', /$^/],
    ['a photo of a room or furniture', W('rooms?|furniture|decor')],
  ];

  // ---------- أدوات نصية ----------
  const AR = 'ء-ي';
  function norm(s) {
    return String(s || '')
      .replace(/[ً-ْـ]/g, '') // التشكيل والتطويل
      .replace(new RegExp(`(^|[^${AR}])(ال|وال|بال)?قران(?=$|[^${AR}])`, 'g'), (m, a, b) => a + (b || '') + 'قرآن')
      .replace(/\s+/g, ' ').trim();
  }
  const sentences = (s) => norm(s).split(/[.،!؟\n]+/).map((x) => x.trim()).filter((x) => x.length > 8);
  function hashStr(s) { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0; return h.toString(36); }
  const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };

  // ---------- تحميل النماذج (مرة واحدة لكل جلسة) ----------
  let T = null, tok = null;
  const progressOf = (label, cb) => (p) => {
    if (cb && p.status === 'progress' && p.total) cb(`${label}: ${Math.round((p.loaded / p.total) * 100)}%`);
  };
  async function lib() {
    if (!T) { T = await import(LIB); T.env.allowLocalModels = false; }
    return T;
  }
  async function tokenizer() { if (!tok) tok = await (await lib()).AutoTokenizer.from_pretrained(CLIP_MODEL); return tok; }

  // تنظيف مخرجات المترجم (أحياناً يكرر مقاطع في آخر الجملة)
  function inVocab(w) { const v = tok.model.tokens_to_ids || tok.model.vocab; const k = w.toLowerCase() + '</w>'; return v instanceof Map ? v.has(k) : k in v; }
  function fixWord(w) {
    const m = w.match(/^([A-Za-z]+?)([a-z]{2,3})\2/); if (!m) return w;
    const base = w.replace(/[^A-Za-z]/g, '');
    for (let n = base.length; n >= 4; n--) if (inVocab(base.slice(0, n))) return base.slice(0, n);
    return m[1];
  }
  function cleanOut(s) {
    s = s.replace(/\.{2,}/g, '.');
    const m = s.match(/^(.{8,}?)[.!?:"(]/); if (m) s = m[1];
    return s.split(/\s+/).map(fixWord).join(' ').replace(/[,;\s]+$/, '').trim();
  }

  // الترجمة مع حفظ النتائج في المتصفح حتى لا تُعاد
  async function translateAll(texts, onProgress) {
    const key = (t) => 'ibdaa-ai-tr:' + hashStr(t);
    const out = {}; const need = [];
    for (const t of texts) { let c = null; try { c = localStorage.getItem(key(t)); } catch {} if (c != null) out[t] = c; else need.push(t); }
    if (need.length) {
      const L = await lib(); await tokenizer();
      const tr = await L.pipeline('translation', TR_MODEL, { dtype: 'q8', progress_callback: progressOf('تنزيل نموذج الترجمة (مرة واحدة)', onProgress) });
      onProgress && onProgress('ترجمة وصف المسابقة…');
      try {
        for (const t of need) {
          const r = await tr(t.split(' ').slice(0, 30).join(' '), { max_new_tokens: 60 });
          const en = cleanOut(r[0].translation_text);
          out[t] = en; try { localStorage.setItem(key(t), en); } catch {}
        }
      } finally { try { await tr.dispose(); } catch {} } // تحرير الذاكرة قبل نموذج الصور
    }
    return out;
  }

  // ---------- ملف المقارنة لكل هدف (مسابقة أو عنوان العمل) ----------
  const profiles = new Map();
  let textModel = null, visionModel = null, processor = null;
  async function clipText(onProgress) {
    if (!textModel) { const L = await lib(); textModel = await L.CLIPTextModelWithProjection.from_pretrained(CLIP_MODEL, { dtype: 'q8', progress_callback: progressOf('تنزيل نموذج فهم النص (مرة واحدة)', onProgress) }); }
    return textModel;
  }
  async function clipVision(onProgress) {
    if (!visionModel) {
      const L = await lib();
      processor = await L.AutoProcessor.from_pretrained(CLIP_MODEL);
      visionModel = await L.CLIPVisionModelWithProjection.from_pretrained(CLIP_MODEL, { dtype: 'q8', progress_callback: progressOf('تنزيل نموذج فهم الصور (مرة واحدة)', onProgress) });
    }
    return visionModel;
  }
  async function embedTexts(arr, onProgress) {
    const m = await clipText(onProgress); const t = await tokenizer();
    const { text_embeds } = await m(t(arr, { padding: true, truncation: true }));
    return text_embeds.normalize(2, -1).tolist();
  }

  async function buildProfile(target, others, onProgress) {
    const id = hashStr(JSON.stringify([target.title, target.summary, (others || []).map((o) => o.title)]));
    if (profiles.has(id)) return profiles.get(id);
    const own = [norm(target.title), ...sentences(target.summary).slice(0, 2)].filter(Boolean);
    const oth = (others || []).slice(0, 8).map((o) => norm(o.title)).filter(Boolean);
    const tr = await translateAll([...own, ...oth], onProgress);
    const en = own.map((t) => tr[t]).filter((s) => s && s.length > 3);
    if (!en.length) throw new Error('تعذّرت ترجمة وصف المسابقة');
    const all = en.join(' ');
    const prompts = [`a photo related to ${en[0]}`, ...en];
    const negs = [
      ...GENERIC.filter(([, re]) => !re.test(all)).map(([t]) => t),
      ...oth.map((t) => tr[t]).filter(Boolean).map((t) => `a photo related to ${t}`),
    ];
    onProgress && onProgress('تجهيز المقارنة…');
    const P = await embedTexts(prompts, onProgress);
    const N = await embedTexts(negs, onProgress);
    const prof = { understood: en, P, N };
    profiles.set(id, prof);
    return prof;
  }

  // ---------- فحوص أساسية تعمل دائماً (وهي البديل إن تعذّر النموذج) ----------
  async function basics(blob) {
    const bmp = await createImageBitmap(blob);
    const c = document.createElement('canvas'); c.width = 8; c.height = 8;
    const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(bmp, 0, 0, 8, 8);
    const d = x.getImageData(0, 0, 8, 8).data; const g = [];
    for (let i = 0; i < d.length; i += 4) g.push(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]);
    const mean = g.reduce((a, b) => a + b) / g.length;
    const sd = Math.sqrt(g.reduce((a, b) => a + (b - mean) ** 2, 0) / g.length);
    let bits = ''; for (const v of g) bits += v >= mean ? '1' : '0';
    const hash = BigInt('0b' + bits).toString(16).padStart(16, '0');
    const w = bmp.width, h = bmp.height; bmp.close && bmp.close();
    return { hash, blank: sd < 4, tiny: Math.min(w, h) < 64, w, h };
  }
  const hamming = (a, b) => { let x = BigInt('0x' + a) ^ BigInt('0x' + b), n = 0; while (x) { n += Number(x & 1n); x >>= 1n; } return n; };

  // ---------- الفحص الكامل ----------
  /**
   * target: { kind:'competition'|'self', id, title, summary }
   * others: مسابقات/فعاليات أخرى [{title}] للمقارنة
   * images: [{ path, blob }]
   * knownHashes: [{ hash, submissionId }] صور طلبات أخرى لكشف التكرار
   */
  async function check({ target, others = [], images = [], skipped = 0, knownHashes = [], mode = 'auto', onProgress }) {
    const t0 = performance.now();
    const res = { v: 1, method: 'ai', verdict: 'uncertain', score: null, target: { kind: target.kind, id: target.id || null, title: target.title },
      understood: [], images: [], skipped, notes: [], thresholds: { relevant: REL, unrelated: UNREL }, model: `${CLIP_MODEL} + ${TR_MODEL}`, at: new Date().toISOString() };
    // فحوص أساسية لكل صورة
    for (const im of images) {
      try { im.b = await basics(im.blob); } catch { im.b = null; }
    }
    let prof = null;
    if (mode !== 'fallback' && images.length) {
      try { prof = await buildProfile(target, others, onProgress); await clipVision(onProgress); }
      catch (e) { res.method = 'fallback'; res.notes.push('تعذّر تشغيل نموذج الذكاء الاصطناعي على هذا الجهاز: ' + (e && e.message ? e.message : e)); prof = null; }
    } else if (mode === 'fallback') res.method = 'fallback';
    if (prof) res.understood = prof.understood;

    let i = 0;
    for (const im of images) {
      i++; onProgress && onProgress(`فحص الصورة ${i} من ${images.length}…`);
      const row = { path: im.path, verdict: 'uncertain', score: null, hash: im.b && im.b.hash, note: '' };
      if (!im.b) { row.note = 'تعذّرت قراءة الصورة'; res.images.push(row); continue; }
      if (im.b.blank) { row.verdict = 'unrelated'; row.score = 0; row.note = 'صورة فارغة أو شبه فارغة'; res.images.push(row); continue; }
      if (im.b.tiny) row.note = 'الصورة صغيرة جداً';
      if (prof) {
        try {
          const L = await lib();
          const raw = await L.RawImage.fromBlob(im.blob);
          const { image_embeds } = await visionModel(await processor(raw));
          const e = image_embeds.normalize(2, -1).tolist()[0];
          const logits = [...prof.P, ...prof.N].map((v) => 100 * dot(e, v));
          const mx = Math.max(...logits); const ex = logits.map((l) => Math.exp(l - mx)); const sum = ex.reduce((a, b) => a + b);
          const p = ex.slice(0, prof.P.length).reduce((a, b) => a + b) / sum;
          row.score = Math.round(p * 100);
          row.verdict = p >= REL ? 'relevant' : p <= UNREL ? 'unrelated' : 'uncertain';
          if (im.b.tiny && row.verdict === 'relevant') row.verdict = 'uncertain';
        } catch (e) { row.note = (row.note ? row.note + ' — ' : '') + 'تعذّر تحليل الصورة'; }
      }
      // تكرار صورة من طلب آخر
      const dup = knownHashes.find((k) => k.hash && row.hash && hamming(k.hash, row.hash) <= 3);
      if (dup) { row.note = (row.note ? row.note + ' — ' : '') + `تشبه صورة في طلب آخر (#${dup.submissionId})`; if (row.verdict === 'relevant') row.verdict = 'uncertain'; }
      res.images.push(row);
    }

    // الحكم النهائي للطلب
    const vs = res.images.map((r) => r.verdict);
    if (!vs.length) { res.verdict = 'uncertain'; res.notes.push('لا توجد صور قابلة للفحص (الفيديو وملفات PDF تُراجَع يدوياً)'); }
    else if (vs.every((v) => v === 'relevant')) res.verdict = 'relevant';
    else if (vs.every((v) => v === 'unrelated')) res.verdict = 'unrelated';
    else res.verdict = 'uncertain';
    if (res.method === 'fallback' && res.verdict === 'relevant') res.verdict = 'uncertain'; // البديل لا يؤكد الارتباط أبداً
    if (skipped && res.verdict === 'relevant') res.notes.push('توجد ملفات فيديو أو PDF لم تُفحص');
    const sc = res.images.map((r) => r.score).filter((x) => x != null);
    res.score = sc.length ? Math.round(sc.reduce((a, b) => a + b) / sc.length) : null;
    res.ms = Math.round(performance.now() - t0);
    return res;
  }

  window.IbdaaAI = { check, norm, REL, UNREL, version: 1 };
})();
