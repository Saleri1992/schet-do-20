// Supabase Edge Function: kid-monitor
// Приём событий из приложения, уведомления в Telegram, сводки для родительской панели.
//
// Secrets (Dashboard → Edge Functions → Secrets):
//   TELEGRAM_BOT_TOKEN   токен от @BotFather
//   TELEGRAM_CHAT_ID     ваш chat id (можно несколько через запятую)
//   PARENT_KEY           пароль родительской панели и cron
//   WATCH_NICKS          ники ребёнка через запятую (регистр не важен)
//   TG_WEBHOOK_SECRET    (необязательно) секрет вебхука Telegram
//   TZ_OFFSET_MIN        (необязательно) смещение часового пояса, по умолчанию 180 (МСК)
//   ALERT_LEAVE          (необязательно) "0" — не слать «ушёл из урока» сразу
//   ALERT_AWAY_MIN_SEC   (необязательно) с какой длительности слать «вернулся», по умолчанию 20
// JWT verification для функции нужно выключить (Telegram и sendBeacon не шлют JWT).

const SB_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const TG_TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";
const TG_CHATS = (Deno.env.get("TELEGRAM_CHAT_ID") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const PARENT_KEY = Deno.env.get("PARENT_KEY") ?? "";
const WATCH = (Deno.env.get("WATCH_NICKS") ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
const TG_SECRET = Deno.env.get("TG_WEBHOOK_SECRET") ?? "";
const TZ_MIN = Number(Deno.env.get("TZ_OFFSET_MIN") ?? "180") || 0;
const ALERT_LEAVE = (Deno.env.get("ALERT_LEAVE") ?? "1") !== "0";
const ALERT_AWAY_MIN_MS = (Number(Deno.env.get("ALERT_AWAY_MIN_SEC") ?? "20") || 20) * 1000;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" },
  });
}

function dbHeaders(extra: Record<string, string> = {}) {
  const h: Record<string, string> = { apikey: SB_KEY, "Content-Type": "application/json", ...extra };
  if (SB_KEY.startsWith("eyJ")) h.Authorization = `Bearer ${SB_KEY}`;
  return h;
}

type Ev = {
  id?: number;
  nick: string;
  device?: string;
  session?: string;
  type: string;
  at: string;
  screen?: string;
  run?: Record<string, unknown> | null;
  data?: Record<string, any>;
};

async function dbInsert(rows: Ev[]) {
  if (!rows.length) return;
  const res = await fetch(`${SB_URL}/rest/v1/kid_events`, {
    method: "POST",
    headers: dbHeaders({ Prefer: "return=minimal" }),
    body: JSON.stringify(rows),
  });
  if (!res.ok) throw new Error(`insert ${res.status}: ${await res.text()}`);
}

async function dbSelect(params: Record<string, string>, maxRows = 30000): Promise<Ev[]> {
  const out: Ev[] = [];
  const page = 1000;
  for (let offset = 0; offset < maxRows; offset += page) {
    const limit = Math.min(page, maxRows - offset);
    const qs = new URLSearchParams({ ...params, limit: String(limit), offset: String(offset) });
    const res = await fetch(`${SB_URL}/rest/v1/kid_events?${qs}`, { headers: dbHeaders() });
    if (!res.ok) throw new Error(`select ${res.status}: ${await res.text()}`);
    const rows = (await res.json()) as Ev[];
    out.push(...rows);
    if (rows.length < limit) break;
  }
  return out;
}

async function lastEvent(nick: string, type?: string, sinceIso?: string): Promise<Ev | null> {
  const p: Record<string, string> = {
    select: "type,at,data,run",
    nick: `eq.${nick}`,
    order: "at.desc",
  };
  if (type) p.type = `eq.${type}`;
  if (sinceIso) p.at = `gte.${sinceIso}`;
  const rows = await dbSelect(p, 1);
  return rows[0] ?? null;
}

// ---------- форматирование ----------

