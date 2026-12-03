-- Счётчики бесплатных лимитов (Edge Function ai: getUsage / bumpUsage). Пишет и читает только функция
-- сервисным ключом — у клиентов доступа нет (RLS включена, политик нет).
--   subject — id пользователя (uuid строкой) или 'ip:<хеш>' для дневного лимита анонимных сессий по IP;
--   kind    — 'gen' (иллюстрации, обложки, диаграммы, игры) | 'hl' (хайлайты с AI);
--   period  — 'all' (генерации, за всё время) | 'anon' (анонимная сессия, всего) | '2026-12-03' (день, UTC:
--             объяснения бесплатного аккаунта и дневной лимит по IP).
-- Удаление хайлайтов и генераций счётчик не уменьшает. Старая image_quota (генерации до этой таблицы) входит в общий счёт.

create table if not exists public.usage_quota (
  subject    text        not null,
  kind       text        not null,
  period     text        not null,
  count      integer     not null default 0,
  updated_at timestamptz not null default now(),
  primary key (subject, kind, period)
);

alter table public.usage_quota enable row level security;
