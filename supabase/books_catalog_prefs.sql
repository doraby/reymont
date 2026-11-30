-- «Мои книги» = строки books: и загруженные читателем, и добавленные из каталога (source = 'catalog', без файла
-- в хранилище — файл берётся из каталога). Там же — настройки книги у читателя, одинаковые на всех устройствах:
-- prefs = { vigTune, iniMode, focus } (вид виньеток и буквиц из панели, Reading focus), prefs_updated — мс правки.
-- Выполнить один раз в Supabase → SQL Editor. Можно запускать повторно.
alter table public.books add column if not exists source text not null default 'upload';
alter table public.books add column if not exists prefs jsonb;
alter table public.books add column if not exists prefs_updated bigint;

-- У книги каталога один и тот же id у всех читателей — ключом строки должна быть пара (user_id, id).
-- Если сейчас ключ — только id, меняем (книги, загруженные читателями, имеют уникальные id, конфликтов нет).
do $$
declare pk text; cols text;
begin
  select conname, pg_get_constraintdef(oid) into pk, cols
    from pg_constraint where conrelid = 'public.books'::regclass and contype = 'p';
  if pk is null then
    alter table public.books add primary key (user_id, id);
  elsif cols not ilike '%user_id%' then
    execute format('alter table public.books drop constraint %I', pk);
    alter table public.books add primary key (user_id, id);
  end if;
end $$;