function esc(s: unknown) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function dur(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h) return `${h} ч ${String(m).padStart(2, "0")} мин`;
  if (m) return `${m} мин ${String(sec).padStart(2, "0")} с`;
  return `${sec} с`;
}

function localTime(iso: string) {
  const d = new Date(new Date(iso).getTime() + TZ_MIN * 60000);
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
}

function localDay(iso: string) {
  const d = new Date(new Date(iso).getTime() + TZ_MIN * 60000);
  return d.toISOString().slice(0, 10);
}

function dayStartUtc(daysBack: number) {
  const now = new Date(Date.now() + TZ_MIN * 60000);
  const local0 = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - daysBack * 86400000;
  return new Date(local0 - TZ_MIN * 60000);
}

const AWAY_RU: Record<string, string> = {
  hidden: "свернул / другая вкладка",
  blur: "другое окно или приложение",
  idle: "бездействие (не трогал экран)",
};

const SCREEN_RU: Record<string, string> = {
  home: "главная", game: "урок", result: "итоги", shop: "магазин", kingdom: "королевство",
  gallery: "галерея", sessions: "история", board: "топ", safe: "квест безопасности", ops: "OPS",
};

function lessonName(d: Record<string, any> | null | undefined) {
  if (!d) return "урок";
  const mode = d.modeName || d.mode || "";
  const lvl = d.levelName || (d.level != null ? `ур. ${d.level}` : "");
  return [mode, lvl].filter(Boolean).join(" · ") || "урок";
}

// ---------- Telegram ----------

async function tgSend(text: string, chats: string[] = TG_CHATS) {
  if (!TG_TOKEN || !chats.length) return;
  await Promise.all(chats.map((chat_id) =>
    fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id, text: text.slice(0, 4000), parse_mode: "HTML", disable_web_page_preview: true }),
    }).catch(() => null)
  ));
}

// ---------- приём событий ----------

