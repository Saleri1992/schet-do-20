/* Родительский мониторинг: время, отвлечения, итоги уроков → Supabase Edge Function kid-monitor. */
(function () {
  const ENDPOINT = "https://edetrdhgardsvhoomwto.supabase.co/functions/v1/kid-monitor";
  const NICK_KEY = "schet-do-20-nick";
  const DEVICE_KEY = "schet-monitor-device";
  const FLUSH_MS = 60 * 1000;
  const IDLE_MS = 90 * 1000;
  const AWAY_MIN_MS = 3 * 1000;
  const MAX_QUEUE = 200;

  const sessionId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const deviceId = (() => {
    try {
      let id = localStorage.getItem(DEVICE_KEY);
      if (!id) {
        id = `d-${Math.random().toString(36).slice(2, 10)}`;
        localStorage.setItem(DEVICE_KEY, id);
      }
      return id;
    } catch {
      return "d-unknown";
    }
  })();

  function nick() {
    try {
      return String(localStorage.getItem(NICK_KEY) || "").trim();
    } catch {
      return "";
    }
  }

  const queue = [];
  let screen = "home";
  let runCtx = null;

  // Состояние присутствия
  let visible = document.visibilityState !== "hidden";
  let focused = document.hasFocus();
  let lastInput = Date.now();
  let idle = false;
  let awayKind = null;
  let awayAt = 0;
  let awayInRun = null;

  // Накопители между flush
  const acc = { visibleMs: 0, activeMs: 0, hiddenMs: 0, blurMs: 0, idleMs: 0, runMs: 0, runActiveMs: 0 };
  let lastTick = Date.now();

  function present() {
    return visible && focused && !idle;
  }

  function tickAcc() {
    const now = Date.now();
    const dt = Math.max(0, Math.min(now - lastTick, 5 * 60 * 1000));
    lastTick = now;
    if (!visible) acc.hiddenMs += dt;
    else {
      acc.visibleMs += dt;
      if (!focused) acc.blurMs += dt;
      else if (idle) acc.idleMs += dt;
      else acc.activeMs += dt;
    }
    if (runCtx) {
      acc.runMs += dt;
      if (present()) acc.runActiveMs += dt;
      if (!present()) runCtx.awayMs += dt;
    }
  }

  function push(type, data = {}) {
    if (queue.length >= MAX_QUEUE) queue.shift();
    queue.push({
      type,
      at: new Date().toISOString(),
      screen,
      run: runCtx
        ? { mode: runCtx.mode, modeName: runCtx.modeName, level: runCtx.level, levelName: runCtx.levelName, step: runCtx.step }
        : null,
      data,
    });
  }

  function send(keepalive) {
    const n = nick();
    if (!queue.length || !n) return;
    const events = queue.splice(0, queue.length);
    const body = JSON.stringify({ action: "track", nick: n, device: deviceId, session: sessionId, events });
    try {
      // text/plain без своих заголовков — «простой» запрос без preflight, работает и при закрытии вкладки
      fetch(ENDPOINT, {
        method: "POST",
        keepalive: !!keepalive && body.length < 60000,
        headers: { "Content-Type": "text/plain;charset=UTF-8" },
        body,
      }).catch(() => {
        // сеть упала — вернём в очередь, отправим позже
        queue.unshift(...events.slice(-MAX_QUEUE));
      });
    } catch {
      queue.unshift(...events.slice(-MAX_QUEUE));
    }
  }

  function flush(keepalive) {
    tickAcc();
    const total = acc.visibleMs + acc.hiddenMs;
    if (total > 0) {
      push("beat", { ...acc });
      Object.keys(acc).forEach((k) => { acc[k] = 0; });
    }
    send(keepalive);
  }

  function startAway(kind) {
    if (awayKind) return;
    awayKind = kind;
    awayAt = Date.now();
    awayInRun = runCtx ? { mode: runCtx.mode, level: runCtx.level, levelName: runCtx.levelName, modeName: runCtx.modeName, step: runCtx.step } : null;
    if (runCtx) {
      runCtx.aways += 1;
      push("away_start", { kind, inRun: true });
      flush(true);
    }
  }

  function endAway() {
    if (!awayKind) return;
    const ms = Date.now() - awayAt;
    const kind = awayKind;
    awayKind = null;
    if (ms >= AWAY_MIN_MS) {
      push("away", { kind, ms, inRun: !!awayInRun, runInfo: awayInRun });
      if (awayInRun) flush(false);
    }
    awayInRun = null;
  }

  function refreshPresence() {
    tickAcc();
    if (!visible) {
      if (awayKind && awayKind !== "hidden") {
        // blur/idle перешёл в hidden — считаем одним уходом
        awayKind = "hidden";
      } else startAway("hidden");
    } else if (!focused) startAway("blur");
    else if (idle) startAway("idle");
    else endAway();
  }

  document.addEventListener("visibilitychange", () => {
    visible = document.visibilityState !== "hidden";
    if (visible) {
      lastInput = Date.now();
      idle = false;
    }
    refreshPresence();
    if (!visible) flush(true);
  });
  window.addEventListener("blur", () => { focused = false; refreshPresence(); });
  window.addEventListener("focus", () => {
    focused = true;
    lastInput = Date.now();
    idle = false;
    refreshPresence();
  });
  ["pointerdown", "keydown", "touchstart", "wheel"].forEach((ev) => {
    window.addEventListener(ev, () => {
      lastInput = Date.now();
      // на телефонах focus после смены приложения приходит не всегда — касание = присутствие
      if (idle || !focused) {
        idle = false;
        focused = true;
        refreshPresence();
      }
    }, { passive: true, capture: true });
  });
  window.addEventListener("pagehide", () => {
    if (runCtx) push("run_abort", { reason: "page_closed", step: runCtx.step, answered: runCtx.answered, correct: runCtx.correct });
    push("session_end", {});
    flush(true);
  });

  setInterval(() => {
    if (visible && focused && !idle && Date.now() - lastInput > IDLE_MS) {
      idle = true;
      refreshPresence();
    }
    tickAcc();
  }, 5000);

  setInterval(() => flush(false), FLUSH_MS);

  push("session_start", {
    ua: navigator.userAgent.slice(0, 160),
    screenW: window.screen && window.screen.width,
    screenH: window.screen && window.screen.height,
  });
  setTimeout(() => flush(false), 3000);

  window.KidMonitor = {
    screen(name) {
      if (!name || name === screen) return;
      tickAcc();
      screen = name;
      push("screen", { name });
    },
    runStart(info) {
      tickAcc();
      runCtx = {
        mode: info.mode,
        modeName: info.modeName,
        level: info.level,
        levelName: info.levelName,
        battle: !!info.battle,
        step: 1,
        answered: 0,
        correct: 0,
        aways: 0,
        awayMs: 0,
        startedAt: Date.now(),
        answerTimes: [],
        lastAnswerAt: Date.now(),
      };
      push("run_start", {
        mode: info.mode,
        modeName: info.modeName,
        level: info.level,
        levelName: info.levelName,
        battle: !!info.battle,
      });
      flush(false);
    },
    answer(ok, step) {
      if (!runCtx) return;
      const now = Date.now();
      runCtx.answerTimes.push(now - runCtx.lastAnswerAt);
      runCtx.lastAnswerAt = now;
      runCtx.answered += 1;
      if (ok) runCtx.correct += 1;
      runCtx.step = (step || runCtx.answered) + 1;
    },
    runEnd(result) {
      if (!runCtx) return;
      tickAcc();
      const times = runCtx.answerTimes;
      const slowest = times.length ? Math.max(...times) : 0;
      push("run_end", {
        mode: runCtx.mode,
        modeName: runCtx.modeName,
        level: runCtx.level,
        levelName: runCtx.levelName,
        battle: runCtx.battle,
        correct: result.correct,
        total: result.total,
        ms: result.ms,
        wallMs: Date.now() - runCtx.startedAt,
        timedOut: !!result.timedOut,
        grade: result.grade,
        battleWin: result.battleWin,
        aways: runCtx.aways,
        awayMs: runCtx.awayMs,
        slowestAnswerMs: slowest,
        wrong: (result.wrong || []).slice(0, 10),
      });
      runCtx = null;
      flush(false);
    },
    runAbort(reason) {
      if (!runCtx) return;
      tickAcc();
      push("run_abort", {
        reason: reason || "left",
        mode: runCtx.mode,
        modeName: runCtx.modeName,
        level: runCtx.level,
        levelName: runCtx.levelName,
        answered: runCtx.answered,
        correct: runCtx.correct,
        wallMs: Date.now() - runCtx.startedAt,
        aways: runCtx.aways,
        awayMs: runCtx.awayMs,
      });
      runCtx = null;
      flush(false);
    },
    inRun() {
      return !!runCtx;
    },
  };
})();
