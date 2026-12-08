/**
 * @local/dsh-session-handoff — client half.
 *
 * One compact pill in `conversation.input.left` plus one panel in
 * `shell.overlay`. The pill carries the live counter; the panel shows the three
 * progress metrics, the local Xinchi request estimate and the deliberate
 * actions. Nothing here starts a real handoff on its own: `prepare`, `local` and
 * `start` run only on an explicit click.
 *
 * ---- UI→Host contract (existing surfaces only; no new API invented) -------
 *
 * READ — the Host projection unit `sessionHandoffHealth` (session scope, read
 *   through the toolbar's standard `useProjection` prop):
 *
 *     { ok?: boolean,
 *       phase?: string,                       // e.g. 'idle' | 'prepared' | 'handed'
 *       counters?: { turns?: number, steps?: number,
 *                    xinchiRequests?: number, contextRatio?: number },
 *       thresholds?: { warn?: number, prepare?: number, stop?: number, limit?: number },
 *       summaryPath?: string, targetSessionId?: string,
 *       error?: string, autoEnabled?: boolean }
 *
 *   A missing counter stays `null` in this UI — never 0. The projection carries
 *   counters only; one `status` read fills persisted settings and record fields.
 *   Reopening the panel refreshes that complete answer without polling.
 *
 * WRITE — the Host command `handoff`, dispatched through the generated Remote
 *   namespace the shipped command UI already uses:
 *
 *     ctx.remote.commands.execute(sessionId,
 *       '/handoff ' + JSON.stringify({ action, note?, automatic? }), [])
 *       -> RemoteResult<CommandExecution>
 *
 *   `action`: 'status' | 'prepare' | 'local' | 'start' | 'later'.
 *   `ok: false`        -> Remote error (`error.code`, `error.message`).
 *   `value === undefined` -> the line matched no command.
 *   otherwise `value.result` is `{ kind: 'success' | 'error', text? }`, and for
 *   this command `text` is the JSON payload above.
 *   An admitted command is durably logged (`command/run`/`command/done`), which
 *   is why background `status` is called only once per session; later reads
 *   require opening the panel or pressing retry, never a timer.
 *
 * NAVIGATION — after a successful `start` the Host may return `targetSessionId`;
 *   the client then asks the workspace service the shipped UI itself uses
 *   (`ctx.uiWorkspace.openSession(id)`, see dsh-client-ui-chat apply.ts:310).
 * ---------------------------------------------------------------------------
 *
 * Disciplines: never break the composer (anything unexpected renders the pill as
 * unavailable); never lie about state (the pill shows the host payload, not click
 * optimism); theme tokens only for colour.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-session-handoff',
  factory: function (require) {
    var module = { exports: {} };
    var exports = module.exports;

    var React = require('react');
    var h = React.createElement;

    var PACKAGE_ID = '@local/dsh-session-handoff';
    var NS = 'dsh-session-handoff';
    var SLOT_TOOLBAR = 'conversation.input.left';
    var SLOT_OVERLAY = 'shell.overlay';
    var PROJECTION_KEY = 'sessionHandoffHealth';
    var COMMAND_NAME = 'handoff';

    var DEFAULT_THRESHOLDS = { warn: 75, prepare: 85, stop: 95, limit: 100 };
    var CONTEXT_REMIND = 0.6;

    /* --------------------------------------------------------------------- */
    /* Dictionaries                                                          */
    /* --------------------------------------------------------------------- */

    /* Kept in sync with locale/*.json; used only when the loader cannot read
     * the sibling JSON files. */
    var FALLBACK_ZH = {
      buttonLabel: "交接",
      buttonAria: "打开会话交接面板",
      title: "会话交接",
      close: "关闭",
      phaseLabel: "阶段",
      turnsLabel: "对话回合（累计）",
      stepsLabel: "模型步骤（累计）",
      contextLabel: "上下文",
      xinchiLabel: "Xinchi 请求次数",
      estimateNote: "交接阈值仅按 Xinchi 请求数判断；回合与模型步骤为全会话累计。请求数为本机估算，非网关账单。",
      thresholdsHint: "{warn} 提醒 · {prepare} 交接 · {stop} 停止 · 标尺 {limit}",
      contextHint: "{remind}% 起仅提醒，不阻断",
      autoLabel: "自动交接（仅 xinchi，达 {prepare}）",
      autoHint: "开启后，仅在 Xinchi 请求达到阈值时自动交接。",
      autoSaved: "自动交接设置已保存",
      noteLabel: "交接备注",
      notePlaceholder: "可选：给接手会话留一句说明",
      summaryLabel: "摘要",
      targetLabel: "接手会话",
      actionPrepare: "让模型整理交接",
      actionRecover: "交接并新开聊天",
      actionSave: "仅保存交接",
      phaseSaved: "交接已保存，尚未启动",
      recoverHint: "直接读取本地记录。会停止旧会话当前运行，确认停止后在新会话继续。",
      actionStart: "启动接手会话",
      actionLocal: "紧急本地恢复",
      actionLater: "稍后",
      busy: "正在请求 Host…",
      done: "已提交",
      failed: "失败：{message}",
      unavailableDetail: "Host 未提供 sessionHandoffHealth 投影，status 也未返回数据。",
      unknownValue: "—",
      actionOpen: "打开接手会话",
      navFailed: "无法打开接手会话，请从会话列表中手动打开",
      badPayload: "命令没有返回可用的结果",
      unknownError: "命令失败，未提供原因",
      queuedNote: "已排队：交接会在本回合结束后自动继续",
      autoUnknown: "正在读取自动交接设置；读取失败时可重试。",
      requestsLabel: "xinchi 请求",
      stateOk: "正常",
      stateWarn: "接近上限",
      statePrepare: "该准备交接了",
      stateStop: "应尽快交接",
      stateUnavailable: "暂无数据",
      stateUnknown: "未知",
      retryStatus: "重试读取设置",
      stateForceLocal: "需要本地交接保护",
      phasePrepared: "摘要已保存",
      phaseLocal: "已准备本地恢复",
      phaseCreated: "接手会话已创建",
      phaseDone: "已交接",
      phaseFailed: "交接失败",
      phaseDeferred: "已暂缓",
    };

    var FALLBACK_EN = {
      buttonLabel: "Handoff",
      buttonAria: "Open the session handoff panel",
      title: "Harness session handover",
      close: "Close",
      phaseLabel: "Phase",
      turnsLabel: "Conversation turns (total)",
      stepsLabel: "Model steps (total)",
      contextLabel: "Context",
      xinchiLabel: "Xinchi requests",
      estimateNote: "Only Xinchi requests drive the handoff thresholds. Turns and model steps are session totals. Requests are a local estimate, not a gateway bill.",
      thresholdsHint: "{warn} notice · {prepare} hand off · {stop} stop · scale {limit}",
      contextHint: "Reminder only from {remind}%, never blocks",
      autoLabel: "Automatic handoff (Xinchi only, at {prepare})",
      autoHint: "When enabled, only Xinchi requests reaching the threshold trigger automatic handoff.",
      autoSaved: "Automatic handoff setting saved",
      noteLabel: "Handoff note",
      notePlaceholder: "Optional: one line for the receiving session",
      summaryLabel: "Summary",
      targetLabel: "Receiving session",
      actionPrepare: "Ask the model to prepare",
      actionRecover: "Hand off and open a new chat",
      actionSave: "Save handoff only",
      phaseSaved: "handoff saved, not started",
      recoverHint: "Read local records, stop the current run, then continue in a new session once it is idle.",
      actionStart: "Start the receiving session",
      actionLocal: "Emergency local recovery",
      actionLater: "Later",
      busy: "Asking the host…",
      done: "Submitted",
      failed: "Failed: {message}",
      unavailableDetail: "The host exposes no sessionHandoffHealth projection, and status returned no data.",
      unknownValue: "—",
      actionOpen: "Open the handed-off session",
      navFailed: "Could not open the handed-off session; open it from the session list",
      badPayload: "The command returned no usable result",
      unknownError: "The command failed without a reason",
      queuedNote: "Queued: the handoff continues once this turn ends",
      autoUnknown: "Reading automatic handoff settings; retry if the read fails.",
      requestsLabel: "xinchi requests",
      stateOk: "healthy",
      stateWarn: "near the cap",
      statePrepare: "time to prepare",
      stateStop: "hand off soon",
      stateUnavailable: "no data",
      stateUnknown: "unknown",
      retryStatus: "Retry reading settings",
      stateForceLocal: "local handoff protection needed",
      phasePrepared: "summary saved",
      phaseLocal: "local recovery prepared",
      phaseCreated: "receiving session created",
      phaseDone: "handed off",
      phaseFailed: "handoff failed",
      phaseDeferred: "deferred",
    };

    /** Read one locale dictionary from the package, or null. */
    function loadDict(lang) {
      var candidates = [
        PACKAGE_ID + '/locale/' + lang + '.json',
        './locale/' + lang + '.json',
      ];
      for (var index = 0; index < candidates.length; index += 1) {
        try {
          var value = require(candidates[index]);
          if (value && typeof value === 'object') return value;
        } catch (error) {
          /* try the next spelling */
        }
      }
      return null;
    }

    /* --------------------------------------------------------------------- */
    /* Helpers                                                               */
    /* --------------------------------------------------------------------- */

    /** Coerce to a finite number, else the fallback. */
    function num(value, fallback) {
      if (typeof value === 'number' && isFinite(value)) return value;
      if (typeof value === 'string' && value.trim() !== '') {
        var parsed = Number(value);
        if (isFinite(parsed)) return parsed;
      }
      return fallback;
    }

    /** Coerce to a finite number, else null — an unknown counter is never 0. */
    function numOrNull(value) {
      return num(value, null);
    }

    /** Replace `{name}` placeholders; unknown placeholders stay untouched. */
    function fmt(template, vars) {
      if (typeof template !== 'string') return '';
      return template.replace(/\{([a-zA-Z][a-zA-Z0-9_]*)\}/gu, function (match, key) {
        var value = vars === undefined ? undefined : vars[key];
        return value === undefined || value === null ? match : String(value);
      });
    }

    /** Translate, falling back to the active DSH locale rather than browser language. */
    function fallbackDictionary() {
      var locale = runtime.ctx && runtime.ctx.locale;
      if (locale && typeof locale.getSnapshot === 'function') {
        var snapshot = locale.getSnapshot();
        if (snapshot && typeof snapshot.active === 'string') {
          return /^zh(?:-|$)/iu.test(snapshot.active) ? FALLBACK_ZH : FALLBACK_EN;
        }
      }
      return runtime.lang === 'zh' ? FALLBACK_ZH : FALLBACK_EN;
    }

    /** Translate, falling back to the built-in dictionary so no raw key shows. */
    function translate(t, key, vars) {
      var text;
      try {
        text = typeof t === 'function' ? t(key) : undefined;
      } catch (error) {
        text = undefined;
      }
      if (typeof text !== 'string' || text === key) {
        var dict = fallbackDictionary();
        text = dict[key] === undefined ? key : dict[key];
      }
      return fmt(text, vars);
    }

    /** Normalize a Host payload; null when there is nothing usable. */
    function normalize(raw) {
      if (raw === null || raw === undefined || typeof raw !== 'object') return null;
      var counters = raw.counters !== null && typeof raw.counters === 'object' ? raw.counters : {};
      var thresholds = raw.thresholds !== null && typeof raw.thresholds === 'object' ? raw.thresholds : {};
      var contextRatio = numOrNull(counters.contextRatio);
      if (contextRatio !== null && contextRatio > 1.5) contextRatio = contextRatio / 100;
      return {
        ok: raw.ok === true ? true : raw.ok === false ? false : null,
        phase: typeof raw.phase === 'string' ? raw.phase : '',
        counters: {
          turns: numOrNull(counters.turns),
          steps: numOrNull(counters.steps),
          xinchiRequests: numOrNull(counters.xinchiRequests),
          contextRatio: contextRatio,
        },
        thresholds: {
          warn: num(thresholds.warn, DEFAULT_THRESHOLDS.warn),
          prepare: num(thresholds.prepare, DEFAULT_THRESHOLDS.prepare),
          stop: num(thresholds.stop, DEFAULT_THRESHOLDS.stop),
          limit: num(thresholds.limit, DEFAULT_THRESHOLDS.limit),
        },
        summaryPath: typeof raw.summaryPath === 'string' ? raw.summaryPath : '',
        targetSessionId: typeof raw.targetSessionId === 'string' ? raw.targetSessionId : '',
        error: typeof raw.error === 'string' ? raw.error : '',
        queued: raw.queued === true,
        autoEnabled: raw.autoEnabled === true ? true : raw.autoEnabled === false ? false : null,
      };
    }

    /** Combine a partial live projection with the complete command answer. */
    function mergeHealth(previous, incoming, projection) {
      if (incoming === null) return previous;
      if (previous === null) return incoming;
      var next = Object.assign({}, incoming);
      if (next.autoEnabled === null) next.autoEnabled = previous.autoEnabled;
      if (projection === true) {
        next.ok = previous.ok;
        next.summaryPath = previous.summaryPath;
        next.targetSessionId = previous.targetSessionId;
        next.error = previous.error;
        next.queued = previous.queued;
        if (previous.summaryPath !== '' || previous.targetSessionId !== ''
          || ['prepared', 'local', 'created', 'attached', 'prompted', 'done', 'handed', 'failed', 'deferred'].indexOf(previous.phase) >= 0) {
          next.phase = previous.phase;
        }
      }
      return next;
    }

    function phaseText(t, phase) {
      var keys = {
        idle: 'stateOk', ok: 'stateOk', warn: 'stateWarn', warned: 'stateWarn',
        prepare: 'statePrepare', 'force-local': 'stateForceLocal', stop: 'stateStop',
        saved: 'phaseSaved', prepared: 'phasePrepared', local: 'phaseLocal', created: 'phaseCreated',
        attached: 'phaseCreated', prompted: 'phaseDone', done: 'phaseDone', handed: 'phaseDone',
        failed: 'phaseFailed', deferred: 'phaseDeferred',
      };
      return translate(t, keys[phase] || 'stateUnknown');
    }

    /** The Host payload carried in `CommandExecution.result.text`. */
    function parsePayload(text) {
      if (typeof text !== 'string' || text.trim() === '') return null;
      try {
        var value = JSON.parse(text);
        return value !== null && typeof value === 'object' ? value : null;
      } catch (error) {
        return null;
      }
    }

    /** One Remote command call; resolves with the parsed JSON payload. */
    async function callHost(ctx, sessionId, payload) {
      if (ctx === null || ctx === undefined) return Promise.reject(new Error('client context unavailable'));
      var remote = ctx.remote;
      if (!remote || !remote.commands || typeof remote.commands.execute !== 'function') {
        return Promise.reject(new Error('remote.commands is unavailable'));
      }
      var line = '/' + COMMAND_NAME + ' ' + JSON.stringify(payload);
      /* A Host command that never settles would pin the panel in its busy state
       * forever; the wait is bounded instead. The Host keeps its own durable
       * state either way, so a timeout never loses a prepared summary. */
      return new Promise(function (resolve, reject) {
        var settled = false;
        var timer = setTimeout(function () {
          if (settled) return;
          settled = true;
          reject(new Error('handoff/timeout after 120000ms'));
        }, 120000);
        Promise.resolve().then(function () { return remote.commands.execute(sessionId, line, []); }).then(function (value) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        }, function (error) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(error);
        });
      }).then(function (result) {
        if (result === undefined || result === null) throw new Error('empty Remote response');
        if (result.ok !== true) {
          var code = result.error && result.error.code ? String(result.error.code) : 'remote/error';
          var message = result.error && result.error.message ? String(result.error.message) : 'unknown error';
          throw new Error(code + ': ' + message);
        }
        if (result.value === undefined) throw new Error('unknown command: /' + COMMAND_NAME);
        var outcome = result.value.result || {};
        if (outcome.kind === 'error') throw new Error(outcome.text || 'command failed');
        var parsed = parsePayload(outcome.text);
        if (parsed === null) throw new Error('handoff returned a non-JSON payload');
        return parsed;
      });
    }

    /* --------------------------------------------------------------------- */
    /* Shared store (the toolbar pill is session-scoped, the overlay is root)    */
    /* --------------------------------------------------------------------- */

    /** Element that opened the panel; focus returns there when it closes. */
    var lastTrigger = null;


    /** Sessions with a command in flight; the guard is synchronous, not a render closure. */
    var inFlight = {};

    var store = (function () {
      var state = {
        open: false,
        sessionId: '',
        health: null,
        note: '',
        sessions: {},
        busyBySession: {},
        outcomeBySession: {},
        seq: 0,
      };
      var listeners = [];
      function emit() {
        for (var index = 0; index < listeners.length; index += 1) {
          try {
            listeners[index]();
          } catch (error) {
            /* an observer cannot break the store */
          }
        }
      }
      return {
        get: function () { return state },
        patch: function (next) {
          state = Object.assign({}, state, next);
          emit();
        },
        subscribe: function (listener) {
          listeners.push(listener);
          return function () {
            var at = listeners.indexOf(listener);
            if (at >= 0) listeners.splice(at, 1);
          };
        },
        busyOf: function (sessionId) { return state.busyBySession[sessionId] || ''; },
        outcomeOf: function (sessionId) { return state.outcomeBySession[sessionId] || null; },
        setBusy: function (sessionId, busy) {
          var values = Object.assign({}, state.busyBySession);
          if (busy === '') delete values[sessionId];
          else values[sessionId] = busy;
          state = Object.assign({}, state, { busyBySession: values });
          emit();
        },
        setOutcome: function (sessionId, outcome) {
          var values = Object.assign({}, state.outcomeBySession);
          if (outcome === null) delete values[sessionId];
          else values[sessionId] = outcome;
          state = Object.assign({}, state, { outcomeBySession: values });
          emit();
        },
        /** Cached health of one session; null when the Host never answered for it. */
        healthOf: function (sessionId) {
          var entry = state.sessions[sessionId];
          return entry === undefined ? null : entry.health;
        },
        /** Record one Host answer for one session; the panel mirrors it when it shows that session. */
        commit: function (sessionId, health, projection) {
          var entry = state.sessions[sessionId];
          health = mergeHealth(entry === undefined ? null : entry.health, health, projection);
          var sessions = Object.assign({}, state.sessions);
          sessions[sessionId] = {
            asked: entry === undefined ? false : entry.asked,
            token: entry === undefined ? 0 : entry.token,
            health: health,
          };
          // The automatic switch is global: a confirmed command answer applies
          // to every cached session, while event projections cannot change it.
          if (projection !== true && health.autoEnabled !== null) {
            Object.keys(sessions).forEach(function (id) {
              if (sessions[id].health !== null) {
                sessions[id] = Object.assign({}, sessions[id], {
                  health: Object.assign({}, sessions[id].health, { autoEnabled: health.autoEnabled }),
                });
              }
            });
          }
          state = Object.assign({}, state, { sessions: sessions });
          var active = sessions[state.sessionId];
          if (active !== undefined) state = Object.assign({}, state, { health: active.health });
          emit();
        },
        /** Reserve a request token so a late answer cannot overwrite a newer one. */
        markAsked: function (sessionId) {
          var entry = state.sessions[sessionId];
          var token = state.seq + 1;
          var sessions = Object.assign({}, state.sessions);
          sessions[sessionId] = {
            asked: true,
            token: token,
            health: entry === undefined ? null : entry.health,
          };
          state = Object.assign({}, state, { sessions: sessions, seq: token });
          emit();
          return token;
        },
        /** Whether an answer carrying `token` is still the newest for that session. */
        isCurrent: function (sessionId, token) {
          var entry = state.sessions[sessionId];
          return entry !== undefined && entry.token === token;
        },
        /** Whether a status call was already spent for this session. */
        wasAsked: function (sessionId) {
          var entry = state.sessions[sessionId];
          return entry !== undefined && entry.asked === true;
        },
      };
    })();

    function useStore() {
      return React.useSyncExternalStore(store.subscribe, store.get);
    }

    /** One bounded status read, also available when counters already project live. */
    function refreshStatus(sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '' || inFlight[sessionId] === true) return;
      var token = store.markAsked(sessionId);
      inFlight[sessionId] = true;
      store.setBusy(sessionId, 'status');
      return callHost(runtime.ctx, sessionId, { action: 'status' }).then(function (payload) {
        var parsed = normalize(payload);
        if (parsed === null || parsed.ok !== true) {
          throw new Error(parsed !== null && parsed.error !== '' ? parsed.error : translate(null, 'badPayload'));
        }
        if (store.isCurrent(sessionId, token)) {
          store.commit(sessionId, parsed);
          store.setOutcome(sessionId, null);
        }
        return parsed;
      }).catch(function (error) {
        if (store.isCurrent(sessionId, token)) {
          store.setOutcome(sessionId, { kind: 'error', text: error && error.message ? error.message : String(error) });
        }
        return null;
      }).finally(function () {
        inFlight[sessionId] = false;
        store.setBusy(sessionId, '');
      });
    }

    /* --------------------------------------------------------------------- */
    /* Styles                                                                */
    /* --------------------------------------------------------------------- */

    var STYLE_ID = 'dsh-session-handoff-style';
    var CSS = [
      // Slot registration order sorts only slot entries; CSS order also places
      // this button after the toolbar controls reordered by the active theme.
      '.dsh-sh-pill{display:inline-flex;align-items:center;justify-content:center;flex:none;order:1000;gap:6px;',
      'box-sizing:border-box;height:28px;padding:0 6px;border:0;',
      'border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-tertiary);',
      'font:inherit;font-size:var(--dsw-font-xs-13,13px);line-height:20px;cursor:pointer;white-space:nowrap}',
      '.dsh-sh-pill:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.dsh-sh-pill:focus-visible{outline:2px solid var(--dsw-focus-ring-color);outline-offset:1px}',
      '.dsh-sh-dot{width:6px;height:6px;border-radius:50%;flex:none;background:var(--dsw-alias-label-caption)}',
      '.dsh-sh-pill[data-state="warn"] .dsh-sh-dot,.dsh-sh-pill[data-state="prepare"] .dsh-sh-dot',
      '{background:var(--dsw-alias-state-business-primary)}',
      '.dsh-sh-pill[data-state="stop"] .dsh-sh-dot{background:var(--dsw-alias-state-error-primary)}',
      '.dsh-sh-icon{width:14px;height:14px;flex:none}',
      '.dsh-sh-overlay{position:fixed;inset:0;z-index:1000;display:flex;align-items:center;justify-content:center}',
      '.dsh-sh-mask{position:absolute;inset:var(--dsh-frame-chrome-top,0px) 0 0;',
      'background:var(--dsw-alias-bg-mask-1);backdrop-filter:var(--dsw-mask-blur)}',
      '.dsh-sh-panel{position:relative;z-index:1;box-sizing:border-box;width:min(480px,calc(100vw - 48px));',
      'max-height:calc(100vh - 2 * max(24px,var(--dsh-frame-overlay-top,24px)));overflow-y:auto;padding:16px;',
      'border-radius:var(--dsw-radius-panel);background:var(--dsw-alias-bg-layer-2);',
      'box-shadow:var(--dsw-elevation-prominent);color:var(--dsw-alias-label-secondary);',
      'font-size:12px;line-height:18px;outline:none;',
      '--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2);',
      '--dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2)}',
      '.dsh-sh-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:12px}',
      '.dsh-sh-title{display:inline-flex;align-items:center;gap:6px;color:var(--dsw-alias-label-primary);',
      'font-size:13px;font-weight:500}',
      '.dsh-sh-close{border:0;background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;',
      'font:inherit;padding:2px 6px;border-radius:var(--dsw-radius-sm)}',
      '.dsh-sh-close:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.dsh-sh-metric{margin:0 0 10px}',
      '.dsh-sh-metricHead{display:flex;justify-content:space-between;gap:16px;color:var(--dsw-alias-label-tertiary)}',
      '.dsh-sh-metricValue{color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}',
      '.dsh-sh-bar{position:relative;height:6px;margin-top:6px;border-radius:999px;overflow:hidden;',
      'background:var(--dsw-alias-border-l2)}',
      '.dsh-sh-fill{position:absolute;inset:0 auto 0 0;border-radius:999px;background:var(--dsw-alias-label-caption)}',
      '.dsh-sh-fill[data-state="warn"]{background:var(--dsw-alias-state-business-primary)}',
      '.dsh-sh-fill[data-state="prepare"]{background:var(--dsw-alias-state-business-primary)}',
      '.dsh-sh-fill[data-state="stop"]{background:var(--dsw-alias-state-error-primary)}',
      '.dsh-sh-mark{position:absolute;top:0;bottom:0;width:1px;background:var(--dsw-alias-label-tertiary);opacity:.5}',
      '.dsh-sh-hint{margin:4px 0 0;color:var(--dsw-alias-label-caption);font-size:11px;line-height:16px}',
      '.dsh-sh-rule{margin:14px 0;border-top:0.5px solid var(--dsw-alias-border-l2)}',
      '.dsh-sh-field{display:flex;align-items:center;gap:8px;color:var(--dsw-alias-label-primary);margin:0 0 8px}',
      '.dsh-sh-checkbox{accent-color:var(--dsw-alias-state-business-primary);cursor:pointer}',
      '.dsh-sh-input{box-sizing:border-box;width:100%;padding:5px 8px;border-radius:var(--dsw-radius-sm);',
      'border:0.5px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);',
      'color:var(--dsw-alias-label-primary);font:inherit;font-size:12px}',
      '.dsh-sh-input:focus-visible{outline:2px solid var(--dsw-focus-ring-color);outline-offset:1px}',
      '.dsh-sh-code{display:block;overflow-wrap:anywhere;color:var(--dsw-alias-label-secondary);',
      'font-family:var(--dsw-font-markdown-code-block-small,monospace);font-size:11px;line-height:16px}',
      '.dsh-sh-actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px}',
      '.dsh-sh-btn{flex:1 1 auto;min-width:112px;cursor:pointer;font:inherit;font-size:12px;padding:6px 10px;',
      'border-radius:var(--dsw-radius-sm);border:0.5px solid var(--dsw-alias-border-l1);',
      'background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary)}',
      '.dsh-sh-btn:hover:enabled{background:var(--dsw-alias-interactive-bg-hover)}',
      '.dsh-sh-btn:disabled{opacity:.55;cursor:not-allowed}',
      '.dsh-sh-btn[data-primary="true"]{border-color:transparent;',
      'background:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-bg-base)}',
      '.dsh-sh-btn:focus-visible{outline:2px solid var(--dsw-focus-ring-color);outline-offset:1px}',
      '.dsh-sh-status{margin:10px 0 0;color:var(--dsw-alias-label-secondary);min-height:18px}',
      '.dsh-sh-error{color:var(--dsw-alias-state-error-primary)}',
    ].join('');

    /** Inject the component stylesheet once; returns its disposer. */
    function installStyles() {
      if (typeof document === 'undefined') return function () {};
      var existing = document.getElementById(STYLE_ID);
      if (existing !== null) return function () {};
      var element = document.createElement('style');
      element.id = STYLE_ID;
      element.textContent = CSS;
      document.head.appendChild(element);
      return function () {
        if (element.parentNode !== null) element.parentNode.removeChild(element);
      };
    }

    /* --------------------------------------------------------------------- */
    /* Runtime bridge                                                        */
    /* --------------------------------------------------------------------- */

    var runtime = { ctx: null, lang: 'zh' };

    /** Ask the workspace service to switch to a session (shipped-UI call). */
    /**
     * Ask the host to open one conversation.
     * `uiWorkspace.openSession(sessionId)` is the navigation service the
     * conversation header itself uses (`open: (id) => workspaceNavigation.openSession(id)`).
     * @returns true when the service accepted the request.
     */
    function openSession(sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return false;
      try {
        var workspace = runtime.ctx === null ? undefined : runtime.ctx.get('uiWorkspace');
        if (workspace === undefined || workspace === null) return false;
        if (typeof workspace.openSession !== 'function') return false;
        workspace.openSession(sessionId);
        return true;
      } catch (error) {
        return false;
      }
    }

    /* --------------------------------------------------------------------- */
    /* Icons                                                                 */
    /* --------------------------------------------------------------------- */

    var ICON = h('svg', {
      className: 'dsh-sh-icon',
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.3,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
      h('path', { d: 'M2 5.5h9.5', key: 'a' }),
      h('path', { d: 'M9 2.5 12 5.5 9 8.5', key: 'b' }),
      h('path', { d: 'M14 10.5H4.5', key: 'c' }),
      h('path', { d: 'M7 7.5 4 10.5 7 13.5', key: 'd' }),
    );

    /* --------------------------------------------------------------------- */
    /* Presentational pieces                                                 */
    /* --------------------------------------------------------------------- */

    /** One threshold tick on a bar. */
    function tick(key, at, limit) {
      if (limit <= 0) return null;
      return h('span', {
        key: key,
        className: 'dsh-sh-mark',
        style: { left: Math.min(100, (at / limit) * 100) + '%' },
      });
    }

    /**
     * One labelled progress row.
     * @param props - label, value text, percentage (null = no bar), ticks.
     */
    function Metric(props) {
      var t = props.t;
      return h('div', { className: 'dsh-sh-metric' },
        h('div', { className: 'dsh-sh-metricHead' },
          h('span', null, translate(t, props.labelKey)),
          h('span', { className: 'dsh-sh-metricValue' }, props.valueText)),
        props.percent === null || props.percent === undefined
          ? null
          : h('div', { className: 'dsh-sh-bar' },
            h('div', {
              className: 'dsh-sh-fill',
              style: { width: Math.max(0, Math.min(100, props.percent)) + '%' },
              'data-state': props.state,
            }),
            props.ticks),
        props.hint === undefined ? null : h('p', { className: 'dsh-sh-hint' }, props.hint),
      );
    }

    /* --------------------------------------------------------------------- */
    /* Panel                                                                 */
    /* --------------------------------------------------------------------- */

    /**
     * The handoff panel body: metrics, estimate note, auto switch, actions.
     * @param props - store snapshot plus the panel ref and close callback.
     */
    function Panel(props) {
      var state = props.state;
      var t = props.t;
      var sessionId = state.sessionId;
      var health = state.health;
      var busy = store.busyOf(sessionId);
      var outcome = store.outcomeOf(sessionId);
      var note = state.note;

      /** Open the session a previous handoff created, if it is still known. */
      var openTarget = function () {
        if (health === null || health.targetSessionId === '') return;
        if (openSession(health.targetSessionId) === true) {
          store.patch({ open: false });
          return;
        }
        store.setOutcome(sessionId, { kind: 'error', text: translate(t, 'navFailed') });
      };

      var run = function (action) {
        if (busy !== '' || sessionId === '' || inFlight[sessionId] === true) return;
        var requested = sessionId;
        inFlight[requested] = true;
        store.setBusy(requested, action);
        store.setOutcome(requested, null);
        var payload = { action: action };
        if ((action === 'prepare' || action === 'recover' || action === 'save' || action === 'local') && note.trim() !== '') payload.note = note;
        callHost(runtime.ctx, requested, payload).then(function (raw) {
          var next = normalize(raw);
          if (next === null) {
            store.setOutcome(requested, { kind: 'error', text: translate(t, 'badPayload') });
            return;
          }
          /* Results and feedback belong to the requesting session even when the
           * user has opened a different conversation while the command runs. */
          store.commit(requested, next);
          if (next.ok !== true) {
            store.setOutcome(requested, {
              kind: 'error', text: next.error || translate(t, 'unknownError'),
            });
            return;
          }
          if (action === 'later') {
            if (store.get().sessionId === requested) store.patch({ open: false });
            return;
          }
          if ((action === 'start' || action === 'recover' || action === 'local') && next.targetSessionId !== '') {
            if (store.get().sessionId !== requested) return;
            if (openSession(next.targetSessionId) === true) store.patch({ open: false });
            else store.setOutcome(requested, { kind: 'error', text: translate(t, 'navFailed') });
            return;
          }
          store.setOutcome(requested, {
            kind: 'done', text: next.queued === true ? translate(t, 'queuedNote') : '',
          });
        }).catch(function (error) {
          store.setOutcome(requested, { kind: 'error', text: error && error.message ? error.message : String(error) });
        }).finally(function () {
          inFlight[requested] = false;
          store.setBusy(requested, '');
        });
      };

      var toggleAuto = function (event) {
        if (busy !== '' || sessionId === '' || inFlight[sessionId] === true) return;
        if (health === null || health.autoEnabled === null) return;
        var requested = sessionId;
        var want = event.target.checked === true;
        inFlight[requested] = true;
        store.setBusy(requested, 'status');
        store.setOutcome(requested, null);
        callHost(runtime.ctx, requested, { action: 'status', automatic: want }).then(function (raw) {
          var parsed = normalize(raw);
          if (parsed === null || parsed.ok !== true || parsed.autoEnabled !== want) {
            store.setOutcome(requested, {
              kind: 'error', text: parsed !== null && parsed.error !== '' ? parsed.error : translate(t, 'badPayload'),
            });
            return;
          }
          store.commit(requested, parsed);
          store.setOutcome(requested, { kind: 'done', text: translate(t, 'autoSaved') });
        }).catch(function (error) {
          store.setOutcome(requested, { kind: 'error', text: error && error.message ? error.message : String(error) });
        }).finally(function () {
          inFlight[requested] = false;
          store.setBusy(requested, '');
        });
      };

      var thresholds = health === null ? DEFAULT_THRESHOLDS : health.thresholds;
      var unknown = translate(t, 'unknownValue');
      var derived = health === null
        ? 'unavailable'
        : health.counters.xinchiRequests === null
          ? 'ok'
          : health.counters.xinchiRequests >= thresholds.stop
            ? 'stop'
            : health.counters.xinchiRequests >= thresholds.prepare
              ? 'prepare'
              : health.counters.xinchiRequests >= thresholds.warn
                ? 'warn'
                : 'ok';

      var turns = health === null ? null : health.counters.turns;
      var steps = health === null ? null : health.counters.steps;
      var requests = health === null ? null : health.counters.xinchiRequests;
      var ratio = health === null ? null : health.counters.contextRatio;
      var scale = {
        requests: requests === null ? null : Math.min(100, (requests / thresholds.limit) * 100),
        context: ratio === null ? null : Math.max(0, Math.min(100, ratio * 100)),
      };

      var handed = health !== null && (health.phase === 'prompted' || health.phase === 'done' || health.phase === 'handed');
      var canOpenTarget = handed && health !== null && health.targetSessionId !== '';
      return h('div', { className: 'dsh-sh-panel', ref: props.panelRef, role: 'dialog', 'aria-modal': 'true',
        'aria-labelledby': 'dsh-sh-title', tabIndex: -1 },
        h('div', { className: 'dsh-sh-head' },
          h('span', { className: 'dsh-sh-title', id: 'dsh-sh-title' }, ICON,
            h('span', null, translate(t, 'title'))),
          h('button', {
            type: 'button',
            className: 'dsh-sh-close',
            'aria-label': translate(t, 'close'),
            title: translate(t, 'close'),
            onClick: props.onClose,
          }, '\u00d7')),

        health !== null && health.phase !== ''
          ? h('p', { className: 'dsh-sh-hint' },
            translate(t, 'phaseLabel') + ': ' + phaseText(t, health.phase))
          : null,

        h(Metric, {
          t: t,
          labelKey: 'turnsLabel',
          valueText: turns === null ? unknown : String(turns),
          percent: null,
        }),

        h(Metric, {
          t: t,
          labelKey: 'stepsLabel',
          valueText: steps === null ? unknown : String(steps),
          percent: null,
        }),

        h(Metric, {
          t: t,
          labelKey: 'contextLabel',
          valueText: ratio === null ? unknown : Math.round(ratio * 100) + '%',
          percent: scale.context,
          state: ratio !== null && ratio >= CONTEXT_REMIND ? 'warn' : 'ok',
          ticks: [tick('r', CONTEXT_REMIND * 100, 100)],
          hint: fmt(translate(t, 'contextHint'), { remind: Math.round(CONTEXT_REMIND * 100) }),
        }),

        h(Metric, {
          t: t,
          labelKey: 'xinchiLabel',
          valueText: requests === null ? unknown : String(requests) + ' / ' + thresholds.limit,
          percent: scale.requests,
          state: derived,
          ticks: [tick('w', thresholds.warn, thresholds.limit), tick('p', thresholds.prepare, thresholds.limit),
            tick('s', thresholds.stop, thresholds.limit)],
          hint: fmt(translate(t, 'thresholdsHint'), {
            warn: thresholds.warn, prepare: thresholds.prepare, stop: thresholds.stop, limit: thresholds.limit,
          }) + ' · ' + translate(t, 'estimateNote'),
        }),

        health !== null && health.summaryPath !== ''
          ? h('p', { className: 'dsh-sh-hint' },
            translate(t, 'summaryLabel') + ': ',
            h('code', { className: 'dsh-sh-code' }, health.summaryPath))
          : null,
        health !== null && health.targetSessionId !== ''
          ? h('p', { className: 'dsh-sh-hint' },
            translate(t, 'targetLabel') + ': ',
            h('code', { className: 'dsh-sh-code' }, health.targetSessionId))
          : null,
        health !== null && health.error !== ''
          ? h('p', { className: 'dsh-sh-hint dsh-sh-error' }, health.error)
          : null,

        h('div', { className: 'dsh-sh-rule' }),

        h('label', { className: 'dsh-sh-field' },
          h('input', {
            type: 'checkbox',
            className: 'dsh-sh-checkbox',
            checked: health !== null && health.autoEnabled === true,
            disabled: busy !== '' || health === null || health.autoEnabled === null || sessionId === '',
            onChange: toggleAuto,
          }),
          h('span', null, fmt(translate(t, 'autoLabel'), { prepare: thresholds.prepare }))),
        h('p', { className: 'dsh-sh-hint' },
          translate(t, health === null || health.autoEnabled === null ? 'autoUnknown' : 'autoHint')),
        health === null || health.autoEnabled === null
          ? h('button', {
            type: 'button', className: 'dsh-sh-btn', disabled: busy !== '' || sessionId === '',
            onClick: function () { run('status'); },
          }, translate(t, 'retryStatus'))
          : null,

        h('div', { className: 'dsh-sh-rule' }),

        h('label', { className: 'dsh-sh-field', style: { display: 'block' } },
          h('span', { className: 'dsh-sh-hint', style: { display: 'block', marginBottom: '4px' } },
            translate(t, 'noteLabel')),
          h('input', {
            type: 'text',
            className: 'dsh-sh-input',
            value: note,
            placeholder: translate(t, 'notePlaceholder'),
            disabled: busy !== '',
            onChange: function (event) { store.patch({ note: event.target.value }) },
          })),

        h('div', { className: 'dsh-sh-actions' },
          canOpenTarget
            ? h('button', {
              type: 'button', className: 'dsh-sh-btn', 'data-primary': 'true',
              disabled: busy !== '' || sessionId === '',
              onClick: openTarget,
            }, translate(t, 'actionOpen'))
            : h('button', {
              type: 'button', className: 'dsh-sh-btn', 'data-primary': 'true',
              disabled: busy !== '' || sessionId === '',
              onClick: function () { run('recover') },
            }, translate(t, 'actionRecover')),
          h('button', {
            type: 'button', className: 'dsh-sh-btn',
            disabled: busy !== '' || sessionId === '',
            onClick: function () { run('save') },
          }, translate(t, 'actionSave')),
          h('button', {
            type: 'button', className: 'dsh-sh-btn',
            disabled: busy !== '' || sessionId === '',
            onClick: function () { run('later') },
          }, translate(t, 'actionLater')),
        ),

        h('p', { className: 'dsh-sh-hint' }, translate(t, 'recoverHint')),

        h('p', {
          className: outcome !== null && outcome.kind === 'error'
            ? 'dsh-sh-status dsh-sh-error'
            : 'dsh-sh-status',
          role: 'status',
        },
          busy !== ''
            ? translate(t, 'busy')
            : outcome === null
              ? health === null ? translate(t, 'unavailableDetail') : ''
              : outcome.kind === 'error'
                ? fmt(translate(t, 'failed'), { message: outcome.text })
                : (outcome.text || translate(t, 'done'))),
      );
    }

    /* --------------------------------------------------------------------- */
    /* Overlay entry (root scope: the panel floats above every column)       */
    /* --------------------------------------------------------------------- */

    /**
     * `shell.overlay` entry: the modal layer, closed until the pill opens it.
     * @param props - root standard props (`t`); state comes from the store.
     */
    function HandoffOverlay(props) {
      var state = useStore();
      var t = props.t;
      var panelRef = React.useRef(null);

      /* A command in flight owns the panel: dismissing it would let the user
       * fire a second prepare for the same session. */
      var close = React.useCallback(function () {
        /* Closing never cancels a running command: `inFlight` already blocks a
         * second dispatch, and the answer still lands in the session's record. */
        store.patch({ open: false });
      }, []);

      React.useEffect(function () {
        if (!state.open) return undefined;
        var panel = panelRef.current;
        var focusables = function () {
          if (panel === null) return [];
          return Array.prototype.slice.call(panel.querySelectorAll(
            'button:not(:disabled), input:not(:disabled), [href], select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
          ));
        };
        var initial = focusables();
        if (initial.length > 0) initial[0].focus();
        else if (panel !== null && typeof panel.focus === 'function') panel.focus();
        var onKeyDown = function (event) {
          if (event.key === 'Escape') {
            event.preventDefault();
            close();
            return;
          }
          if (event.key !== 'Tab' || panel === null) return;
          var list = focusables();
          if (list.length === 0) {
            /* Everything is disabled while a command runs; keep the focus on the
             * dialog instead of letting Tab reach the page behind it. */
            event.preventDefault();
            if (typeof panel.focus === 'function') panel.focus();
            return;
          }
          var first = list[0];
          var last = list[list.length - 1];
          var active = document.activeElement;
          var outside = active === null || active === panel || panel.contains(active) === false;
          if (event.shiftKey) {
            if (outside || active === first) {
              event.preventDefault();
              last.focus();
            }
            return;
          }
          if (outside || active === last) {
            event.preventDefault();
            first.focus();
          }
        };
        document.addEventListener('keydown', onKeyDown);
        return function () {
          document.removeEventListener('keydown', onKeyDown);
          var trigger = lastTrigger;
          if (trigger !== null && trigger !== undefined && trigger.isConnected !== false && typeof trigger.focus === 'function') {
            trigger.focus();
          }
        };
      }, [state.open, close]);

      if (!state.open) return null;

      return h('div', { className: 'dsh-sh-overlay' },
        h('div', {
          className: 'dsh-sh-mask',
          onMouseDown: function (event) {
            if (event.target === event.currentTarget) close();
          },
        }),
        h(Panel, { state: state, t: t, onClose: close, panelRef: panelRef }),
      );
    }

    /* --------------------------------------------------------------------- */
    /* Toolbar pill                                                          */
    /* --------------------------------------------------------------------- */

    /**
     * `conversation.input.left` entry: the live counter and its opener.
     * @param props - toolbar standard props (`t`, `sessionId`, `useProjection`).
     */
    function HandoffPill(props) {
      var t = props.t;
      var sessionId = props.sessionId;
      var useProjection = props.useProjection;
      var state = useStore();

      var raw = typeof useProjection === 'function' ? useProjection(PROJECTION_KEY) : undefined;
      var projected = normalize(raw);

      /* The projection carries counters, not the persisted switch or handoff
       * record. Merge it without discarding the complete status reply. */
      React.useEffect(function () {
        if (typeof sessionId !== 'string' || sessionId === '') return;
        if (projected !== null) store.commit(sessionId, projected, true);
      }, [raw, sessionId]);

      var health = mergeHealth(store.healthOf(sessionId), projected, true);

      /* Point the panel at this session and its own cached numbers, so switching
       * sessions never shows another session's summary or target. */
      React.useEffect(function () {
        if (typeof sessionId !== 'string' || sessionId === '') return;
        store.patch({ sessionId: sessionId, health: store.healthOf(sessionId) });
      }, [sessionId]);

      /* Read the complete settings once even when counters are projected.
       * Further reads require opening the panel or the explicit retry button;
       * status commands are logged, so there is no polling timer. */
      React.useEffect(function () {
        if (typeof sessionId !== 'string' || sessionId === '') return;
        if (store.wasAsked(sessionId)) return;
        refreshStatus(sessionId);
      }, [sessionId]);

      if (typeof sessionId !== 'string' || sessionId === '') return null;

      var requests = health === null ? null : health.counters.xinchiRequests;
      var thresholds = health === null ? DEFAULT_THRESHOLDS : health.thresholds;
      var derived = requests === null
        ? 'unknown'
        : requests >= thresholds.stop
          ? 'stop'
          : requests >= thresholds.prepare
            ? 'prepare'
            : requests >= thresholds.warn
              ? 'warn'
              : 'ok';
      var stateKey = 'state' + derived.charAt(0).toUpperCase() + derived.slice(1);
      var stateText = translate(t, stateKey);
      var text = translate(t, 'buttonLabel') + (requests === null ? '' : ' ' + requests);
      var label = translate(t, 'buttonAria') + ' · ' + translate(t, 'requestsLabel') + ' '
        + (requests === null ? translate(t, 'unknownValue') : String(requests))
        + ' (' + stateText + ')';

      return h('button', {
        type: 'button',
        className: 'dsh-sh-pill',
        'data-state': derived,
        'data-session-handoff': 'true',
        'aria-haspopup': 'dialog',
        'aria-expanded': state.open ? 'true' : 'false',
        'aria-label': label,
        title: label,
        onClick: function (event) {
          if (event && event.currentTarget) lastTrigger = event.currentTarget;
          var opening = !state.open || state.sessionId !== sessionId;
          store.patch({
            open: opening,
            sessionId: sessionId,
            health: store.healthOf(sessionId),
          });
          if (opening) refreshStatus(sessionId);
        },
      },
        h('span', { className: 'dsh-sh-dot', 'aria-hidden': 'true' }),
        ICON,
        h('span', null, text),
      );
    }

    /* --------------------------------------------------------------------- */
    /* Plugin                                                               */
    /* --------------------------------------------------------------------- */

    exports.name = PACKAGE_ID;
    exports.inject = ['slots', 'locale', 'remote', 'remote.commands'];

    exports.apply = function apply(ctx) {
      runtime.ctx = ctx;
      runtime.lang = typeof navigator !== 'undefined' && /^en\b/iu.test(navigator.language || '') ? 'en' : 'zh';

      var zh = loadDict('zh') || FALLBACK_ZH;
      var en = loadDict('en') || FALLBACK_EN;

      ctx.effect(function () {
        return ctx.locale.register(NS, { zh: zh, en: en });
      }, PACKAGE_ID + ': locale');

      ctx.effect(installStyles, PACKAGE_ID + ': styles');

      ctx.slots.inject(SLOT_TOOLBAR, function () {
        return ctx.slots.register({
          name: SLOT_TOOLBAR,
          id: PACKAGE_ID,
          // The expert picker uses order 0 in this same toolbar slot.
          order: 1,
          locale: NS,
        }, HandoffPill);
      }, PACKAGE_ID + ': toolbar handoff pill');

      ctx.slots.inject(SLOT_OVERLAY, function () {
        return ctx.slots.register({
          name: SLOT_OVERLAY,
          id: PACKAGE_ID + '.panel',
          locale: NS,
        }, HandoffOverlay);
      }, PACKAGE_ID + ': overlay panel');
    };

    return module.exports;
  },
});