async function handleTrack(body: any) {
  const nick = String(body.nick ?? "").trim().slice(0, 32).toLowerCase();
  if (!nick || !WATCH.includes(nick)) return json({ ok: true, ignored: true });
  const events = Array.isArray(body.events) ? body.events.slice(0, 200) : [];
  if (!events.length) return json({ ok: true });

  const nowIso = new Date().toISOString();
  const prevAny = await lastEvent(nick);
  const rows: Ev[] = events.map((e: any) => {
    let data = e && typeof e.data === "object" && e.data ? e.data : {};
    if (JSON.stringify(data).length > 8000) data = { truncated: true };
    const at = typeof e.at === "string" && !Number.isNaN(Date.parse(e.at)) ? e.at : nowIso;
    return {
      nick,
      device: String(body.device ?? "").slice(0, 40),
      session: String(body.session ?? "").slice(0, 40),
      type: String(e.type ?? "unknown").slice(0, 32),
      at,
      screen: String(e.screen ?? "").slice(0, 32),
      run: e.run && typeof e.run === "object" ? e.run : null,
      data,
    };
  });

  // антиспам для «ушёл из урока»: не чаще раза в 3 минуты
  let leaveAllowed = ALERT_LEAVE;
  if (leaveAllowed && rows.some((r) => r.type === "away_start")) {
    const recent = await lastEvent(nick, "away_start", new Date(Date.now() - 3 * 60000).toISOString());
    if (recent) leaveAllowed = false;
  }

  await dbInsert(rows);

  const msgs: string[] = [];
  for (const r of rows) {
    const d = r.data ?? {};
    if (r.type === "session_start") {
      const gap = prevAny ? Date.now() - Date.parse(prevAny.at) : Infinity;
      if (gap > 15 * 60000) msgs.push(`📱 <b>${esc(nick)}</b> открыл(а) приложение в ${localTime(r.at)}`);
    } else if (r.type === "run_end") {
      const pct = d.total ? Math.round((d.correct / d.total) * 100) : 0;
      const icon = d.correct === d.total ? "🏆" : pct >= 70 ? "✅" : "⚠️";
      let line = `${icon} <b>${esc(lessonName(d))}</b>: ${d.correct}/${d.total} (${pct}%) за ${dur(d.ms || 0)}`;
      if (d.grade != null) line += ` · оценка ${d.grade}`;
      if (d.battle) line += d.battleWin ? " · бой выигран" : " · бой проигран";
      if (d.timedOut) line += " · время вышло";
      line += `\n⏱ всего в уроке ${dur(d.wallMs || 0)}`;
      if (d.aways) line += `\n👀 отвлечений: ${d.aways} (вне урока ${dur(d.awayMs || 0)})`;
      else line += "\n👀 без отвлечений";
      if (d.slowestAnswerMs > 60000) line += `\n🐢 самый долгий ответ: ${dur(d.slowestAnswerMs)}`;
      const wrong = Array.isArray(d.wrong) ? d.wrong.slice(0, 5) : [];
      if (wrong.length) {
        line += "\n❌ ошибки:\n" + wrong.map((w: any) => `• ${esc(w.q)} → ответ ${esc(w.given)}, верно ${esc(w.right)}`).join("\n");
      }
      msgs.push(line);
    } else if (r.type === "run_abort") {
      const where = String(d.reason || "").replace(/^left_to_/, "");
      const whereRu = d.reason === "page_closed" ? "закрыл приложение" : `ушёл в «${SCREEN_RU[where] || where}»`;
      msgs.push(`⛔ Бросил <b>${esc(lessonName(d))}</b> на ${d.answered ?? 0}/10 (верно ${d.correct ?? 0}) — ${whereRu}`);
    } else if (r.type === "away_start" && leaveAllowed) {
      const run = r.run as any;
      msgs.push(`⏸ Ушёл из урока <b>${esc(lessonName(run))}</b>${run?.step ? `, вопрос ${run.step}` : ""}: ${esc(AWAY_RU[d.kind] || d.kind)}`);
    } else if (r.type === "away" && d.inRun && (d.ms || 0) >= ALERT_AWAY_MIN_MS) {
      msgs.push(`▶️ Вернулся в урок через <b>${dur(d.ms)}</b> (${esc(AWAY_RU[d.kind] || d.kind)})`);
    }
  }
  if (msgs.length) await tgSend(msgs.join("\n\n"));
  return json({ ok: true, stored: rows.length });
}

// ---------- отчёт ----------

type Report = ReturnType<typeof buildReport>;

