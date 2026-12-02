-- Общие умолчания вида книг для всех читателей (и незалогиненных): что админ сохранил из панели узора
-- кнопками «Save as default…». Ключи: 'all' — для всех книг ({ vigTune }: размеры, прозрачность, титул, концовка),
-- 'book:<id книги>' — для одной книги ({ vigTune, iniMode }). Читают все, пишут только админы (app_admins).
-- Выполнить один раз в Supabase → SQL Editor. Можно запускать повторно.

create table if not exists public.app_admins (
  user_id uuid primary key references auth.users(id) on delete cascade
);
alter table public.app_admins enable row level security;
drop policy if exists "app_admins read self" on public.app_admins;
create policy "app_admins read self" on public.app_admins for select to authenticated using (user_id = auth.uid());
grant select on public.app_admins to authenticated;

create table if not exists public.app_defaults (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now()
);
alter table public.app_defaults enable row level security;
drop policy if exists "app_defaults read" on public.app_defaults;
create policy "app_defaults read" on public.app_defaults for select to anon, authenticated using (true);
drop policy if exists "app_defaults admin insert" on public.app_defaults;
create policy "app_defaults admin insert" on public.app_defaults for insert to authenticated
  with check (exists (select 1 from public.app_admins a where a.user_id = auth.uid()));
drop policy if exists "app_defaults admin update" on public.app_defaults;
create policy "app_defaults admin update" on public.app_defaults for update to authenticated
  using (exists (select 1 from public.app_admins a where a.user_id = auth.uid()))
  with check (exists (select 1 from public.app_admins a where a.user_id = auth.uid()));
drop policy if exists "app_defaults admin delete" on public.app_defaults;
create policy "app_defaults admin delete" on public.app_defaults for delete to authenticated
  using (exists (select 1 from public.app_admins a where a.user_id = auth.uid()));
grant select on public.app_defaults to anon, authenticated;
grant insert, update, delete on public.app_defaults to authenticated;

-- Сделать себя админом (подставить свой e-mail входа):
-- insert into public.app_admins (user_id) select id from auth.users where email = 'you@example.com' on conflict do nothing;
