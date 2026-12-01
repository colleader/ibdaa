/* طبقة بيانات لوحة التحكم: تنفيذ عمليات الإدارة على Supabase بنفس واجهة الخادم السابقة */
(() => {
  'use strict';
  const D = window.IbdaaData;
  const sb = D.sb;
  const BUCKET = 'media';
  const MAX_BYTES = 50 * 1024 * 1024;
  const FIELDS = ['title', 'summary', 'body', 'date', 'end_date', 'time', 'category', 'level', 'status', 'conditions',
    'winners', 'people', 'location', 'result', 'distinction', 'rank', 'visible', 'featured', 'cover_id'];

  const must = ({ data, error }) => { if (error) throw D.fail(error); return data; };

  function sanitize(input) {
    const out = {};
    for (const f of FIELDS) {
      if (!(f in input)) continue;
      let v = input[f];
      if (f === 'winners') {
        v = (Array.isArray(v) ? v : []).filter((w) => w && typeof w.name === 'string' && w.name.trim()).slice(0, 50)
          .map((w) => ({ name: String(w.name).trim().slice(0, 200), rank: String(w.rank || '').trim().slice(0, 60) }));
      } else if (f === 'visible' || f === 'featured') v = !!v;
      else if (f === 'rank' || f === 'cover_id') { v = v === '' || v == null ? null : parseInt(v, 10); if (Number.isNaN(v)) v = null; }
      else if (f === 'date' || f === 'end_date') v = typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null;
      else if (f === 'status') v = ['auto', 'open', 'upcoming', 'closed'].includes(v) ? v : 'auto';
      else v = typeof v === 'string' ? v.trim().slice(0, f === 'body' ? 20000 : 2000) : '';
      out[f] = v;
    }
    return out;
  }

  async function pendingCount() {
    const q = (t) => sb.from(t).select('id', { count: 'exact', head: true }).eq('status', 'pending');
    const r = await Promise.all([q('students'), q('registrations'), q('submissions')]);
    return r.reduce((n, x) => n + (x.count || 0), 0);
  }

  async function allItems() {
    const rows = must(await sb.from('items').select('*, media(*)'));
    return rows.map(D.shape);
  }
  async function getItem(id) {
    const row = must(await sb.from('items').select('*, media(*)').eq('id', id).maybeSingle());
    if (!row) throw new Error('هذا العنصر غير موجود');
    return D.shape(row);
  }
  const sortKey = (it) => it.date || (it.created_at || '').slice(0, 10);
  const byDateDesc = (a, b) => sortKey(b).localeCompare(sortKey(a)) || (b.id - a.id);
  const byRank = (a, b) => ((a.rank == null) - (b.rank == null)) || ((a.rank || 0) - (b.rank || 0)) || byDateDesc(a, b);

  async function removeStorage(paths, bucket = BUCKET) {
    const list = paths.filter(Boolean);
    if (list.length) await sb.storage.from(bucket).remove(list);
  }
  // ملفات الطالبات: الجديدة في مساحة خاصة تُفتح بروابط مؤقتة فقط
  const PRIVATE = 'submissions';
  async function signFiles(files) {
    const priv = files.filter((f) => f.bucket === PRIVATE);
    files.forEach((f) => { f.view = f.bucket === PRIVATE ? '' : f.url; });
    if (priv.length) {
      const { data } = await sb.storage.from(PRIVATE).createSignedUrls(priv.map((f) => f.path), 3600);
      (data || []).forEach((d, i) => { if (d && d.signedUrl) priv[i].view = d.signedUrl; });
    }
  }
  async function fileBlob(f) {
    if (f.bucket === PRIVATE) { const r = await sb.storage.from(PRIVATE).download(f.path); if (r.error) throw new Error('تعذّر تحميل الملف'); return r.data; }
    const r = await fetch(f.url); if (!r.ok) throw new Error('تعذّر تحميل الملف'); return r.blob();
  }

  const PERMS = ['add', 'edit', 'delete', 'messages', 'students'];
  const cleanPerms = (o) => Object.fromEntries(PERMS.map((k) => [k, !!(o && o[k])]));

  // ---------- ضغط الصور قبل الرفع لتوفير المساحة ----------
  async function compressImage(file) {
    if (!/^image\/(jpeg|png|webp)$/.test(file.type) || file.size < 400 * 1024) return file;
    try {
      const bmp = await createImageBitmap(file);
      const MAX = 2000;
      const scale = Math.min(1, MAX / Math.max(bmp.width, bmp.height));
      const w = Math.round(bmp.width * scale), h = Math.round(bmp.height * scale);
      const canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (file.type === 'image/png') { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h); }
      ctx.drawImage(bmp, 0, 0, w, h);
      const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.85));
      if (!blob || blob.size >= file.size) return file;
      return new File([blob], file.name.replace(/\.\w+$/, '') + '.jpg', { type: 'image/jpeg' });
    } catch { return file; }
  }

  const KIND = (mime) => (mime.startsWith('image/') ? 'image' : mime.startsWith('video/') ? 'video' : 'pdf');
  const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'application/pdf': 'pdf' };
  const rand = () => Array.from(crypto.getRandomValues(new Uint8Array(10)), (b) => b.toString(16).padStart(2, '0')).join('');

  // رفع مجموعة ملفات لعنصر، مع إبلاغ التقدم onProgress(done, total)
  async function uploadMedia(itemId, pending, onProgress) {
    const existing = must(await sb.from('media').select('sort').eq('item_id', itemId));
    let sort = existing.reduce((m, r) => Math.max(m, r.sort), 0);
    const rejected = [];
    let done = 0;
    for (const p of pending) {
      onProgress?.(done, pending.length);
      const file = p.kind === 'image' ? await compressImage(p.file) : p.file;
      if (!EXT[file.type]) { rejected.push({ name: p.file.name, reason: 'صيغة غير مدعومة' }); done++; continue; }
      if (file.size > MAX_BYTES) { rejected.push({ name: p.file.name, reason: 'أكبر من 50 ميجابايت' }); done++; continue; }
      const path = `${itemId}/${Date.now()}-${rand()}.${EXT[file.type]}`;
      const up = await sb.storage.from(BUCKET).upload(path, file, { contentType: file.type, cacheControl: '31536000', upsert: false });
      if (up.error) { rejected.push({ name: p.file.name, reason: up.error.message }); done++; continue; }
      const url = sb.storage.from(BUCKET).getPublicUrl(path).data.publicUrl;
      const ins = await sb.from('media').insert({ item_id: itemId, url, path, original: p.file.name.slice(0, 200), mime: file.type,
        kind: KIND(file.type), caption: (p.caption || '').slice(0, 300), size: file.size, sort: ++sort });
      if (ins.error) { await removeStorage([path]); rejected.push({ name: p.file.name, reason: ins.error.message }); }
      done++;
    }
    onProgress?.(done, pending.length);
    return { item: await getItem(itemId), rejected };
  }

  // ---------- البيانات التجريبية ----------
  async function seedDemo() {
    const { DEMO, SEED_FILES } = window.IBDAA_DEMO;
    const existing = must(await sb.from('items').select('id').eq('is_demo', true).limit(1));
    if (existing.length) return 0;
    const base = new URL('seed-media/', location.href).href;
    for (const it of DEMO) {
      const row = { ...it, is_demo: true, featured: !!it.featured, winners: it.winners || [] };
      delete row.images;
      const created = must(await sb.from('items').insert(row).select('id').single());
      const media = (it.images || []).map((key, i) => {
        const f = SEED_FILES.find((x) => x.includes(key));
        return f && { item_id: created.id, url: base + f, path: null, original: f, mime: 'image/jpeg', kind: 'image',
          caption: key.includes('cert') ? 'شهادة تجريبية' : 'صورة تجريبية', size: 0, sort: i + 1 };
      }).filter(Boolean);
      if (media.length) must(await sb.from('media').insert(media));
    }
    return DEMO.length;
  }

  async function fn(body) {
    const { data, error } = await sb.functions.invoke('students', { body });
    if (error || data?.error) {
      let t = data?.error;
      if (!t && error?.context?.json) { try { t = (await error.context.json()).error; } catch { /* تجاهل */ } }
      throw new Error(t || 'تعذّر تنفيذ العملية');
    }
    return data;
  }

  // ---------- واجهة متوافقة مع لوحة التحكم ----------
  async function adminApi(path, opts = {}) {
    const method = (opts.method || 'GET').toUpperCase();
    const body = opts.body ? JSON.parse(opts.body) : {};
    const url = new URL(path, 'http://x');
    const p = url.pathname;
    let m;

    if (p === '/overview') {
      const [items, unread, settings] = await Promise.all([
        allItems(),
        sb.from('messages').select('id', { count: 'exact', head: true }).eq('is_read', false),
        D.loadSettings(),
      ]);
      const byType = {};
      D.TYPES.forEach((t) => {
        const of = items.filter((i) => i.type === t);
        byType[t] = { total: of.length, visible: of.filter((i) => i.visible).length };
      });
      const media = items.flatMap((i) => i.media);
      return {
        stats: D.computeStats(items.filter((i) => i.visible), settings),
        by_type: byType,
        unread: unread.count || 0,
        pending_students: await pendingCount(),
        demo_count: items.filter((i) => i.is_demo).length,
        media: { c: media.filter((x) => x.path).length, bytes: media.reduce((s, x) => s + (x.path ? Number(x.size) || 0 : 0), 0) },
        recent: items.slice().sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)) || b.id - a.id).slice(0, 8),
      };
    }
    if (p === '/items' && method === 'GET') {
      const type = url.searchParams.get('type');
      let items = await allItems();
      if (type) items = items.filter((i) => i.type === type);
      items.sort(type === 'honor' ? byRank : byDateDesc);
      return { total: items.length, items };
    }
    if (p === '/items' && method === 'POST') {
      if (!D.TYPES.includes(body.type)) throw new Error('نوع المحتوى غير صحيح');
      const data = sanitize(body);
      if (!data.title) throw new Error('العنوان مطلوب');
      const row = must(await sb.from('items').insert({ type: body.type, ...data }).select('id').single());
      return getItem(row.id);
    }
    if ((m = p.match(/^\/items\/(\d+)$/))) {
      const id = +m[1];
      if (method === 'GET') return getItem(id);
      if (method === 'PUT') {
        const data = sanitize(body);
        if ('title' in data && !data.title) throw new Error('العنوان مطلوب');
        if (Object.keys(data).length) must(await sb.from('items').update(data).eq('id', id));
        return getItem(id);
      }
      if (method === 'DELETE') {
        const files = must(await sb.from('media').select('path').eq('item_id', id)).map((r) => r.path);
        must(await sb.from('items').delete().eq('id', id));
        await removeStorage(files);
        return { ok: true };
      }
    }
    if ((m = p.match(/^\/media\/(\d+)$/))) {
      const id = +m[1];
      if (method === 'PATCH') {
        must(await sb.from('media').update({ caption: String(body.caption || '').trim().slice(0, 300) }).eq('id', id));
        return { ok: true };
      }
      if (method === 'DELETE') {
        const row = must(await sb.from('media').select('item_id, path').eq('id', id).single());
        must(await sb.from('media').delete().eq('id', id));
        await sb.from('items').update({ cover_id: null }).eq('cover_id', id);
        await removeStorage([row.path]);
        return { item: await getItem(row.item_id) };
      }
    }
    if (p === '/messages') return { items: must(await sb.from('messages').select('*').order('id', { ascending: false }).limit(500)) };
    if ((m = p.match(/^\/messages\/(\d+)$/))) {
      if (method === 'PATCH') must(await sb.from('messages').update({ is_read: !!body.is_read }).eq('id', +m[1]));
      if (method === 'DELETE') must(await sb.from('messages').delete().eq('id', +m[1]));
      return { ok: true };
    }
    if (p === '/settings' && method === 'GET') {
      const rows = must(await sb.from('settings').select('key, value'));
      return Object.fromEntries(rows.map((r) => [r.key, r.value]));
    }
    if (p === '/settings' && method === 'PUT') {
      const keys = ['platform_name', 'school_name', 'activity_lead', 'principal', 'tagline', 'footer_quote', 'students_mode', 'students_count', 'contact_email', 'contact_phone', 'announcement_bar'];
      const rows = keys.filter((k) => typeof body[k] === 'string' || typeof body[k] === 'number').map((k) => ({ key: k, value: String(body[k]).trim().slice(0, 1000) }));
      must(await sb.from('settings').upsert(rows));
      return adminApi('/settings');
    }
    if (p === '/demo' && method === 'DELETE') {
      const ids = must(await sb.from('items').select('id').eq('is_demo', true)).map((r) => r.id);
      if (ids.length) {
        const files = must(await sb.from('media').select('path').in('item_id', ids)).map((r) => r.path);
        must(await sb.from('items').delete().in('id', ids));
        await removeStorage(files);
      }
      return { ok: true, deleted: ids.length };
    }
    if (p === '/demo' && method === 'POST') return { ok: true, created: await seedDemo() };
    if (p === '/password' && method === 'POST') {
      const { data: { user } } = await sb.auth.getUser();
      const check = await sb.auth.signInWithPassword({ email: user.email, password: body.current || '' });
      if (check.error) throw new Error('كلمة المرور الحالية غير صحيحة');
      if (!body.next || body.next.length < 8) throw new Error('كلمة المرور الجديدة يجب أن تكون 8 أحرف على الأقل');
      const r = await sb.auth.updateUser({ password: body.next });
      if (r.error) throw new Error(/weak|short|characters/i.test(r.error.message) ? 'كلمة المرور ضعيفة، استخدمي حروفاً وأرقاماً' : r.error.message);
      return { ok: true };
    }
    if (p === '/team' && method === 'GET') {
      return { items: must(await sb.from('admins').select('*').order('role').order('created_at')) };
    }
    if (p === '/team' && method === 'POST') {
      const email = String(body.email || '').trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('اكتبي بريداً إلكترونياً صحيحاً');
      const row = { email, name: String(body.name || '').trim().slice(0, 120), role: body.role === 'owner' ? 'owner' : 'teacher', perms: cleanPerms(body.perms) };
      const r = await sb.from('admins').insert(row);
      if (r.error) throw new Error(/duplicate|unique/i.test(r.error.message) ? 'هذا البريد مضاف مسبقاً' : D.fail(r.error).message);
      return { ok: true };
    }
    if ((m = p.match(/^\/team\/(.+)$/))) {
      const email = decodeURIComponent(m[1]).toLowerCase();
      if (method === 'PUT') {
        const upd = {};
        if ('name' in body) upd.name = String(body.name || '').trim().slice(0, 120);
        if ('role' in body) upd.role = body.role === 'owner' ? 'owner' : 'teacher';
        if ('perms' in body) upd.perms = cleanPerms(body.perms);
        const r = await sb.from('admins').update(upd).eq('email', email);
        if (r.error) throw new Error(/last owner/i.test(r.error.message) ? 'يجب أن تبقى مسؤولة واحدة على الأقل بكل الصلاحيات' : D.fail(r.error).message);
        return { ok: true };
      }
      if (method === 'DELETE') {
        const r = await sb.from('admins').delete().eq('email', email);
        if (r.error) throw new Error(/last owner/i.test(r.error.message) ? 'يجب أن تبقى مسؤولة واحدة على الأقل' : D.fail(r.error).message);
        return { ok: true };
      }
    }
    // ---------- الطالبات ----------
    if (p === '/students' && method === 'GET') {
      const [st, regs, subs] = await Promise.all([
        sb.from('students').select('*').order('created_at', { ascending: false }),
        sb.from('registrations').select('*, students(full_name, username, grade), items(title, type, date)').order('id', { ascending: false }),
        sb.from('submissions').select('*, students(full_name, username, grade), submission_files(*), competition:items!submissions_competition_id_fkey(id, title, summary, type)').order('id', { ascending: false }),
      ]);
      const submissions = must(subs);
      await signFiles(submissions.flatMap((x) => x.submission_files || []));
      return { students: must(st), registrations: must(regs), submissions };
    }
    if ((m = p.match(/^\/students\/([0-9a-f-]+)$/))) {
      if (method === 'PATCH') { must(await sb.from('students').update({ status: body.status }).eq('id', m[1])); return { ok: true }; }
      if (method === 'DELETE') return fn({ action: 'delete', id: m[1] });
    }
    if ((m = p.match(/^\/students\/([0-9a-f-]+)\/password$/))) return fn({ action: 'reset', id: m[1], password: body.password });
    if ((m = p.match(/^\/registrations\/(\d+)$/))) {
      if (method === 'PATCH') must(await sb.from('registrations').update({ status: body.status }).eq('id', +m[1]));
      if (method === 'DELETE') must(await sb.from('registrations').delete().eq('id', +m[1]));
      return { ok: true };
    }
    if ((m = p.match(/^\/submissions\/(\d+)\/publish$/))) {
      const sub = must(await sb.from('submissions').select('*, students(full_name, grade), submission_files(*)').eq('id', +m[1]).single());
      const type = sub.kind === 'achievement' ? 'achievement' : 'gallery';
      const row = { type, title: sub.title, summary: sub.description.slice(0, 280), body: sub.description, category: sub.category,
        people: sub.students?.full_name || '', date: D.today(), visible: true, level: type === 'achievement' ? (body.level || '') : '' };
      // تُنسخ الملفات الخاصة أولاً إلى المساحة العامة، ثم يُنشأ العنصر — وإن فشل النسخ لا يُنشر شيء
      const copied = []; const files = [];
      try {
        for (const f of (sub.submission_files || [])) {
          let url = f.url, path = f.path;
          if (f.bucket === PRIVATE) {
            const blob = await fileBlob(f);
            path = `published/sub-${sub.id}-${f.id}-${Date.now()}.${(f.path.split('.').pop() || 'bin').toLowerCase()}`;
            const up = await sb.storage.from(BUCKET).upload(path, blob, { contentType: f.mime, cacheControl: '31536000' });
            if (up.error) throw new Error('تعذّر نسخ الملف للنشر');
            copied.push(path);
            url = sb.storage.from(BUCKET).getPublicUrl(path).data.publicUrl;
          }
          files.push({ url, path, mime: f.mime, kind: f.kind, size: f.size });
        }
      } catch (err) { await removeStorage(copied); throw err; }
      const item = must(await sb.from('items').insert(row).select('id').single());
      const media = files.map((f, i) => ({ item_id: item.id, ...f, original: '', caption: '', sort: i + 1 }));
      if (media.length) must(await sb.from('media').insert(media));
      must(await sb.from('submissions').update({ status: 'approved', item_id: item.id }).eq('id', sub.id));
      return { ok: true, item_id: item.id, type };
    }
    if ((m = p.match(/^\/submissions\/(\d+)\/ai$/)) && method === 'PATCH') {
      must(await sb.from('submissions').update({ ai_result: body.ai_result, ai_checked_at: new Date().toISOString() }).eq('id', +m[1]));
      return { ok: true };
    }
    if ((m = p.match(/^\/submissions\/(\d+)$/))) {
      if (method === 'PATCH') { must(await sb.from('submissions').update({ status: body.status, admin_note: String(body.admin_note || '').slice(0, 500) }).eq('id', +m[1])); return { ok: true }; }
      if (method === 'DELETE') {
        const sub = must(await sb.from('submissions').select('status, submission_files(path, bucket)').eq('id', +m[1]).single());
        must(await sb.from('submissions').delete().eq('id', +m[1]));
        const fl = sub.submission_files || [];
        // الملفات الخاصة نسخة مستقلة فتُحذف دائماً؛ القديمة العامة تبقى إن كانت منشورة
        await removeStorage(fl.filter((f) => f.bucket === PRIVATE).map((f) => f.path), PRIVATE);
        if (sub.status !== 'approved') await removeStorage(fl.filter((f) => f.bucket !== PRIVATE).map((f) => f.path));
        return { ok: true };
      }
    }
    if (p === '/logout') { await sb.auth.signOut(); return { ok: true }; }
    throw new Error('عملية غير معروفة: ' + method + ' ' + p);
  }

  // التحقق من الجلسة وصلاحية الإدارة
  async function currentAdmin() {
    if (!sb) return { error: 'config' };
    const { data: { session } } = await sb.auth.getSession();
    if (!session) return { error: 'login' };
    const { data, error } = await sb.rpc('my_access');
    if (error) return { error: 'login' };
    if (!data) return { error: 'not_admin', email: session.user.email };
    return { user: session.user, access: { ...data, perms: data.perms || {} } };
  }

  window.IbdaaAdmin = { adminApi, uploadMedia, currentAdmin, seedDemo, MAX_BYTES, PERMS, fileBlob };
})();
