-- Витрина для гостей: ВСЕ хайлайты и генерации (иллюстрации, диаграммы, игры — «боковые» строки той же таблицы
-- highlights, см. isSideRow в index.html) аккаунта владельца читаются всеми — и незалогиненными (роль anon),
-- и анонимными/обычными сессиями, на любой книге с тем же id (каталог или тот же файл).
-- Клиент (loadDemoHighlights в index.html) выбирает строки по book_id и помечает чужие как demo: хайлайты —
-- «Preview», без чата и удаления; генерации показывает только гостям (у вошедших страница остаётся под свою).
--
-- Чтобы показать строки другого аккаунта, поменяйте e-mail ниже и выполните файл заново.

create or replace function public.demo_highlights_owner()
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select id from auth.users where lower(email) = 'doraby1@gmail.com' limit 1
$$;

revoke all on function public.demo_highlights_owner() from public;
grant execute on function public.demo_highlights_owner() to anon, authenticated;

drop policy if exists "demo highlights are public" on public.highlights;
create policy "demo highlights are public" on public.highlights
  for select to anon, authenticated
  using (user_id = public.demo_highlights_owner());
