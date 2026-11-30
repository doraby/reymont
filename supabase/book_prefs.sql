-- Настройки книги у пользователя — одинаковые на всех устройствах: вид виньеток и буквиц из временной панели
-- (Randomize, лоза, краски, режим буквиц) и цель чтения (Reading focus). Одна строка на пользователя и книгу
-- (и для своих книг, и для книг каталога). prefs: { vigTune, iniMode, focus }; updated — мс последней правки,
-- побеждает более свежая (клиент: cloudLoadPrefs / cloudSavePrefs в index.html).
create table if not exists public.book_prefs (
  user_id uuid not null references auth.users(id) on delete cascade,
  book_id text not null,
  prefs jsonb not null default '{}'::jsonb,
  updated bigint not null,
  primary key (user_id, book_id)
);

alter table public.book_prefs enable row level security;

drop policy if exists "own book_prefs" on public.book_prefs;
create policy "own book_prefs" on public.book_prefs
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
