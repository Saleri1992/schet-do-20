(function () {
  const ENDPOINT = "https://edetrdhgardsvhoomwto.supabase.co/functions/v1/kid-monitor";
  const KEY_STORE = "schet-parent-key";
  const NICK_STORE = "schet-parent-nick";
  const TZ_MIN = 180;

  const $ = (id) => document.getElementById(id);
  let key = localStorage.getItem(KEY_STORE) || "";
  let nick = localStorage.getItem(NICK_STORE) || "";
  let days = 1;
  let timer = 0;
  let lastText = "";

  const AWAY_RU = { hidden: "свернул / другая вкладка", blur: "другое окно", idle: "бездействие" };
  const SCREEN_RU = {
    home: "главная", game: "урок", result: "итоги", shop: "магазин", kingdom: "королевство",
    gallery: "галерея", sessions: "история", board: "топ", safe: "квест", ops: "OPS",
  };

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  }

  function dur(ms) {
    const s = Math.max(0, Math.round((ms || 0) / 1000));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    if (h) return `${h} ч ${String(m).padStart(2, "0")} мин`;
    if (m) return `${m} мин ${String(sec).padStart(2, "0")} с`;
    return `${sec} с`;
  }

  function local(iso) {
    const d = new Date(new Date(iso).getTime() + TZ_MIN * 60000);
    return {
      day: `${String(d.getUTCDate()).padStart(2, "0")}.${String(d.getUTCMonth() + 1).padStart(2, "0")}`,
      time: `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`,
    };
  }

  function lessonName(d) {
    if (!d) return "урок";
    return [d.modeName || d.mode, d.levelName || (d.level != null ? `ур. ${d.level}` : "")].filter(Boolean).join(" · ");
  }

  function status(msg, err) {
    const el = $("ppStatus");
    el.textContent = msg || "";
    el.classList.toggle("err", !!err);
  }

  async function call(body) {
    const res = await fetch(ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=UTF-8" },
      body: JSON.stringify({ ...body, key }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) throw new Error("Неверный PARENT_KEY");
    if (!res.ok) throw new Error(data.error || `Ошибка ${res.status}`);
    return data;
  }

  function card(label, value, sub, cls) {
    return `<div class="pp-card ${cls || ""}"><span>${esc(label)}</span><b>${value}</b>${sub ? `<small>${sub}</small>` : ""}</div>`;
  }

  function renderCards(r) {
    const t = r.time;
    const dz = r.distractions;
    const acc = r.runs.accuracyPct;
    const focus = r.focusPct;
    $("ppCards").innerHTML = [
      card("На экране", dur(t.visibleMs), `приложение открыто ${dur(t.openMs)}`),
      card("Реально занимался", dur(t.activeMs), t.visibleMs ? `${Math.round((t.activeMs / t.visibleMs) * 100)}% экранного времени` : ""),
      card("В уроках", dur(t.runMs), focus != null ? `внимание ${focus}%` : "", focus != null && focus < 70 ? "warn" : focus >= 90 ? "good" : ""),
      card("Уроков", String(r.runs.finished), `10/10: ${r.runs.perfect}${r.runs.aborted ? ` · брошено ${r.runs.aborted}` : ""}`, r.runs.aborted ? "warn" : ""),
      card("Точность", acc != null ? `${acc}%` : "—", r.runs.questions ? `${r.runs.correct} из ${r.runs.questions}` : "", acc != null && acc < 70 ? "warn" : acc >= 90 ? "good" : ""),
      card("Отвлечений", String(dz.count), dz.count ? `в уроках ${dz.inRun} · ${dur(dz.totalMs)}` : "нет", dz.inRun >= 3 ? "warn" : dz.count === 0 ? "good" : ""),
      card("Самое долгое", dz.longestMs ? dur(dz.longestMs) : "—", "вне приложения", dz.longestMs > 5 * 60000 ? "warn" : ""),
      card("Сессий", String(r.sessions), r.first ? `${local(r.first).time}–${local(r.last).time}` : "не заходил"),
    ].join("");
  }

  function renderTimeBar(r) {
    const t = r.time;
    const parts = [
      { k: "activeMs", label: "занимался", c: "#27ae60" },
      { k: "idleMs", label: "бездействие на экране", c: "#f1c40f" },
      { k: "blurMs", label: "другое окно", c: "#e67e22" },
      { k: "hiddenMs", label: "свёрнуто / другая вкладка", c: "#c0392b" },
    ];
    const total = parts.reduce((s, p) => s + (t[p.k] || 0), 0);
    if (!total) {
      $("ppTimeBar").innerHTML = `<p class="pp-empty">Нет данных</p>`;
      return;
    }
    $("ppTimeBar").innerHTML = `
      <div class="pp-timebar">${parts.map((p) => `<i style="width:${((t[p.k] || 0) / total) * 100}%;background:${p.c}" title="${p.label}: ${dur(t[p.k])}"></i>`).join("")}</div>
      <div class="pp-legend">${parts.map((p) => `<span style="--c:${p.c}">${p.label}: ${dur(t[p.k])}</span>`).join("")}</div>
      <p class="pp-empty">«Бездействие» — экран открыт, но 90 с никто не нажимал. «Другое окно» — вкладка видна, но фокус в другой программе.</p>`;
  }

  function renderDays(r) {
    const wrap = $("ppDaysWrap");
    if (r.days.length < 2) {
      wrap.classList.add("hidden");
      return;
    }
    wrap.classList.remove("hidden");
    const maxMs = Math.max(1, ...r.days.map((d) => d.activeMs));
    $("ppDays").innerHTML = r.days.map((d) => {
      const acc = d.total ? Math.round((d.correct / d.total) * 100) : 0;
      return `<div class="pp-day" title="${d.date}: ${dur(d.activeMs)}, уроков ${d.runs}, точность ${d.total ? acc + "%" : "—"}, отвлечений ${d.aways}">
        <div class="pp-day-bars">
          <i style="height:${(d.activeMs / maxMs) * 100}%;background:#5b4a8a"></i>
          <i style="height:${acc}%;background:#27ae60"></i>
          <i style="height:${Math.min(100, d.aways * 10)}%;background:#c0392b"></i>
        </div>
        <b>${d.date.slice(8, 10)}.${d.date.slice(5, 7)}</b>
        ${Math.round(d.activeMs / 60000)} мин
      </div>`;
    }).join("") + `<div class="pp-legend" style="flex-basis:100%"><span style="--c:#5b4a8a">активное время</span><span style="--c:#27ae60">точность</span><span style="--c:#c0392b">отвлечения (×10)</span></div>`;
  }

  function renderLessons(r) {
    if (!r.byLesson.length) {
      $("ppLessons").innerHTML = `<p class="pp-empty">Уроков не было</p>`;
      return;
    }
    $("ppLessons").innerHTML = `<table>
      <tr><th>Урок</th><th class="num">раз</th><th class="num">точность</th><th class="num">ср. время</th><th class="num">отвл.</th></tr>
      ${r.byLesson.map((L) => {
        const pct = L.total ? Math.round((L.correct / L.total) * 100) : 0;
        const avg = L.runs ? L.ms / L.runs : 0;
        return `<tr><td>${esc(L.name)}${L.perfect ? ` <span class="pp-tag ok">10/10 ×${L.perfect}</span>` : ""}${L.aborted ? ` <span class="pp-tag bad">брошено ${L.aborted}</span>` : ""}</td>
          <td class="num">${L.runs}</td><td class="num">${L.total ? pct + "%" : "—"}</td><td class="num">${L.runs ? dur(avg) : "—"}</td><td class="num">${L.aways || ""}</td></tr>`;
      }).join("")}
    </table>`;
  }

  function renderMistakes(r) {
    if (!r.topMistakes.length) {
      $("ppMistakes").innerHTML = `<p class="pp-empty">Ошибок нет</p>`;
      return;
    }
    $("ppMistakes").innerHTML = `<table>
      <tr><th>Задание</th><th>Верно</th><th class="num">раз</th></tr>
      ${r.topMistakes.map((m) => `<tr><td>${esc(m.q)}</td><td>${esc(m.right)}</td><td class="num">${m.n}</td></tr>`).join("")}
    </table>`;
  }

  function renderRuns(r) {
    if (!r.recentRuns.length) {
      $("ppRuns").innerHTML = `<p class="pp-empty">Уроков не было</p>`;
      return;
    }
    $("ppRuns").innerHTML = r.recentRuns.map((x) => {
      const t = local(x.at);
      if (x.type === "run_abort") {
        const where = String(x.reason || "").replace(/^left_to_/, "");
        return `<div><span class="pp-tag bad">брошен</span> ${t.day} ${t.time} · ${esc(lessonName(x))} — на ${x.answered || 0}/10, ${x.reason === "page_closed" ? "закрыл приложение" : `ушёл в «${esc(SCREEN_RU[where] || where)}»`}</div>`;
      }
      const pct = x.total ? Math.round((x.correct / x.total) * 100) : 0;
      const tag = x.correct === x.total ? "ok" : pct < 70 ? "bad" : "";
      const wrong = Array.isArray(x.wrong) ? x.wrong : [];
      const head = `<span class="pp-tag ${tag}">${x.correct}/${x.total}</span> ${t.day} ${t.time} · ${esc(lessonName(x))} · ${dur(x.ms)}${x.grade != null ? ` · оценка ${x.grade}` : ""}${x.aways ? ` · <span class="pp-tag bad">отвл. ${x.aways} (${dur(x.awayMs)})</span>` : ""}`;
      if (!wrong.length) return `<div style="margin-bottom:6px">${head}</div>`;
      return `<details style="margin-bottom:6px"><summary>${head}</summary><ul>${wrong.map((w) => `<li>${esc(w.q)} → ответ <b>${esc(w.given)}</b>, верно <b>${esc(w.right)}</b></li>`).join("")}</ul></details>`;
    }).join("");
  }

  function renderAways(r) {
    if (!r.recentAways.length) {
      $("ppAways").innerHTML = `<p class="pp-empty">Отвлечений нет</p>`;
      return;
    }
    $("ppAways").innerHTML = `<table>
      <tr><th>Когда</th><th>Что</th><th class="num">сколько</th></tr>
      ${r.recentAways.map((a) => {
        const t = local(a.at);
        return `<tr><td>${t.day} ${t.time}</td><td>${esc(AWAY_RU[a.kind] || a.kind)}${a.inRun ? ` <span class="pp-tag bad">в уроке${a.lesson ? `: ${esc(a.lesson)}${a.step ? `, вопр. ${a.step}` : ""}` : ""}</span>` : ""}</td><td class="num">${dur(a.ms)}</td></tr>`;
      }).join("")}
    </table>`;
  }

  function renderSummary(text) {
    // сервер уже экранирует данные; разрешаем только <b> и <code>
    const safe = esc(text).replace(/&lt;(\/?)(b|code)&gt;/g, "<$1$2>");
    $("ppSummary").innerHTML = safe;
  }

  async function load() {
    if (!key) return;
    status("Загрузка…");
    try {
      const data = await call({ action: "report", nick, days });
      const sel = $("ppNick");
      const watch = data.watch || [];
      if (!nick && watch[0]) nick = watch[0];
      sel.innerHTML = watch.map((n) => `<option value="${esc(n)}"${n === nick ? " selected" : ""}>${esc(n)}</option>`).join("");
      $("ppAuth").classList.add("hidden");
      $("ppControls").classList.remove("hidden");
      $("ppBody").classList.remove("hidden");
      const r = data.report;
      lastText = data.text || "";
      renderCards(r);
      renderTimeBar(r);
      renderDays(r);
      renderLessons(r);
      renderMistakes(r);
      renderRuns(r);
      renderAways(r);
      renderSummary(lastText);
      $("ppFoot").textContent = `Устройства: ${(r.devices || []).join(", ") || "—"} · обновлено ${new Date().toLocaleTimeString("ru-RU")}`;
      status("");
    } catch (err) {
      status(err.message || String(err), true);
      if (/PARENT_KEY/.test(err.message || "")) {
        localStorage.removeItem(KEY_STORE);
        key = "";
        $("ppAuth").classList.remove("hidden");
        $("ppControls").classList.add("hidden");
        $("ppBody").classList.add("hidden");
      }
    }
    clearInterval(timer);
    if (key && days === 1) timer = setInterval(load, 60000);
  }

  $("ppLogin").addEventListener("click", () => {
    key = $("ppKey").value.trim();
    if (!key) return;
    localStorage.setItem(KEY_STORE, key);
    load();
  });
  $("ppKey").addEventListener("keydown", (e) => {
    if (e.key === "Enter") $("ppLogin").click();
  });
  $("ppLogout").addEventListener("click", () => {
    localStorage.removeItem(KEY_STORE);
    key = "";
    clearInterval(timer);
    location.reload();
  });
  $("ppNick").addEventListener("change", (e) => {
    nick = e.target.value;
    localStorage.setItem(NICK_STORE, nick);
    load();
  });
  $("ppRange").addEventListener("click", (e) => {
    const b = e.target.closest("[data-days]");
    if (!b) return;
    days = Number(b.dataset.days) || 1;
    document.querySelectorAll("#ppRange button").forEach((x) => x.classList.toggle("on", x === b));
    load();
  });
  $("ppRefresh").addEventListener("click", load);
  $("ppSendTg").addEventListener("click", async () => {
    const btn = $("ppSendTg");
    btn.disabled = true;
    try {
      await call({ action: "daily", days });
      status("Сводка отправлена в Telegram");
    } catch (err) {
      status(err.message || String(err), true);
    } finally {
      btn.disabled = false;
    }
  });

  if (key) load();
})();