function buildReport(nick: string, evs: Ev[], from: Date, to: Date) {
  const t = { visibleMs: 0, activeMs: 0, hiddenMs: 0, blurMs: 0, idleMs: 0, runMs: 0, runActiveMs: 0 };
  const sessions = new Set<string>();
  const devices = new Set<string>();
  const days: Record<string, { activeMs: number; visibleMs: number; runs: number; correct: number; total: number; aways: number; awayMs: number }> = {};
  const byLesson: Record<string, { name: string; runs: number; correct: number; total: number; ms: number; perfect: number; aways: number; aborted: number }> = {};
  const runs: any[] = [];
  const aways: any[] = [];
  const mistakes: Record<string, { q: string; right: string; n: number }> = {};
  const screens: Record<string, number> = {};
  let first = "";
  let last = "";
  let awayCount = 0;
  let awayInRun = 0;
  let awayMs = 0;
  let awayLongest = 0;
  const awayByKind: Record<string, { n: number; ms: number }> = {};

  const day = (iso: string) => {
    const k = localDay(iso);
    return (days[k] ??= { activeMs: 0, visibleMs: 0, runs: 0, correct: 0, total: 0, aways: 0, awayMs: 0 });
  };

  for (const e of evs) {
    if (!first) first = e.at;
    last = e.at;
    if (e.session) sessions.add(e.session);
    if (e.device) devices.add(e.device);
    const d = e.data ?? {};
    if (e.type === "beat") {
      for (const k of Object.keys(t) as (keyof typeof t)[]) t[k] += Number(d[k]) || 0;
      day(e.at).activeMs += Number(d.activeMs) || 0;
      day(e.at).visibleMs += Number(d.visibleMs) || 0;
    } else if (e.type === "screen") {
      screens[d.name] = (screens[d.name] || 0) + 1;
    } else if (e.type === "run_end" || e.type === "run_abort") {
      const key = lessonName(d);
      const L = (byLesson[key] ??= { name: key, runs: 0, correct: 0, total: 0, ms: 0, perfect: 0, aways: 0, aborted: 0 });
      if (e.type === "run_end") {
        L.runs += 1;
        L.correct += d.correct || 0;
        L.total += d.total || 0;
        L.ms += d.ms || 0;
        if (d.total && d.correct === d.total) L.perfect += 1;
        const D = day(e.at);
        D.runs += 1;
        D.correct += d.correct || 0;
        D.total += d.total || 0;
        for (const w of Array.isArray(d.wrong) ? d.wrong : []) {
          const mk = `${w.q}`;
          (mistakes[mk] ??= { q: w.q, right: w.right, n: 0 }).n += 1;
        }
      } else {
        L.aborted += 1;
      }
      L.aways += d.aways || 0;
      runs.push({ at: e.at, type: e.type, ...d });
    } else if (e.type === "away") {
      awayCount += 1;
      awayMs += d.ms || 0;
      awayLongest = Math.max(awayLongest, d.ms || 0);
      if (d.inRun) awayInRun += 1;
      const K = (awayByKind[d.kind] ??= { n: 0, ms: 0 });
      K.n += 1;
      K.ms += d.ms || 0;
      const D = day(e.at);
      D.aways += 1;
      D.awayMs += d.ms || 0;
      aways.push({ at: e.at, kind: d.kind, ms: d.ms, inRun: !!d.inRun, lesson: d.runInfo ? lessonName(d.runInfo) : null, step: d.runInfo?.step });
    }
  }

  const finished = runs.filter((r) => r.type === "run_end");
  const qTotal = finished.reduce((s, r) => s + (r.total || 0), 0);
  const qOk = finished.reduce((s, r) => s + (r.correct || 0), 0);
  const focusPct = t.runMs > 0 ? Math.round((t.runActiveMs / t.runMs) * 100) : null;

  return {
    nick,
    from: from.toISOString(),
    to: to.toISOString(),
    tzOffsetMin: TZ_MIN,
    first,
    last,
    sessions: sessions.size,
    devices: [...devices],
    time: { ...t, openMs: t.visibleMs + t.hiddenMs },
    focusPct,
    runs: {
      finished: finished.length,
      aborted: runs.length - finished.length,
      perfect: finished.filter((r) => r.total && r.correct === r.total).length,
      questions: qTotal,
      correct: qOk,
      accuracyPct: qTotal ? Math.round((qOk / qTotal) * 100) : null,
    },
    distractions: {
      count: awayCount,
      inRun: awayInRun,
      totalMs: awayMs,
      longestMs: awayLongest,
      byKind: awayByKind,
    },
    byLesson: Object.values(byLesson).sort((a, b) => b.runs - a.runs),
    days: Object.entries(days).sort(([a], [b]) => a.localeCompare(b)).map(([date, v]) => ({ date, ...v })),
    topMistakes: Object.values(mistakes).sort((a, b) => b.n - a.n).slice(0, 10),
    screens,
    recentRuns: runs.slice(-30).reverse(),
    recentAways: aways.slice(-40).reverse(),
  };
}

