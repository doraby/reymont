// Reymont AI proxy — Supabase Edge Function
// Держит OPENAI_API_KEY в секрете и обслуживает переводы/веб-поиск
// для вошедших пользователей. Деплой: dashboard → Edge Functions → name "ai".
import { createClient } from "npm:@supabase/supabase-js@2";

const OPENAI_API_KEY = Deno.env.get("OPENAI_API_KEY") ?? "";
const CORS_ORIGINS = ["https://reymont.app", "https://www.reymont.app", "https://doraby.github.io"];
const ILLUSTRATIONS_BUCKET = "illustrations";
// Держим в синхроне со списком CURATED_BOOKS в index.html.
const CURATED_BOOK_IDS = new Set(["curated-chlopi", "curated-propaganda", "curated-crystallizing"]);
// Бесплатные лимиты — счётчики в таблице usage_quota (supabase/usage_quota.sql), не число строк:
// удаление хайлайтов или генераций лимит не возвращает. У Premium (pro_users) лимитов нет и счётчики не растут.
// Генерации (иллюстрации, обложки, диаграммы, интерактивы) — один общий счётчик на всё время (period "all").
// Куратор каталога — без лимита.
const VISUAL_QUOTA_LIMIT = 10; // все визуализации вместе: диаграммы, игры (и их «перерисовать»), иллюстрации, обложки; в синхроне с FREE_GENERATIONS в index.html
// Текстовые объяснения (перевод/разбор хайлайта, чат) у бесплатного аккаунта — в день (UTC).
const FREE_HIGHLIGHTS = 5;
// Сколько объяснений можно получить без входа по e-mail (анонимная сессия, всего; держим в синхроне с index.html).
const ANON_FREE_HIGHLIGHTS = 3;
// Новая анонимная сессия (очистили хранилище) снова дала бы 3 — поэтому ещё и общий дневной лимит на IP.
const ANON_IP_DAILY = 10;
const dayKey = () => new Date().toISOString().slice(0, 10); // 2026-12-03
async function getUsage(subject: string, kind: string, period: string): Promise<number> {
  const { data, error } = await storageAdmin().from("usage_quota").select("count")
    .eq("subject", subject).eq("kind", kind).eq("period", period).maybeSingle();
  if (error) console.error("usage_quota read failed:", error.message);
  return data?.count ?? 0;
}
async function bumpUsage(subject: string, kind: string, period: string) {
  const used = await getUsage(subject, kind, period);
  const { error } = await storageAdmin().from("usage_quota")
    .upsert({ subject, kind, period, count: used + 1, updated_at: new Date().toISOString() });
  if (error) console.error("usage_quota upsert failed:", error.message);
}
// Генерации до usage_quota считала таблица image_quota (тоже за всё время) — они входят в общий счёт.
async function getVisualUsed(userId: string): Promise<number> {
  const { data } = await storageAdmin().from("image_quota").select("count").eq("user_id", userId).maybeSingle();
  return (data?.count ?? 0) + (await getUsage(userId, "gen", "all"));
}
// Счётчик растёт только после успешной генерации — деньги уже потрачены.
const bumpVisual = (userId: string) => bumpUsage(userId, "gen", "all");
// IP анонимного читателя — только хешем (сам адрес не храним).
async function ipSubject(req: Request): Promise<string> {
  const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || req.headers.get("cf-connecting-ip") || "";
  if (!ip) return "";
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("reymont:" + ip));
  return "ip:" + [...new Uint8Array(h)].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
}
// Модель для перевода, веб-поиска и схем Mermaid (секрет TEXT_MODEL в Supabase перекрывает). Линейка gpt-5:
// без temperature, лимит ответа — max_completion_tokens (в него входят и токены рассуждений).
const TEXT_MODEL = Deno.env.get("TEXT_MODEL") ?? "gpt-5.4-nano";

// Пишет в Logs функции, что именно ответил OpenAI на неудачный запрос: статус, модель, тело ошибки и
// последние 4 символа ключа (чтобы отличить «неверный ключ» 401 от «нет такой модели/доступа» 404).
// Саму ошибку клиент по-прежнему получает как есть.
async function logOpenAIFailure(label: string, model: string, res: Response) {
  if (res.ok) return;
  let body = "";
  try { body = (await res.clone().text()).slice(0, 500); } catch (_) { /* тело недоступно */ }
  console.error(`[openai] ${label} FAILED: status=${res.status} model=${model} key=…${OPENAI_API_KEY.slice(-4)} body=${body}`);
}

// Отдельный клиент с service-role ключом — только для загрузки картинок в Storage,
// в обход RLS/Storage policies (доступ к этому action и так ограничен одним email).
function storageAdmin() {
  return createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
}
function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}
// Заливает PNG в Storage по стабильному пути (перегенерация перезаписывает тот же файл)
// и возвращает публичный URL с ?v= для сброса кеша браузера/CDN.
async function uploadIllustration(path: string, b64: string): Promise<{ url?: string; error?: string }> {
  try {
    const admin = storageAdmin();
    const { error } = await admin.storage.from(ILLUSTRATIONS_BUCKET)
      .upload(path, base64ToBytes(b64), { contentType: "image/png", upsert: true });
    if (error) return { error: "Storage upload failed: " + error.message };
    const { data } = admin.storage.from(ILLUSTRATIONS_BUCKET).getPublicUrl(path);
    return { url: data.publicUrl + "?v=" + Date.now() };
  } catch (e) {
    return { error: "Storage upload failed: " + (e instanceof Error ? e.message : String(e)) };
  }
}

function corsHeaders(req: Request) {
  const origin = req.headers.get("origin") ?? "";
  const allow = CORS_ORIGINS.includes(origin) || origin.startsWith("http://localhost") ? origin : CORS_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Expose-Headers": "x-rm-hl-used, x-rm-hl-limit",
  };
}
function json(obj: unknown, status: number, cors: Record<string, string>) {
  return new Response(JSON.stringify(obj), { status, headers: { ...cors, "Content-Type": "application/json" } });
}
function err(message: string, status: number, cors: Record<string, string>) {
  return json({ error: { message } }, status, cors);
}

type ImageResult = { b64?: string; error?: string; status?: number };

