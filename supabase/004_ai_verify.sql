-- =====================================================================
-- 004: التحقق الذكي من صور الطالبات + رفع خاص (غير عام) لملفاتهن
-- إضافات فقط: لا يحذف أي جدول أو عمود أو صف، ولا يغيّر الملفات الموجودة.
-- يمكن تشغيله أكثر من مرة بأمان.
-- =====================================================================

-- 1) حقول جديدة اختيارية على الأعمال المرفوعة
alter table public.submissions add column if not exists competition_id bigint references public.items(id) on delete set null;
alter table public.submissions add column if not exists ai_result jsonb;
alter table public.submissions add column if not exists ai_checked_at timestamptz;

-- أين حُفظ الملف: 'media' (العام، للملفات القديمة) أو 'submissions' (الخاص، للجديد)
alter table public.submission_files add column if not exists bucket text not null default 'media';
do $$ begin
  alter table public.submission_files add constraint submission_files_bucket_chk check (bucket in ('media','submissions'));
exception when duplicate_object then null; end $$;

-- 2) الطالبة لا تستطيع وضع نتيجة فحص بنفسها، ولا ربط عملها بمسابقة غير منشورة
create or replace function public.force_pending()
returns trigger language plpgsql as $$
begin
  if not public.can_do('students') then
    new.status := 'pending';
    if tg_table_name = 'submissions' then
      new.item_id := null; new.admin_note := '';
      new.ai_result := null; new.ai_checked_at := null;
      if new.competition_id is not null and not exists (
        select 1 from public.items i where i.id = new.competition_id and i.visible and i.type in ('competition','event')
      ) then new.competition_id := null; end if;
    end if;
  end if;
  return new;
end; $$;

-- 3) مساحة تخزين خاصة لملفات الطالبات (لا تُفتح برابط عام)
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('submissions', 'submissions', false, 52428800,
        array['image/jpeg','image/png','image/webp','image/gif','video/mp4','video/webm','video/quicktime','application/pdf'])
on conflict (id) do update set public = false;

drop policy if exists "private sub insert" on storage.objects;
create policy "private sub insert" on storage.objects for insert to authenticated
  with check (bucket_id = 'submissions' and public.is_student() and name like 'submissions/' || auth.uid()::text || '/%');
drop policy if exists "private sub select" on storage.objects;
create policy "private sub select" on storage.objects for select to authenticated
  using (bucket_id = 'submissions' and (name like 'submissions/' || auth.uid()::text || '/%' or public.can_do('students')));
drop policy if exists "private sub delete" on storage.objects;
create policy "private sub delete" on storage.objects for delete to authenticated
  using (bucket_id = 'submissions' and (name like 'submissions/' || auth.uid()::text || '/%' or public.can_do('students')));

-- 4) إيقاف رفع الطالبات الجديد إلى المساحة العامة (الملفات القديمة تبقى كما هي وتُقرأ وتُحذف كالسابق)
drop policy if exists "student files insert" on storage.objects;