function reportText(r: Report, title: string) {
  const lines: string[] = [];
  lines.push(`📊 <b>${esc(title)}</b> — ${esc(r.nick)}`);
  if (!r.first) {
    lines.push("Приложение не открывалось.");
    return lines.join("\n");
  }
  lines.push(`🕐 активность: ${localTime(r.first)}–${localTime(r.last)} · сессий ${r.sessions}`);
  lines.push(`📱 на экране ${dur(r.time.visibleMs)} · реально занимался ${dur(r.time.activeMs)}`);
  if (r.time.runMs) lines.push(`📚 в уроках ${dur(r.time.runMs)} · внимание в уроках ${r.focusPct ?? "—"}%`);
  lines.push(`✏️ уроков ${r.runs.finished} (идеально ${r.runs.perfect})${r.runs.aborted ? ` · брошено ${r.runs.aborted}` : ""}`);
  if (r.runs.questions) lines.push(`🎯 точность ${r.runs.accuracyPct}% (${r.runs.correct}/${r.runs.questions})`);
  const dz = r.distractions;
  if (dz.count) {
    lines.push(`👀 отвлечений ${dz.count} (из них в уроках ${dz.inRun}) · всего ${dur(dz.totalMs)} · самое долгое ${dur(dz.longestMs)}`);
    const kinds = Object.entries(dz.byKind).map(([k, v]) => `${AWAY_RU[k] || k}: ${v.n} (${dur(v.ms)})`);
    if (kinds.length) lines.push("   " + kinds.join("; "));
  } else {
    lines.push("👀 отвлечений нет");
  }
  if (r.byLesson.length) {
    lines.push("\n<b>По урокам</b>");
    for (const L of r.byLesson.slice(0, 8)) {
      if (!L.runs) {
        lines.push(`• ${esc(L.name)}: брошено ${L.aborted}${L.aways ? ` · отвл. ${L.aways}` : ""}`);
        continue;
      }
      const pct = L.total ? Math.round((L.correct / L.total) * 100) : 0;
      lines.push(`• ${esc(L.name)}: ${L.runs}× · ${pct}%${L.perfect ? ` · 10/10 ×${L.perfect}` : ""}${L.aborted ? ` · брошено ${L.aborted}` : ""}${L.aways ? ` · отвл. ${L.aways}` : ""}`);
    }
  }
  if (r.days.length > 1) {
    lines.push("\n<b>По дням</b>");
    for (const D of r.days) {
      const pct = D.total ? Math.round((D.correct / D.total) * 100) : null;
      lines.push(`• ${D.date.slice(5)}: ${dur(D.activeMs)} · уроков ${D.runs}${pct != null ? ` · ${pct}%` : ""}${D.aways ? ` · отвл. ${D.aways}` : ""}`);
    }
  }
  if (r.topMistakes.length) {
    lines.push("\n<b>Частые ошибки</b>");
    for (const m of r.topMistakes.slice(0, 5)) lines.push(`• ${esc(m.q)} → ${esc(m.right)} (×${m.n})`);
  }
  return lines.join("\n");
}

async function reportFor(nick: string, days: number) {
  const from = dayStartUtc(Math.max(0, days - 1));
  const to = new Date();
  const evs = await dbSelect({
    select: "type,at,session,device,screen,run,data",
    nick: `eq.${nick}`,
    and: `(at.gte.${from.toISOString()},at.lte.${to.toISOString()})`,
    order: "at.asc",
  });
  return buildReport(nick, evs, from, to);
}

function titleFor(days: number) {
  return days <= 1 ? "Сводка за сегодня" : `Сводка за ${days} дн.`;
}

async function handleReport(body: any) {
  if (!PARENT_KEY || body.key !== PARENT_KEY) return json({ error: "bad key" }, 401);
  const nick = String(body.nick || WATCH[0] || "").trim().toLowerCase();
  const days = Math.min(90, Math.max(1, Number(body.days) || 1));
  const r = await reportFor(nick, days);
  return json({ ok: true, watch: WATCH, report: r, text: reportText(r, titleFor(days)) });
}

async function handleDaily(body: any) {
  if (!PARENT_KEY || body.key !== PARENT_KEY) return json({ error: "bad key" }, 401);
  const days = Math.min(31, Math.max(1, Number(body.days) || 1));
  for (const nick of WATCH) {
    const r = await reportFor(nick, days);
    await tgSend(reportText(r, titleFor(days)));
  }
  return json({ ok: true });
}