// Стили иллюстраций (выбирает читатель). Без имён художников — только описание манеры.
const ILLUS_STYLES: Record<string, string> = {
  infographic:
    `a clean, minimal explanatory infographic in the tradition of classic statistical-graphics books: warm off-white paper background, ` +
    `fine black hairlines of even weight, at most one restrained accent colour (deep red), flat shapes, no gradients, no shadows, no 3D, no ornament. ` +
    `Reduce the scene to a precise diagram-like drawing — a floor plan, map, cross-section, timeline strip or figure layout — that shows who and what is where and how they relate. ` +
    `Maximum information, minimum ink, lots of calm white space; short direct labels next to people, places and objects, using the book's own words.`,
  artnouveau:
    `the style of a decorative Art Nouveau / early Art Deco poster and book illustration: elegant flowing contour lines, ` +
    `flat areas of soft muted colour (sage green, ochre, dusty rose, pale gold), stylised natural ornament, ` +
    `graceful idealised figures with long flowing hair and drapery, a decorative border.`,
  painting:
    `the style of a 19th-century academic realist oil painting from the European school: ` +
    `calm naturalistic daylight, subdued earthy greens, browns and greys, fine visible brushwork on canvas, museum-quality realism; ` +
    `people painted with the same sober naturalism.`,
  print:
    `clean printmaking style — linocut: pure black ink on off-white paper, large elements, absence of small details, clean energetic composition, ` +
    `bold carved shapes and gouge marks, strong contrast, hatching and cross-hatching for tone, slightly uneven hand-printed texture; ` +
    `no colour and no smooth digital gradients.`,
};

/* Краски и орнамент сета книги в иллюстрации: картинка встаёт в книгу рядом с её буквицами и виньетками.
   Инфографике — акцент буквиц вместо «тёмно-красного»; модерну — рамка из орнамента книги в её красках.
   Живопись и гравюра остаются в своей манере (у них своя палитра). */
function illusArtLine(style: string, art: Art | null): string {
  if (!art) return "";
  const motif = art.look || artMotifText(art);
  if (style === "infographic") {
    return ` Colours of this book's ornamental initials: ink ${art.ink}; the single accent colour is ${art.accent} (use it instead of deep red)` +
      (art.orn && art.orn !== art.accent ? `; a second quiet colour ${art.orn} may mark one secondary thing` : "") + `.`;
  }
  if (style === "artnouveau" || !ILLUS_STYLES[style]) {
    return ` Match this book's ornamental initials and vignettes: build the palette around ${art.accent}, ${art.orn || art.accent}` +
      (art.leafInk ? ` and ${art.leafInk}` : "") + ` with ink ${art.ink} on warm paper` +
      (motif ? `, and draw the decorative border as the same botanical ornament — ${motif}` : "") + `.`;
  }
  return "";
}

