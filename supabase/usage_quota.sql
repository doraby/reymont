-- Счётчики бесплатных лимитов (Edge Function ai: getUsage / bumpUsage). Пишет и читает только функция
-- сервисным ключом — у клиентов доступа нет (RLS включена, политик нет).
--   subject — id пользователя (uuid строкой) или 'ip:<хеш>' для дневного лимита анонимных сессий по IP;
--   kind    — 'gen' (иллюстрации, обложки, диаграммы, игры) | 'hl' (хайлайты с AI);
--   period  — '2026-12' (месяц, UTC) | 'anon' (анонимная сессия, всего) | '2026-12-03' (день, для IP).
-- Удаление хайлайтов и генераций счётчик не уменьшает. Старая таблица image_quota больше не используется.

create table if not exists public.usage_quota (
  subject    text        not null,
  kind       text        not null,
  period     text        not null,
  count      integer     not null default 0,
  updated_at timestamptz not null default now(),
  primary key (subject, kind, period)
);

alter table public.usage_quota enable row level security;