async function statusText(nick: string) {
  const ev = await lastEvent(nick);
  if (!ev) return `${esc(nick)}: событий пока нет.`;
  const ago = Date.now() - Date.parse(ev.at);
  const online = ago < 2.5 * 60000;
  const lastRun = await lastEvent(nick, "run_start", new Date(Date.now() - 3 * 3600000).toISOString());
  const lines = [`${online ? "🟢" : "⚪"} <b>${esc(nick)}</b>: последнее событие ${localTime(ev.at)} (${dur(ago)} назад)`];
  if (ev.type === "away_start") lines.push(`⏸ сейчас не в приложении (${esc(AWAY_RU[(ev.data as any)?.kind] || "")})`);
  if (ev.run) lines.push(`📚 в уроке: ${esc(lessonName(ev.run as any))}, вопрос ${(ev.run as any).step ?? "?"}`);
  else if (lastRun) lines.push(`последний урок начат в ${localTime(lastRun.at)}: ${esc(lessonName(lastRun.data))}`);
  return lines.join("\n");
}

async function handleTelegram(update: any, req: Request) {
  if (TG_SECRET && req.headers.get("x-telegram-bot-api-secret-token") !== TG_SECRET) return json({ ok: false }, 401);
  const msg = update.message || update.edited_message;
  if (!msg || !msg.text) return json({ ok: true });
  const chatId = String(msg.chat.id);
  const text = String(msg.text).trim().split(/\s+/)[0].replace(/@.*$/, "").toLowerCase();
  if (text === "/start" || text === "/id") {
    await tgSend(
      `Ваш chat id: <code>${esc(chatId)}</code>\nДобавьте его в секрет TELEGRAM_CHAT_ID.\n\nКоманды: /now /today /week /month /last`,
      [chatId],
    );
    return json({ ok: true });
  }
  if (!TG_CHATS.includes(chatId)) return json({ ok: true });
  const nicks = WATCH.length ? WATCH : [];
  if (!nicks.length) {
    await tgSend("WATCH_NICKS не задан.", [chatId]);
    return json({ ok: true });
  }
  const days = text === "/week" ? 7 : text === "/month" ? 30 : text === "/today" ? 1 : 0;
  for (const nick of nicks) {
    if (days) {
      const r = await reportFor(nick, days);
      await tgSend(reportText(r, titleFor(days)), [chatId]);
    } else if (text === "/last") {
      const r = await reportFor(nick, 7);
      const runs = r.recentRuns.slice(0, 8);
      const out = runs.length
        ? runs.map((x: any) => x.type === "run_end"
          ? `• ${localDay(x.at).slice(5)} ${localTime(x.at)} ${esc(lessonName(x))}: ${x.correct}/${x.total}${x.aways ? ` · отвл. ${x.aways}` : ""}`
          : `• ${localDay(x.at).slice(5)} ${localTime(x.at)} ${esc(lessonName(x))}: брошен на ${x.answered}/10`).join("\n")
        : "уроков за неделю нет";
      await tgSend(`<b>Последние уроки — ${esc(nick)}</b>\n${out}`, [chatId]);
    } else {
      await tgSend(await statusText(nick), [chatId]);
    }
  }
  return json({ ok: true });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ ok: true, service: "kid-monitor" });
  let body: any = {};
  try {
    body = await req.json();
  } catch {
    return json({ error: "bad json" }, 400);
  }
  try {
    if (body && typeof body.update_id === "number") return await handleTelegram(body, req);
    if (body.action === "track") return await handleTrack(body);
    if (body.action === "report") return await handleReport(body);
    if (body.action === "daily") return await handleDaily(body);
    return json({ error: "unknown action" }, 400);
  } catch (err) {
    console.error(err);
    return json({ error: String((err as Error).message || err) }, 500);
  }
});