async function callOpenAIImage(prompt: string, size: string): Promise<ImageResult> {
  // /v1/images/generations (в отличие от /v1/images/edits) принимает только JSON,
  // не multipart/form-data — тот формат был нужен только для загрузки файлов-референсов.
  const r = await fetch("https://api.openai.com/v1/images/generations", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${OPENAI_API_KEY}` },
    body: JSON.stringify({ model: "gpt-image-2", prompt, size, quality: "medium" }),
  });
  if (!r.ok) {
    const t = await r.text();
    return { error: "Image generation failed: " + t.slice(0, 400), status: r.status };
  }
  const j = await r.json();
  const b64 = j.data?.[0]?.b64_json;
  if (!b64) return { error: "No image returned", status: 502 };
  return { b64 };
}

/* Образец стиля для интерактивов — лист орнаментальных буквиц приложения (assets/interactive-style.jpg на сайте).
   Скачиваем один раз на инстанс функции и прикладываем к запросу картинкой. Не скачалось — интерактив строится
   без образца, по одному тексту промпта (следующий запрос попробует снова). Отключить: секрет INTERACTIVE_STYLE_REF=off. */
const STYLE_REF_URL = Deno.env.get("INTERACTIVE_STYLE_REF") ?? "https://reymont.app/assets/interactive-style.jpg";
let styleRefB64: string | null = null;
async function getStyleRef(): Promise<string | null> {
  if (styleRefB64 || STYLE_REF_URL === "off") return styleRefB64;
  try {
    const r = await fetch(STYLE_REF_URL, { signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw new Error("HTTP " + r.status);
    const bytes = new Uint8Array(await r.arrayBuffer());
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    styleRefB64 = btoa(bin);
  } catch (e) {
    console.warn(`[interactive] style reference not loaded: ${e instanceof Error ? e.message : e}`);
  }
  return styleRefB64;
}

/* Сет книги от клиента: краски и орнамент её текущих буквиц и виньеток (тема + книга) и сама буквица картинкой.
   Игре — мотив и узоры орнамента и буквица образцом (игра рисует их сама, картинок не вставляет; краски клиент
   перекрашивает при показе), иллюстрациям — краски и мотив.
   Всё проверяем: краски — только #rrggbb, мотивы — короткие слова, картинка — небольшой data-URL. */
type Art = { ink: string; accent: string; orn: string; leafInk: string; leaf: string; flower: string; texture: string; pattern: string; look: string; ref?: string; refType?: string; ref2?: string; ref2Type?: string };
function parseArt(a: unknown): Art | null {
  if (!a || typeof a !== "object") return null;
  const o = a as Record<string, unknown>;
  const hex = (v: unknown) => (typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v) ? v : "");
  const word = (v: unknown) => (typeof v === "string" && /^[a-z][a-z -]{0,23}$/i.test(v) && v !== "none" ? v : "");
  const art: Art = { ink: hex(o.ink), accent: hex(o.accent), orn: hex(o.orn), leafInk: hex(o.leafInk),
    leaf: word(o.leaf), flower: word(o.flower), texture: word(o.texture), pattern: word(o.pattern), look: "" };
  art.look = lookText(o.look, art);
  if (!art.ink || !art.accent) return null;
  const m = typeof o.ref === "string" ? /^data:(image\/(?:webp|png|jpeg));base64,([A-Za-z0-9+/=]{100,600000})$/.exec(o.ref) : null;
  if (m) { art.refType = m[1]; art.ref = m[2]; }
  const m2 = typeof o.ref2 === "string" ? /^data:(image\/(?:webp|png|jpeg));base64,([A-Za-z0-9+/=]{100,600000})$/.exec(o.ref2) : null;
  if (m2) { art.ref2Type = m2[1]; art.ref2 = m2[2]; } // вторая картинка: буквица (первая — виньетка)
  return art;
}
/* Вид орнамента сета словами — из настроек, по которым рисуются виньетки (густота, завиток, стебель, ягоды, цветы, текстура):
   чтобы модель рисовала не пару значков, а узор как у виньетки. Только числа и слова из коротких списков. */
function lookText(v: unknown, a: Art): string {
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const num = (k: string) => (typeof o[k] === "number" && isFinite(o[k] as number) ? (o[k] as number) : null);
  const pick = (k: string, list: string[]) => (typeof o[k] === "string" && list.includes(o[k] as string) ? (o[k] as string) : "");
  const d = num("density"), c = num("curl"), b = num("berries"), f = num("flowers");
  const stem = pick("stem", ["solid", "dotted", "beaded", "dashed", "double", "thorny"]);
  const detail = pick("detail", ["vein", "veins", "hatch", "inline"]);
  if (!a.leaf && !a.flower && !a.texture && !stem) return "";
  const vine = [d == null ? "" : d > 0.6 ? "dense" : d < 0.4 ? "airy" : "medium-dense",
    c == null ? "" : c > 0.5 ? "tightly curling" : c > 0.2 ? "gently curling" : "flowing"].filter(Boolean).join(", ");
  const parts = [stem && `a continuous ${vine ? vine + " " : ""}vine with a ${stem} stem`,
    a.leaf && `${a.leaf} leaves${detail ? ` with ${detail === "hatch" ? "hatching" : detail}` : ""}`,
    a.flower && `${f != null && f > 0.4 ? "many" : "a few"} ${a.flower} flowers`,
    b != null && b > 0.05 && `${b > 0.3 ? "many" : "a few"} round berries or dots`,
    a.texture && (stem ? `${a.texture} filling the gaps between them` : `a ${a.texture} texture`), a.pattern && `a ${a.pattern} pattern`].filter(Boolean);
  return parts.join(", ");
}
function artMotifText(a: Art): string {
  const parts = [a.leaf && `${a.leaf} leaves`, a.flower && `${a.flower} flowers`, a.texture && `a ${a.texture} texture`, a.pattern && `a ${a.pattern} pattern`].filter(Boolean);
  return parts.join(", ");
}

/* Набор вёрстки интерактива: рамка, веточки в углах и образцы элементов схемы (по макету panel-p26-scheme).
   Модель копирует его и строит игру внутри рамки. Меняя стиль интерактивов, правьте здесь. */

async function generateImage(prompt: string, size = "1024x1536"): Promise<ImageResult> {
  try {
    return await callOpenAIImage(prompt, size);
  } catch (e) {
    return { error: "Illustration error: " + (e instanceof Error ? e.message : String(e)), status: 500 };
  }
}

Deno.serve(async (req) => {
  const cors = corsHeaders(req);
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return err("Method not allowed", 405, cors);
  if (!OPENAI_API_KEY) return err("OPENAI_API_KEY secret is not set in Supabase", 500, cors);

  // Только вошедшие пользователи — иначе ключ выкачает любой аноним
  const supa = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_ANON_KEY")!,
    { global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } } },
  );
  const { data: { user } } = await supa.auth.getUser();
  if (!user) return err("Sign in required", 401, cors);

  const body = await req.json().catch(() => ({}));

  // заявка на платную версию — квота на неё не действует
  if (body.action === "upgrade") {
    const message = String(body.message ?? "").slice(0, 500);
    const { error } = await supa.from("upgrade_requests")
      .insert({ email: user.email, message });
    if (error) return err("Could not save the request: " + error.message, 500, cors);

    // письмо владельцу через Resend; сбой почты не роняет заявку — она уже в таблице
    const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
    const NOTIFY_EMAIL = Deno.env.get("NOTIFY_EMAIL") ?? "";
    if (RESEND_API_KEY && NOTIFY_EMAIL) {
      try {
        const r = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${RESEND_API_KEY}` },
          body: JSON.stringify({
            from: "Reymont <onboarding@resend.dev>",
            to: [NOTIFY_EMAIL],
            subject: "Reymont Premium — new upgrade request",
            text: `New Reymont Premium request ($10/month)\n\nFrom: ${user.email}\nUser id: ${user.id}\nMessage: ${message}\nTime: ${new Date().toISOString()}\n\nAll requests: Supabase → Table Editor → upgrade_requests`,
          }),
        });
        if (!r.ok) console.error("resend:", r.status, await r.text());
      } catch (e) { console.error("resend:", e); }
    }
    return json({ ok: true }, 200, cors);
  }

  // Короткое название визуализации страницы (диаграмма, игра, иллюстрация): цитата, действие или персонаж.
  // Дешёвый текстовый запрос, вне квоты генераций.
  if (body.action === "title") {
    const kind = String(body.kind ?? "visual").slice(0, 30);
    const text = String(body.text ?? "").slice(0, 3000);
    const lang = String(body.lang ?? "English").slice(0, 30);
    if (!text.trim()) return err("No text", 400, cors);
    const sys = `Give a short title, 2 to 6 words, for a ${kind} made from a book passage. ` +
      `Name the most telling thing in the passage: a short quote, the key action, or the main character. ` +
      `Write it in ${lang}; a short quote may stay in the original language. ` +
      `Output ONLY the title: no quotation marks around it, no final period, no explanations.`;
    const r = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${OPENAI_API_KEY}` },
      body: JSON.stringify({
        model: TEXT_MODEL, reasoning_effort: "low", max_completion_tokens: 1500,
        messages: [{ role: "system", content: sys }, { role: "user", content: `<passage>${text}</passage>` }],
      }),
    });
    await logOpenAIFailure("title", TEXT_MODEL, r);
    if (!r.ok) return err("Title failed: " + (await r.text()).slice(0, 300), 502, cors);
    const j = await r.json();
    const title = String(j.choices?.[0]?.message?.content ?? "").trim().split("\n")[0]
      .replace(/^["'«»„“”]+|["'«»„“”.]+$/g, "").trim().slice(0, 80);
    if (!title) return err("Empty title", 502, cors);
    return json({ title }, 200, cors);
  }

  // Premium-статус и счётчик бесплатных генераций для клиента; диаграммы/интерактив — в общем лимите.
  if (body.action === "me" || body.action === "diagram" || body.action === "diagram_html" || body.action === "diagram_html_improve") {
    const { data: pro } = await supa.from("pro_users").select("user_id").eq("user_id", user.id).maybeSingle();
    const used = await getVisualUsed(user.id);
    if (body.action === "me") {
      const anon = !!user.is_anonymous;
      const hlUsed = pro ? 0 : await getUsage(user.id, "hl", anon ? "anon" : dayKey());
      return json({ pro: !!pro, anon, used, limit: VISUAL_QUOTA_LIMIT,
        hlUsed, hlLimit: anon ? ANON_FREE_HIGHLIGHTS : FREE_HIGHLIGHTS }, 200, cors);
    }
    if (!pro) {
      if (user.is_anonymous) return err("Sign in with email to generate diagrams", 403, cors);
      if (used >= VISUAL_QUOTA_LIMIT) return err(`You’ve used your ${VISUAL_QUOTA_LIMIT} free generations`, 402, cors);
    }
    const countIt = async () => { if (!pro) await bumpVisual(user.id); };

    // Один запрос — одна диаграмма: без стрима, без ретраев и без цепочек вызовов.
    const pageText = String(body.text ?? "").slice(0, 4000);
    const title = String(body.title ?? "").slice(0, 200);
    const author = String(body.author ?? "").slice(0, 200);
    const lang = String(body.lang ?? "English").slice(0, 30);
    if (!pageText.trim()) return err("No text", 400, cors);
    // Цель чтения («Reading focus» книги) — направляет выбор и подписи; в сам результат её не пишем.
    const readerGoal = String(body.goal ?? "").slice(0, 500).trim();
    const goalLine = readerGoal ? ` The reader's goal for this book (let it guide what you pick and label; never write it out): ${readerGoal}. ` : "";
    const userMsg = `Book: "${title}"${author ? " by " + author : ""}\n<passage>${pageText}</passage>`;
    if (body.action === "diagram_html" || body.action === "diagram_html_improve") {
      // Название книги модели не передаём: стоит его назвать — и оно оказывается в заголовке.
      const userMsgHtml = `<passage>${pageText}</passage>`;
      // Custom: читатель сам описал, что построить — свой короткий промпт, без стиля книги и её картинок.
      const customReq = String(body.custom ?? "").slice(0, 1000).trim();
      const art = customReq ? null : parseArt(body.art);
      const artMotif = art ? artMotifText(art) : "";
      // Интерактивная версия: один самодостаточный HTML-документ. Клиент запускает его в
      // изолированной рамке (sandbox без allow-same-origin + CSP без сети), поэтому внешних
      // ресурсов в нём быть не должно.
      // Ни шаблона, ни перечня механик: с примером или списком модель раз за разом делает первый вариант.
      const sysHtml =
        `Turn the passage from a book into ONE small self-contained interactive HTML piece about THIS passage — something the reader explores or plays with, not reads. ` +
        `Invent its form from the passage itself: ask what is most alive in it — what happens, but also the relationships, emotions, hidden subtext, meanings and symbols — and what would make the reader see it anew, and build that — every passage should get a different idea, never a stock quiz. ` +
        `You may use what you know about the whole book to give context, but what happens in this passage comes only from the passage. ` +
        `It has a one-line prompt at the top, a real action for the reader, immediate quiet feedback, and somewhere it shows the line from the passage it is about. ` +
        `The page fills the whole panel height: html and body height 100%, a column — the prompt on top, the main SVG field filling the remaining height (flex: 1), below it only what is needed; no page scroll at heights from 600px up. ` +
        `Frame: a single thin rule in var(--orn) inset about 7px inside the main field; no other border. ` +
        `Background: the page is transparent — the app paints the background behind it. Never set a background colour on html, body, the field or full-size wrappers; only small elements may have their own fill. ` +
        `Drawing stays schematic: never draw anything realistically, no faces, anatomy, perspective, clip-art or emoji. No gradients, no shadows, no glow, no rounded cards, no filled or dark buttons. ` +
        `Colours come from the book's ornament set and the reader's theme, and change with them: write every colour ONLY as these CSS variables, never as hex, rgb or colour names — ` +
        `var(--ink) text and lines, var(--quiet) secondary text, var(--accent) the highlight, var(--deep) darker accent, var(--tint) pale accent fill, var(--band) pale area fill, var(--axis) thin guides, var(--leaf) and var(--leaf-fill) ornament greens, var(--orn) ornament, var(--paper) page colour for small fills. ` +
        (art ? `Right now they are: ink ${art.ink}, accent ${art.accent}, ornament ${art.orn}${art.leafInk ? `, leaf ${art.leafInk}` : ""}. ` : "") +
        `The app defines these variables — do not define them yourself. ` +
        `Type: every text uses font-family: var(--serif) — the book's font, set by the app; load no fonts. At most THREE text styles in the whole piece, reused everywhere: main text (about 19px, var(--ink)), secondary (16px, var(--quiet)) and, if needed, a third; any two styles differ in at most TWO properties (size, colour, italic, weight) — never size and colour and italic at once. No bold, no capitals for emphasis. Controls are plain typography (text with an underline when active, at least 44px to tap, visible keyboard focus); quiet transitions about 0.3s, respect prefers-reduced-motion. ` +
        `Decoration: ${art?.ref ? (art.ref2 ? "the two attached images (PNG) are this book's ornament — its vignette and its initial, in the current set and colours. " : "the attached image (PNG) is this book's ornament — its vignette or initial in the current set and colours. ") + "Take from them the motifs, their rhythm and density; " : ""}draw an ornament of your own in SVG in that manner — in ONE place only, thin and quiet, so it never competes with the content: woven into a line or shape of the piece itself, or one band along an edge. Different every time. ` +
        (art ? `${art.look ? `The book's ornament: ${art.look}. ` : artMotif ? `The book's ornament: ${artMotif}. ` : ""}Never copy the picture, no <img>. ` : "") +
        `Restraint: one idea, one field. The reader acts by tapping things inside the SVG field itself — no step buttons, no next/back, no separate rows of chips or words. Below the field at most three short lines: the passage line, its translation, one sentence of feedback (under ~15 words). The prompt at the top is in the reader's language only. Every mark must carry meaning; if two elements say the same thing, or a line just decorates, delete it. Before answering, count the visible text blocks and controls; if there are more than five, cut. ` +
        `Technical: inline SVG + CSS + vanilla JS; no external resources. The d3 library (v7) is already loaded as the global "d3" — do not import or load it. ` +
        `No drag and drop of any kind (it does not work on phones): no dragging, no d3.drag, no HTML5 drag-and-drop, no pointermove-follow; taps and clicks only. ` +
        `Shown in a narrow side panel (about 400–600px wide, usually 480): works from 320 to 900px wide, no horizontal scroll; base text at least 18px, labels at least 16px. ` +
        `No title or caption naming the book, author or passage. ` +
        `Output ONLY the full HTML starting with <!doctype html>, no markdown. ` +
        `Language: write the content in the original language of the passage and put its translation into ${lang}${lang.toLowerCase() === "english" ? "" : " (not English)"} next to it, always in the same style: smaller, in var(--quiet), never italic. ` +
        `Interface words (buttons, hints, feedback) are in ${lang}. Proper names need no translation. If the passage is already in ${lang}, write everything once, with no translations. ` +
        `Up to about 400 lines. Before answering, reread the script line by line as a JS parser would: one syntax error (a typo like .attr('a':'b'), an unclosed bracket or quote) stops the whole script and leaves an empty field, so the code must run with no errors.` + goalLine;
      // Доработка по отзыву читателя (👎): модель получает текущий код и жалобу и возвращает улучшенный
      // документ целиком. Один запрос, без цепочек.
      const improve = body.action === "diagram_html_improve";
      const currentHtml = improve ? String(body.html ?? "").slice(0, 60000) : "";
      const feedback = improve ? String(body.feedback ?? "").slice(0, 800) : "";
      if (improve && !currentHtml) return err("No interactive code to improve", 400, cors);
      const sysBase = improve
        ? sysHtml + ` You are given the CURRENT version of the document and the reader's feedback on it. ` +
          `If the current document has a title, kicker, subtitle or any text naming the book or describing the passage, REMOVE it. ` +
          `Return an improved COMPLETE document that fixes what the reader disliked (if the feedback is empty, fix the most obvious weaknesses: ` +
          `emptiness, unreadable text, broken interactions, weak layout). Also bring it in line with the rules above (colours and font only through the variables). Keep what already works. The same hard rules apply.`
        : sysHtml;
      // Custom — только суть: HTML-визуализация по просьбе читателя, сеть есть, не больше трёх начертаний, минимализм.
      const sysCustom =
        `Build ONE HTML page: a visualisation that does what the reader asks. ` +
        (title ? `The book is "${title}"${author ? " by " + author : ""}; the passage the reader is on is attached. ` : "The passage the reader is on is attached. ") +
        `If the request is about more than this passage, answer it for the whole work, from what you know of the book. ` +
        `The page may load libraries and data over https (public CDNs and the like). ` +
        `For map tiles use https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x} (note {y} before {x}; attribution "Tiles © Esri"); ` +
        `never tile.openstreetmap.org or CARTO — they refuse this frame. Links open in a new tab (target="_blank"). ` +
        `It fills its frame (html and body height 100%), in a side panel about 480px wide; html and body background transparent. ` +
        `Fonts and colours only through these CSS variables, already defined: var(--serif) for text, var(--sans) for small labels and controls; ` +
        `var(--ink) text, var(--quiet) secondary text, var(--accent) the one highlight colour, var(--paper) the background behind the page. ` +
        `Readable sizes: body text at least 17px, the smallest label at least 14px. ` +
        `Minimal: at most three text styles, nothing that does not carry meaning. ` +
        `Text in ${lang}. Output ONLY the full HTML starting with <!doctype html>, no markdown.` +
        `\n<reader_request>${customReq}</reader_request>`;
      const sysFinal = customReq
        ? sysCustom + (improve ? ` You are given the CURRENT version and the reader's feedback: return an improved COMPLETE page that fixes what they disliked, keeping what works.` : "")
        : sysBase;
      const inputFinal = improve
        ? `${userMsgHtml}\n<reader_feedback>${feedback || "(no comment — improve the visualisation in general)"}</reader_feedback>\n<current_html>${currentHtml}</current_html>`
        : userMsgHtml;
      // образец стиля: буквица книги из запроса (её сет и краски), иначе — общий лист буквиц (или null)
      const styleRef = customReq ? null : (art?.ref ?? (await getStyleRef()));
      const refType = (art?.refType ?? "image/jpeg") as "image/jpeg" | "image/png" | "image/webp";
      const clean = (t: string) => t.trim().replace(/^```(?:html)?\s*/i, "").replace(/```\s*$/, "").trim().slice(0, 80000);

      // Провайдер интерактива: секрет INTERACTIVE_PROVIDER ("anthropic" по умолчанию | "openai" — прежний путь
      // через OpenAI остаётся в коде и включается этим секретом); запрос может переопределить полем provider.
      // Значение секрета читаем терпимо (регистр, пробелы): всё, что не "openai", — это Claude.
      const provider = ["openai", "anthropic"].includes(String(body.provider))
        ? String(body.provider)
        : ((Deno.env.get("INTERACTIVE_PROVIDER") ?? "").trim().toLowerCase() === "openai" ? "openai" : "anthropic");
      if (provider === "anthropic") {
        const ANTHROPIC_API_KEY = Deno.env.get("ANTHROPIC_API_KEY") ?? "";
        if (!ANTHROPIC_API_KEY) return err("ANTHROPIC_API_KEY secret is not set in Supabase", 500, cors);
        const claudeModel = Deno.env.get("ANTHROPIC_MODEL") ?? "claude-opus-5-5";
        try {
          const { default: Anthropic } = await import("npm:@anthropic-ai/sdk");
          const claude = new Anthropic({ apiKey: ANTHROPIC_API_KEY });
          // Стрим + finalMessage: ответ длинный, обычный запрос упёрся бы в HTTP-таймауты.
          // Мышление у Opus 5.5 всегда включено (параметр thinking не передаём), глубина — через effort.
          // Серверные fallbacks включены по умолчанию (при отказе классификаторов запрос идёт на запасную модель);
          // отключить: секрет ANTHROPIC_FALLBACKS=off.
          const useFallbacks = (Deno.env.get("ANTHROPIC_FALLBACKS") ?? "on") !== "off";
          const stream = claude.beta.messages.stream({
            model: claudeModel,
            max_tokens: 16000,
            output_config: { effort: "medium" },
            system: sysFinal,
            messages: [{ role: "user", content: styleRef
              ? [{ type: "image" as const, source: { type: "base64" as const, media_type: refType, data: styleRef } },
                 ...(art?.ref2 ? [{ type: "image" as const, source: { type: "base64" as const, media_type: art.ref2Type as "image/png", data: art.ref2 } }] : []),
                 { type: "text" as const, text: inputFinal }]
              : inputFinal }],
            ...(useFallbacks ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" } : {}),
          });
          const msg = await stream.finalMessage();
          if (msg.stop_reason === "refusal") return err("Claude declined this request (" + (msg.stop_details?.category ?? "refusal") + ")", 502, cors);
          if (msg.stop_reason === "max_tokens") return err("Claude's answer was cut off — try again", 502, cors);
          const html = clean(msg.content.filter((b: { type: string }) => b.type === "text").map((b: { text: string }) => b.text).join(""));
          if (!/<html|<!doctype/i.test(html)) return err("Empty interactive diagram", 502, cors);
          console.log(`[interactive] ${body.action} ok: provider=anthropic model=${msg.model ?? claudeModel} html=${html.length} chars style_ref=${!!styleRef}` + (improve ? ` feedback=${JSON.stringify(feedback)} unchanged=${html === currentHtml.trim()}` : ""));
          await countIt();
          return json({ html, model: msg.model ?? claudeModel, prompt: customReq ? "custom" : "game", provider: "anthropic" }, 200, cors);
        } catch (e) {
          const m = e instanceof Error ? e.message : String(e);
          console.error(`[anthropic] ${body.action} FAILED: model=${claudeModel} key=…${ANTHROPIC_API_KEY.slice(-4)} error=${m.slice(0, 500)}`);
          return err(`Interactive diagram failed (Claude ${claudeModel}): ${m.slice(0, 300)}`, 502, cors);
        }
      }
      const htmlModel = Deno.env.get("INTERACTIVE_MODEL") ?? "gpt-5.6-luna";
      // Без тихих откатов на более слабую модель: если id модели неверный или недоступен ключу,
      // клиент увидит настоящую ошибку OpenAI, а не молча получит худший результат.
      const rr = await fetch("https://api.openai.com/v1/responses", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${OPENAI_API_KEY}` },
        body: JSON.stringify({
          model: htmlModel, instructions: sysFinal, max_output_tokens: 12000,
          input: styleRef
            ? [{ role: "user", content: [{ type: "input_image", image_url: `data:${refType};base64,${styleRef}` },
                ...(art?.ref2 ? [{ type: "input_image", image_url: `data:${art.ref2Type};base64,${art.ref2}` }] : []), { type: "input_text", text: inputFinal }] }]
            : inputFinal,
          ...(/^(gpt-5|o\d)/.test(htmlModel) ? { reasoning: { effort: "low" } } : {}),
        }),
      });
      if (!rr.ok) {
        const t = (await rr.text()).slice(0, 300);
        console.error(`[openai] diagram_html FAILED: status=${rr.status} model=${htmlModel} key=…${OPENAI_API_KEY.slice(-4)} body=${t}`);
        return err(`Interactive diagram failed (model ${htmlModel}): ${t}`, 502, cors);
      }
      const jr = await rr.json();
      const parts: string[] = [];
      for (const item of jr.output ?? []) {
        if (item.type === "message") for (const c of item.content ?? []) if (c.type === "output_text") parts.push(c.text);
      }
      const html = clean(parts.join(""));
      if (!/<html|<!doctype/i.test(html)) return err("Empty interactive diagram", 502, cors);
      console.log(`[interactive] ${body.action} ok: model=${htmlModel} html=${html.length} chars style_ref=${!!styleRef}` + (improve ? ` feedback=${JSON.stringify(feedback)} unchanged=${html === currentHtml.trim()}` : ""));
      await countIt();
      return json({ html, model: htmlModel, prompt: customReq ? "custom" : "game", provider: "openai" }, 200, cors);
    }
    const sys =
      `Turn the passage from a book into ONE small Mermaid diagram: a scene (flowchart with subgraphs), who does or says what to whom (sequenceDiagram), or a sequence of events (a top-to-bottom flowchart chain). ` +
      `Output ONLY valid Mermaid code — no fences, comments or explanations. ` +
      `Vertical format: it is shown in a narrow, tall side panel (about 480px wide), so it must be taller than wide. A flowchart is always "flowchart TD", subgraphs stack top to bottom (never "direction LR"), at most 3 nodes side by side on any level; never use timeline. A sequenceDiagram has at most 4 participants. Keep labels short so nodes stay narrow. ` +
      `At most 12 nodes, at most 5 characters, at most 10 messages of up to 6 words each, retold in your own words. Every sequenceDiagram message has non-empty text after the colon. ` +
      `Every id is unique, short ASCII, with no spaces; a subgraph never shares an id with a node. Every label is in double quotes, with no HTML, parentheses or quotes inside. No click, link or style directives. ` +
      `Language: each label is the original text of the passage, then " · ", then its translation into ${lang}${lang.toLowerCase() === "english" ? "" : " (not English)"}. ` +
      `Names of characters and places are not translated. If the passage is already in ${lang}, write each label once. ` +
      `Use only what the passage says. Every node and arrow carries information: specific names, places and objects, no "Start", "End" or "Scene". ` +
      goalLine;
    // «Перерисовать» с уточнением читателя: пожелание важнее умолчаний (но формат и правила Mermaid выше — в силе).
    const dgFeedback = String(body.feedback ?? "").slice(0, 800).trim();
    const dgMsg = dgFeedback
      ? `${userMsg}\n<reader_feedback>The reader redraws the diagram for this passage and asks: ${dgFeedback}</reader_feedback>\nFollow the reader's request while keeping all the format rules.`
      : userMsg;
    if (dgFeedback) console.log(`[diagram] redraw feedback=${JSON.stringify(dgFeedback)}`);
    const r = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${OPENAI_API_KEY}` },
      body: JSON.stringify({
        model: TEXT_MODEL, reasoning_effort: "low", max_completion_tokens: 3000,
        messages: [{ role: "system", content: sys }, { role: "user", content: dgMsg }],
      }),
    });
    await logOpenAIFailure("diagram", TEXT_MODEL, r);
    if (!r.ok) return err("Diagram generation failed: " + (await r.text()).slice(0, 300), 502, cors);
    const j = await r.json();
    let code = String(j.choices?.[0]?.message?.content ?? "").trim();
    code = code.replace(/^```(?:mermaid)?\s*/i, "").replace(/```\s*$/, "").trim();
    if (!code) return err("Empty diagram", 502, cors);
    await countIt();
    return json({ code }, 200, cors);
  }

  // AI-иллюстрации и обложки — вне общей квоты (проверяем до неё).
  // Для книг из каталога (CURATED_BOOK_IDS) — только владелец, результат общий для всех.
  // Для книг, которые читатель добавил сам, — доступно любому вошедшему пользователю.
  if (body.action === "illustrate" || body.action === "illustrate_cover") {
    // Картинки стоят дороже текста — анонимной сессии (см. ниже) их не даём вообще,
    // только настоящий e-mail-аккаунт.
    if (user.is_anonymous) return err("Sign in with email to generate illustrations", 403, cors);
    const isCurated = CURATED_BOOK_IDS.has(String(body.bookId ?? ""));
    if (isCurated) {
      const ILLUSTRATOR_EMAIL = (Deno.env.get("ILLUSTRATOR_EMAIL") ?? "").toLowerCase();
      if (!ILLUSTRATOR_EMAIL || (user.email ?? "").toLowerCase() !== ILLUSTRATOR_EMAIL) {
        return err("Illustrations for the built-in library are curated by the Reymont team only", 403, cors);
      }
    }
    // Каждый образ стоит денег (gpt-image-2) — бесплатным VISUAL_QUOTA_LIMIT генераций на всё вместе, Premium без лимита.
    const { data: proRow } = await supa.from("pro_users").select("user_id").eq("user_id", user.id).maybeSingle();
    const countsToQuota = !isCurated && !proRow;
    if (countsToQuota && (await getVisualUsed(user.id)) >= VISUAL_QUOTA_LIMIT) {
      return err(`You’ve used your ${VISUAL_QUOTA_LIMIT} free generations`, 402, cors);
    }
    const title = String(body.title ?? "").slice(0, 200);
    const author = String(body.author ?? "").slice(0, 200);

    let prompt: string;
    if (body.action === "illustrate") {
      const text = String(body.text ?? "").slice(0, 2000);
      const para = String(body.para ?? "").slice(0, 3000);
      const chapter = String(body.chapter ?? "").slice(0, 200);
      if (!text) return err("No text", 400, cors);
      console.log("illustrate: chapter=", JSON.stringify(chapter), "| para=", JSON.stringify(para.slice(0, 200)) + "…");
      prompt = `illustrate me this scene from the book "${title}"${author ? " by " + author : ""}` +
        `${chapter ? ` (from the chapter/section "${chapter}")` : ""}.\n` +
        `Depicted moment (the reader's highlighted text): "${text}"\n` +
        (para ? `Context — a couple of paragraphs before and after the highlighted moment:\n"""${para}"""\n` : "") +
        `Words from the book in the image: label the key people, places and objects with their exact words from the passage (names and nouns as written there, in the original language), ` +
        `and add one short quotation from the highlighted text or its context (up to about 8 words) as a caption. Copy every word letter for letter, with all diacritics (ą, ę, ł, ś, ż…); never translate, paraphrase or invent words. ` +
        `Lettering: a classic book serif or small caps, small and sparse, set right next to what it names or in a caption line or ribbon, part of the composition. ` +
        `No other text: no titles, speech bubbles, signs with invented words or watermarks.\n` +
        `Use ${ILLUS_STYLES[String(body.style)] ?? ILLUS_STYLES.artnouveau}` + illusArtLine(String(body.style), parseArt(body.art));
      // Цель чтения («Reading focus» книги): что читателю важно — от неё зависит, что показать и подписать.
      const ilGoal = String(body.goal ?? "").slice(0, 500).trim();
      if (ilGoal) prompt += `\nThe reader's goal for this book (let it guide what the picture shows and labels; never write it in the image): ${ilGoal}`;
      // «Перерисовать» с уточнением читателя — оно важнее всего остального в описании сцены.
      const ilFeedback = String(body.feedback ?? "").slice(0, 800).trim();
      if (ilFeedback) {
        prompt += `\nThe reader is redrawing this illustration and asks (follow this above everything else): ${ilFeedback}`;
        console.log(`[illustrate] redraw feedback=${JSON.stringify(ilFeedback)}`);
      }
    } else {
      if (!title) return err("No title", 400, cors);
      const customPrompt = String(body.customPrompt ?? "").slice(0, 500).trim();
      // Без явного промпта одно и то же название/автор каждый раз давали очень похожую
      // картинку — теперь читатель сам описывает сцену, вместо фиксированной формулировки.
      const sceneLine = customPrompt
        ? `Depicted scene: ${customPrompt}\n`
        : `Capture the overall mood, setting and themes of the book in a single evocative scene — the essence, not a specific plot spoiler.\n`;
      prompt = `Book cover illustration for the classic novel "${title}"${author ? " by " + author : ""}.\n` +
        sceneLine +
        `Portrait orientation suited for a book cover.\n` +
        `Render the title "${title}" as elegant, legible typography near the top of the cover` +
        (author ? `, and the author name "${author}" in smaller type near the bottom` : "") +
        `, in a style fitting a fin-de-siècle Polish edition (serif lettering, no modern fonts). ` +
        `No other text, captions or watermarks in the image.`;
    }

    // и сцены, и обложки — вертикальные (2:3)
    const result = await generateImage(prompt, "1024x1536");
    if (result.error) return err(result.error, result.status ?? 500, cors);
    if (!result.b64) return err("No image returned", 502, cors);

    // Счётчик — сразу после успешной генерации, деньги уже потрачены независимо от аплоада ниже.
    if (countsToQuota) await bumpVisual(user.id);

    const path = body.action === "illustrate"
      ? `${user.id}/notes/${String(body.noteId ?? "unknown").replace(/[^a-zA-Z0-9_-]/g, "")}.png`
      : `${user.id}/covers/${String(body.bookId ?? "unknown").replace(/[^a-zA-Z0-9_-]/g, "")}.png`;
    const upload = await uploadIllustration(path, result.b64);
    if (upload.error) return err(upload.error, 500, cors);

    // Обложка из каталога — сохраняем в общую таблицу, чтобы её видели все читатели,
    // не только тот, кто нажал «сгенерировать».
    if (isCurated && body.action === "illustrate_cover" && upload.url) {
      const { error: covErr } = await storageAdmin().from("curated_covers")
        .upsert({ id: String(body.bookId), url: upload.url, updated_at: new Date().toISOString() });
      if (covErr) console.error("curated_covers upsert failed:", covErr.message);
    }

    return json({ url: upload.url }, 200, cors);
  }

  // Лимит хайлайтов с AI (перевод и чат о хайлайте). Анонимная Supabase-сессия (Authentication → Sign In /
  // Providers → Allow anonymous sign-ins) — ANON_FREE_HIGHLIGHTS переводов всего, плюс ANON_IP_DAILY в день на IP;
  // бесплатный аккаунт — FREE_HIGHLIGHTS в день (402 → пейволл). После входа по e-mail тот же auth.uid(),
  // но другой период ("anon" → день), так что дневной лимит начинается сразу.
  const anon = !!user.is_anonymous;
  const { data: hlPro } = anon ? { data: null } : await supa.from("pro_users").select("user_id").eq("user_id", user.id).maybeSingle();
  const hlPeriod = anon ? "anon" : dayKey();
  const hlLimit = anon ? ANON_FREE_HIGHLIGHTS : FREE_HIGHLIGHTS;
  const hlUsed = hlPro ? 0 : await getUsage(user.id, "hl", hlPeriod);
  const ipKey = anon ? await ipSubject(req) : "";
  if (!hlPro && hlUsed >= hlLimit) {
    if (anon) return err("You've used your free highlights — sign in with email to keep translating", 403, cors);
    return err("You’ve used today’s free explanations", 402, cors);
  }
  if (ipKey && (await getUsage(ipKey, "hl", dayKey())) >= ANON_IP_DAILY) {
    return err("You've used your free highlights — sign in with email to keep translating", 403, cors);
  }

  const text = String(body.text ?? "").slice(0, 3000);
  const para = String(body.para ?? "").slice(0, 1500);
  const lang = String(body.lang ?? "English").slice(0, 30);
  const extra = String(body.extra ?? "").slice(0, 500);
  if (!text) return err("No text", 400, cors);

  // Продолжение разговора о хайлайте (чат). Контекст целиком собирается здесь: книга, выделение, окружающий
  // текст, уже данный перевод, постоянная инструкция читателя и вся (обрезанная по размеру) переписка —
  // иначе ответы получаются «обезвреженными» и не помнят, о чём шла речь. Анонимным не даём (дорого).
  if (body.action === "chat") {
    if (user.is_anonymous) return err("Sign in with email to continue the conversation", 403, cors);
    const title = String(body.title ?? "").slice(0, 200);
    const author = String(body.author ?? "").slice(0, 200);
    const chapter = String(body.chapter ?? "").slice(0, 200);
    const wide = String(body.wide ?? "").slice(0, 5000);
    const translation = String(body.translation ?? "").slice(0, 3000);
    const msgs = (Array.isArray(body.messages) ? body.messages : []).slice(-24)
      .map((m: { role?: string; content?: unknown }) => ({ role: m?.role === "assistant" ? "assistant" : "user", content: String(m?.content ?? "").slice(0, 4000) }))
      .filter((m: { content: string }) => m.content.trim());
    if (!msgs.length || msgs[msgs.length - 1].role !== "user") return err("No question", 400, cors);
    // Что открыто в панели рядом с текстом: интерактив (его код — подписи и данные) или иллюстрация.
    const vis = body.visual && typeof body.visual === "object" ? body.visual : null;
    const visKind = vis ? String(vis.kind ?? "").slice(0, 40) : "";
    const visTitle = vis ? String(vis.title ?? "").slice(0, 200) : "";
    const visReq = vis ? String(vis.request ?? "").slice(0, 1000) : "";
    const visCode = vis ? String(vis.code ?? "").slice(0, 15000) : "";
    const visBlock = vis
      ? `\n<shown_in_panel kind="${visKind}"${visTitle ? ` title="${visTitle.replace(/"/g, "'")}"` : ""}>` +
        (visReq ? `\n<reader_request>${visReq}</reader_request>` : "") +
        (visCode ? `\n<code>${visCode}</code>` : "") + `\n</shown_in_panel>`
      : "";
    const visNote = vis
      ? ` Next to the text the reader sees a ${visKind} the app built for them (in <shown_in_panel>; for an interactive, its code — read its labels, data and texts as what the reader sees). ` +
        `When the reader says "this", "here", "the map" and the like, they usually mean it. If it is about the place, people or facts in it, say plainly what is true to the book and to reality and what the piece simplified or got wrong. Never mention code, HTML or scripts.`
      : "";
    const pageOnly = body.page === true;
    const sysChat = `You are a learned, candid literary companion discussing a passage from the book "${title}"${author ? " by " + author : ""}${chapter ? " (chapter: " + chapter + ")" : ""} with a reader who is reading it right now. ` +
      `Reply in ${lang}. You have the full picture below — use it instead of asking the reader to repeat anything. ` +
      `Be substantive and specific: explain meaning, nuance, tone, dialect and archaisms, etymology, historical, social and cultural background, allusions, character motives and what the author is doing stylistically; ` +
      `compare alternative translations when relevant; quote short snippets of the original when it helps. ` +
      `No generic filler, no flattery, no restating the question, no refusing to engage with the text. If you are not sure about a fact, say so plainly rather than inventing it. ` +
      `Keep answers focused (usually one to three short paragraphs) unless the reader asks for depth. Stay consistent with what was already said earlier in this conversation. ` +
      `You may use Markdown. When the reader wants to SEE something real (how a place, building, street, object, costume or person looked), show photos: ` +
      `put a line [photos: <short Wikimedia Commons search query>] — the app replaces it with matching pictures from Wikimedia Commons. ` +
      `Make the query specific and in the language Commons files are usually named in (e.g. "Piotrkowska Street Łódź 1900", "Poznański Palace Łódź"); up to three such lines, each followed or preceded by a sentence on what to look at. ` +
      `Never write image URLs yourself and never send the reader to search for pictures elsewhere instead of showing them.` + visNote +
      (extra ? `\nStanding instruction from the reader for this book (apply it when relevant, never quote it): ${extra}` : "") +
      (pageOnly ? `\n\n<page_on_screen>${text}</page_on_screen>` : `\n\n<highlight>${text}</highlight>`) +
      (para ? `\n<paragraph>${para}</paragraph>` : "") +
      (wide ? `\n<wider_context>${wide}</wider_context>` : "") +
      (translation ? `\n<translation_already_given>${translation}</translation_already_given>` : "") + visBlock;
    const chatModel = Deno.env.get("CHAT_MODEL") ?? Deno.env.get("INTERACTIVE_MODEL") ?? TEXT_MODEL;
    const rc = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${OPENAI_API_KEY}` },
      body: JSON.stringify({
        model: chatModel, stream: true, reasoning_effort: Deno.env.get("CHAT_EFFORT") ?? "low",
        messages: [{ role: "system", content: sysChat }, ...msgs],
      }),
    });
    await logOpenAIFailure("chat", chatModel, rc);
    return new Response(rc.body, { status: rc.status, headers: { ...cors, "Content-Type": "text/event-stream" } });
  }

  if (body.action === "translate") {
    console.log("translate: text=", JSON.stringify(text), "para=", JSON.stringify(para.slice(0, 80)), "lang=", lang, "extra=", JSON.stringify(extra));
    const sys = `You are an expert literary translator. Translate the text inside <text> tags into ${lang}. Output ONLY the translation, no comments, tags or quotes.` +
      (body.short
        ? ` Since the text is a single word or short phrase: first line — the best translation as used in this context; then a new line in parentheses with the part of speech and 2–4 alternative meanings in ${lang}, comma-separated.`
        : " Preserve the tone and style of the original.") +
      (para ? " A <context> tag contains the surrounding paragraph — use it only to disambiguate meaning; never translate or mention it." : "") +
      (extra ? ` A <reader_instruction> tag contains a standing instruction from the reader for this book. You must actively carry it out, not describe or repeat it: produce the actual analysis/content it asks for, as extra lines after the translation, each starting with "— ". Even if you are not fully certain (e.g. an obscure or dialectal word), give your best-effort informed answer rather than refusing or restating the instruction. Under no circumstances output the wording of the instruction itself, in any language — it is a private note to you, not part of the passage or the reply.` : "");
    const userMsg = (para ? `<text>${text}</text>\n<context>${para}</context>` : `<text>${text}</text>`) +
      (extra ? `\n<reader_instruction>${extra}</reader_instruction>` : "");
    console.log("translate: sys=", JSON.stringify(sys));
    console.log("translate: userMsg=", JSON.stringify(userMsg));
    const r = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${OPENAI_API_KEY}` },
      body: JSON.stringify({
        model: TEXT_MODEL, stream: true, reasoning_effort: "low",
        messages: [{ role: "system", content: sys }, { role: "user", content: userMsg }],
      }),
    });
    // пробрасываем поток SSE как есть — клиент уже умеет его читать
    await logOpenAIFailure("translate", TEXT_MODEL, r);
    // Счётчик — когда модель ответила; клиент получает остаток в заголовках (мягкие подсказки до стены).
    const quota: Record<string, string> = {};
    if (r.ok && !hlPro) {
      await bumpUsage(user.id, "hl", hlPeriod);
      if (ipKey) await bumpUsage(ipKey, "hl", dayKey());
      quota["x-rm-hl-used"] = String(hlUsed + 1);
      quota["x-rm-hl-limit"] = String(hlLimit);
    }
    return new Response(r.body, { status: r.status, headers: { ...cors, ...quota, "Content-Type": "text/event-stream" } });
  }

  return err("Unknown action", 400, cors);
});
