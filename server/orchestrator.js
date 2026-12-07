'use strict';
const config = require('./config');
const llm = require('./llm');
const { AGENTS, byId, modelFor, costMicro } = require('./agents');
const { now, uuid, json, monthKey, HttpError, fromMicro } = require('./util');
const { getSetting } = require('./db');
const { PIPELINE_RULES, NORMS } = require('./norms');
const { parseImages, createImageStore, getPolicy, imageTokens } = require('./images');

const MAX_ROUNDS = { quick: 1, standard: 2, full: 3 }; // всего попыток на шаг
const OUT_EST = { jarvis: 3000, ba: 6000, sa: 11000, arch: 6000, dev: 11000, ui: 9000, qa: 7000, cr: 5000, doc: 5000 };
const MASK_NOTE = 'Токены вида [КАРТА-1], [ТЕЛЕФОН-2], [ПИНФЛ-1], [ПАСПОРТ-1], [СЧЁТ-1], [ИНН-1], [EMAIL-1], [ФИО-1], [АДРЕС-1], [СЕКРЕТ-1], [CVV] — это замаскированные реальные данные. Используй их ровно в таком виде, не придумывай вместо них значения и не пытайся их раскрыть.';

const PLAN_TOOL = {
  name: 'submit_plan',
  description: 'Передать план работы команды агентов',
  input_schema: {
    type: 'object',
    required: ['title', 'summary', 'steps'],
    properties: {
      title: { type: 'string', description: 'Короткое название задачи, до 80 символов' },
      summary: { type: 'string', description: 'Что и зачем делаем, 1–3 предложения' },
      excluded: {
        type: 'array',
        items: { type: 'object', required: ['agent', 'reason'], properties: { agent: { type: 'string' }, reason: { type: 'string' } } },
      },
      steps: {
        type: 'array', minItems: 1, maxItems: 14,
        items: {
          type: 'object',
          required: ['id', 'agent', 'title', 'instructions', 'dependsOn', 'criteria'],
          properties: {
            id: { type: 'string', description: 's1, s2, …' },
            agent: { type: 'string', enum: AGENTS.map((a) => a.id) },
            title: { type: 'string' },
            instructions: { type: 'string', description: 'Поручение агенту: что сделать, на что опереться, что выдать' },
            dependsOn: { type: 'array', items: { type: 'string' } },
            artifacts: { type: 'array', items: { type: 'string' } },
            criteria: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 5 },
          },
        },
      },
    },
  },
};

const REVIEW_TOOL = {
  name: 'review_step',
  description: 'Результат приёмки работы агента',
  input_schema: {
    type: 'object',
    required: ['accepted', 'remarks', 'summary'],
    properties: {
      accepted: { type: 'boolean' },
      remarks: { type: 'array', items: { type: 'string' }, description: 'Конкретные замечания для доработки; пусто, если принято' },
      summary: { type: 'string', description: 'Одно предложение: что получено' },
    },
  },
};

function createOrchestrator({ db, events, skills, log }) {
  const imageStore = createImageStore(db);
  // Скриншоты получают все агенты, кроме ревьюера кода; приёмка шага и итог — без них
  const IMAGE_AGENTS_SKIP = new Set(['cr']);
  const IMAGE_NOTE = 'К задаче приложены скриншоты. Персональные данные на них закрашены пользователем: закрашенное не восстанавливай и не додумывай, называй такие места «закрашено».';
  /** Содержимое сообщения: скриншоты прогона (если есть и агенту они нужны) + текст. */
  function withImages(runId, text, agentId) {
    if (agentId && IMAGE_AGENTS_SKIP.has(agentId)) return text;
    if (!getPolicy(db).enabled) return text; // администратор выключил скриншоты — и у начатых прогонов они больше не уходят
    const imgs = imageStore.blocks(runId);
    if (!imgs.length) return text;
    return [...imgs, { type: 'text', text: `${IMAGE_NOTE}\n\n${text}` }];
  }
  const live = new Map(); // runId → { stopping, controllers:Set, executing }
  const state = (runId) => { if (!live.has(runId)) live.set(runId, { stopping: false, controllers: new Set(), executing: false }); return live.get(runId); };

  const q = {
    run: db.prepare('SELECT * FROM runs WHERE id = ?'),
    steps: db.prepare('SELECT * FROM steps WHERE run_id = ? ORDER BY idx'),
    step: db.prepare('SELECT * FROM steps WHERE id = ?'),
    user: db.prepare('SELECT * FROM users WHERE id = ?'),
    spent: db.prepare('SELECT COALESCE(SUM(cost_micro),0) s FROM usage WHERE user_id = ? AND month = ?'),
    spentAll: db.prepare('SELECT COALESCE(SUM(cost_micro),0) s FROM usage WHERE month = ?'),
    // резерв: недоизрасходованная оценка активных прогонов (бюджет «занят» с момента утверждения)
    reserved: db.prepare(`SELECT COALESCE(SUM(MAX(0, COALESCE(estimate_high_micro,0) - cost_micro)),0) s FROM runs
      WHERE user_id = ? AND status = 'running' AND id != ?`),
    reservedAll: db.prepare(`SELECT COALESCE(SUM(MAX(0, COALESCE(estimate_high_micro,0) - cost_micro)),0) s FROM runs
      WHERE status = 'running' AND id != ?`),
    activeByUser: db.prepare("SELECT COUNT(*) n FROM runs WHERE user_id = ? AND status IN ('planning','running')"),
    activeAll: db.prepare("SELECT COUNT(*) n FROM runs WHERE status IN ('planning','running')"),
  };

  // ── Представление ──────────────────────────────────────────────────────────
  function publicRun(r, withPlan = true) {
    const owner = q.user.get(r.user_id);
    const out = {
      id: r.id, title: r.title, task: r.task, mode: r.mode, depth: r.depth, agents: json(r.agents),
      visibility: r.visibility, status: r.status, costUsd: fromMicro(r.cost_micro),
      estimate: r.estimate_low_micro != null ? { lowUsd: fromMicro(r.estimate_low_micro), highUsd: fromMicro(r.estimate_high_micro) } : null,
      owner: owner ? { id: owner.id, name: owner.name } : null,
      createdAt: r.created_at, updatedAt: r.updated_at, approvedAt: r.approved_at, approvedVia: r.approved_via,
      finishedAt: r.finished_at, error: r.error, legacy: !!r.legacy,
      images: imageStore.list(r.id),
    };
    if (withPlan) out.plan = json(r.plan);
    return out;
  }
  function publicStep(s) {
    return {
      id: s.id, runId: s.run_id, planId: s.plan_id, idx: s.idx, agent: s.agent, title: s.title, status: s.status,
      round: s.round, model: s.model, dependsOn: json(s.depends_on, []), criteria: json(s.criteria, []),
      costUsd: fromMicro(s.cost_micro), tokensIn: s.tokens_in, tokensOut: s.tokens_out, review: json(s.review),
      startedAt: s.started_at, finishedAt: s.finished_at,
    };
  }

  function setRun(runId, fields) {
    const keys = Object.keys(fields);
    db.prepare(`UPDATE runs SET ${keys.map((k) => `${k} = @${k}`).join(', ')}, updated_at = @updated_at WHERE id = @id`)
      .run({ ...fields, updated_at: now(), id: runId });
  }
  function setStatus(runId, status, extra = {}) {
    setRun(runId, { status, ...extra });
    events.emit(runId, 'run.status', { status, error: extra.error || undefined });
  }
  function setStep(stepId, fields) {
    const keys = Object.keys(fields);
    db.prepare(`UPDATE steps SET ${keys.map((k) => `${k} = @${k}`).join(', ')} WHERE id = @id`).run({ ...fields, id: stepId });
  }
  const logEv = (runId, text, level = 'info', agent) => events.emit(runId, 'log', { text, level, agent });

  // ── Бюджет и учёт ──────────────────────────────────────────────────────────
  /**
   * Остаток бюджета в микродолларах: лимит − израсходовано в месяце − резерв активных прогонов.
   * @param {string} [excludeRunId] прогон, чей резерв не учитывать (его же сейчас и утверждаем)
   */
  function budgetLeftMicro(userId, excludeRunId = '') {
    const u = q.user.get(userId);
    const m = monthKey();
    const userLeft = u.monthly_budget_micro - q.spent.get(userId, m).s - q.reserved.get(userId, excludeRunId).s;
    const global = getSetting(db, 'globalMonthlyBudgetMicro', null);
    const globalLeft = global == null ? Infinity : global - q.spentAll.get(m).s - q.reservedAll.get(excludeRunId).s;
    return Math.min(userLeft, globalLeft);
  }
  const budgetLeft = (userId, excludeRunId) => fromMicro(budgetLeftMicro(userId, excludeRunId));
  // оценка одного вызова планирования (Opus): нужна свободная сумма хотя бы на него
  const PLAN_RESERVE_MICRO = 12000 * config.prices.opus.in + 4000 * config.prices.opus.out;
  /** Ограничение числа одновременно активных прогонов (планирование + исполнение) */
  function requireRunSlot(userId, excludeRunId = '') {
    const mine = q.activeByUser.get(userId).n - (excludeRunId && ['planning', 'running'].includes((q.run.get(excludeRunId) || {}).status) ? 1 : 0);
    if (mine >= config.limits.maxActiveRunsPerUser) {
      throw new HttpError(429, 'rate_limited', `Одновременно можно вести не больше ${config.limits.maxActiveRunsPerUser} прогонов — дождитесь завершения или остановите один из них`);
    }
    if (q.activeAll.get().n >= config.limits.maxActiveRunsTotal) {
      throw new HttpError(429, 'rate_limited', 'Студия сейчас загружена другими прогонами — попробуйте через несколько минут');
    }
  }
  /** Текст ошибки для пользователя: свои сообщения — как есть, внутренние — без подробностей. */
  function userMessage(e) {
    if (e instanceof HttpError || (e && e.expose)) return e.message;
    return 'внутренняя ошибка сервера';
  }
  function requirePlanningBudget(userId, runId, imgTokens) {
    // планирование читает и скриншоты: их токены (по цене opus) добавляются к резерву
    const extra = Math.ceil((imgTokens == null ? (runId ? imageStore.tokens(runId) : 0) : imgTokens) * config.prices.opus.in);
    if (budgetLeftMicro(userId, runId) < PLAN_RESERVE_MICRO + extra) {
      throw new HttpError(402, 'budget_exceeded', 'Бюджет месяца исчерпан или занят активными прогонами — обратитесь к администратору');
    }
  }
  function recordUsage(run, stepId, model, usage) {
    const cost = costMicro(model, usage);
    db.prepare(`INSERT INTO usage(user_id, run_id, step_id, model, tokens_in, tokens_out, cache_read, cache_write, cost_usd, cost_micro, month, ts)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(run.user_id, run.id, stepId, model,
      (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0),
      usage.output_tokens || 0, usage.cache_read_input_tokens || 0, usage.cache_creation_input_tokens || 0, fromMicro(cost), cost, monthKey(), now());
    db.prepare('UPDATE runs SET cost_micro = cost_micro + ? WHERE id = ?').run(cost, run.id);
    if (stepId) db.prepare('UPDATE steps SET cost_micro = cost_micro + ?, tokens_in = tokens_in + ?, tokens_out = tokens_out + ? WHERE id = ?')
      .run(cost, usage.input_tokens || 0, usage.output_tokens || 0, stepId);
    const runCost = q.run.get(run.id).cost_micro;
    events.emit(run.id, 'cost', { runCostUsd: fromMicro(runCost), stepId: stepId || null, stepCostUsd: fromMicro(cost) });
    return cost;
  }
  /** Вызов модели с учётом расходов, в том числе частичных — при ошибке и остановке. */
  async function callLLM(run, stepId, params) {
    try {
      const r = await llm.call(params);
      recordUsage(run, stepId, params.model, r.usage);
      return r;
    } catch (e) {
      if (e && e.partialUsage) {
        try { recordUsage(run, stepId, params.model, e.partialUsage); } catch (err) { log.warn({ err: err.message }, 'partial usage not recorded'); }
      }
      throw e;
    }
  }

  /**
   * Вызов, ответом на который должен быть инструмент. Claude Opus 5.5 не принимает принудительный вызов
   * (tool_choice «tool»/«any» → 400), поэтому инструмент выбирается моделью (auto), а поручение говорит,
   * что ответ — только вызов. Если модель ответила текстом, повторяем один раз с напоминанием.
   */
  async function callTool(run, stepId, params, toolName) {
    const r = await callLLM(run, stepId, params);
    if (r.toolInput) return r;
    log.warn({ run: run.id, tool: toolName, stop: r.stopReason }, 'tool not called, retrying once');
    const remind = `Ответ не принят: нужен вызов инструмента ${toolName}, без текста. Вызови ${toolName} сейчас.`;
    const messages = params.messages.map((m, i) => {
      if (i !== params.messages.length - 1) return m;
      const content = Array.isArray(m.content) ? [...m.content, { type: 'text', text: remind }] : `${m.content}\n\n${remind}`;
      return { ...m, content };
    });
    return callLLM(run, stepId, { ...params, messages });
  }

  /** Оценка стоимости плана в микродолларах (цена за 1 млн токенов = микродолларов за токен). */
  function estimateMicro(plan, depth, imgTokens = 0) {
    const rounds4 = depth === 'quick' ? 4 : depth === 'standard' ? 5 : 6; // раунды × 4: 1; 1,25; 1,5
    let point4 = 0;
    for (const s of plan.steps) {
      const p = config.prices[byId[s.agent].tier];
      const inTok = 14000 + 4000 * (s.dependsOn || []).length + (IMAGE_AGENTS_SKIP.has(s.agent) ? 0 : imgTokens);
      const outTok = OUT_EST[s.agent] || 6000;
      point4 += Math.round(inTok * p.in + outTok * p.out) * rounds4;
      if (depth !== 'quick') point4 += Math.round(6000 * config.prices.opus.in + 600 * config.prices.opus.out) * rounds4;
    }
    point4 += Math.round(8000 * config.prices.sonnet.in + 1500 * config.prices.sonnet.out) * 4; // итоговое резюме
    const cent = 10000;
    const toCents = (x) => Math.floor(x / cent + 0.5) * cent; // HALF_UP до цента
    return { lowMicro: toCents((point4 * 7) / 40), highMicro: toCents((point4 * 14) / 40) + cent };
  }
  function estimate(plan, depth, imgTokens = 0) {
    const e = estimateMicro(plan, depth, imgTokens);
    return { lowUsd: fromMicro(e.lowMicro), highUsd: fromMicro(e.highMicro), lowMicro: e.lowMicro, highMicro: e.highMicro };
  }

  // ── Промпты ───────────────────────────────────────────────────────────────
  function catalogText(allowed) {
    return AGENTS.filter((a) => a.id !== 'jarvis' || true)
      .filter((a) => !allowed || allowed.includes(a.id) || a.id === 'jarvis')
      .map((a) => `- ${a.id} — ${a.name}: ${a.role}. Артефакты: ${a.artifacts.join(', ')}.`).join('\n');
  }

  function jarvisSystem(extra) {
    const pm = skills.get('jarvis').content;
    return [
      { type: 'text', text: [
        'Ты — JARVIS, оркестратор Agent Studio проекта Milliy 3.0 (мобильный банк Национального банка Узбекистана).',
        'Ты получаешь задачу, решаешь, каких агентов привлечь, ставишь им поручения, принимаешь результат по критериям и собираешь итог.',
        'Агенты не общаются друг с другом напрямую: всё идёт через тебя.',
        MASK_NOTE,
        'Пиши по-русски, коротко и конкретно.',
        extra || '',
      ].join('\n') },
      { type: 'text', text: `<pm_skill>\n${pm}\n</pm_skill>\n\n${NORMS}`, cache_control: { type: 'ephemeral' } },
    ];
  }

  function agentSystem(agent) {
    const s = skills.get(agent.id).content;
    return [
      { type: 'text', text: `<skill name="${agent.skill}">\n${s}\n</skill>\n\n${PIPELINE_RULES}\n\n${NORMS}`, cache_control: { type: 'ephemeral' } },
      { type: 'text', text: [
        `Ты — ${agent.name} (${agent.short}) в команде Agent Studio проекта Milliy 3.0 (мобильный банк НБУ). Роль: ${agent.role}.`,
        'Работаешь по своему скиллу выше. Поручения ставит оркестратор JARVIS; результат он принимает по критериям приёмки.',
        'Правила:',
        '- Пиши по-русски. Результат — готовый к использованию артефакт в Markdown, без вступлений о том, что ты собираешься сделать.',
        `- ${MASK_NOTE}`,
        '- Не выдумывай факты об интеграциях, кодах ошибок платёжных систем, регуляторике и сроках: допущения выноси в раздел «Допущения и открытые вопросы» в конце.',
        agent.extra ? `- ${agent.extra}` : '',
      ].filter(Boolean).join('\n') },
    ];
  }

  // ── Планирование ───────────────────────────────────────────────────────────
  function validatePlan(raw, run) {
    if (!raw || !Array.isArray(raw.steps) || !raw.steps.length) throw new Error('JARVIS не вернул план');
    const allowed = run.mode === 'manual' ? json(run.agents, []) : null;
    const steps = [];
    const ids = new Set();
    raw.steps.slice(0, 14).forEach((s, i) => {
      if (!byId[s.agent]) return;
      if (allowed && s.agent !== 'jarvis' && !allowed.includes(s.agent)) return;
      let id = String(s.id || `s${i + 1}`).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 16) || `s${i + 1}`;
      if (ids.has(id)) id = `s${i + 1}x`;
      ids.add(id);
      steps.push({
        id, agent: s.agent, title: String(s.title || byId[s.agent].name).slice(0, 120),
        instructions: String(s.instructions || '').slice(0, 4000),
        dependsOn: Array.isArray(s.dependsOn) ? s.dependsOn.map(String) : [],
        artifacts: Array.isArray(s.artifacts) ? s.artifacts.map(String).slice(0, 6) : byId[s.agent].artifacts,
        criteria: (Array.isArray(s.criteria) ? s.criteria.map(String) : []).slice(0, 5),
      });
    });
    if (!steps.length) throw new Error('В плане нет допустимых шагов');
    for (const s of steps) s.dependsOn = s.dependsOn.filter((d) => ids.has(d) && d !== s.id);
    // Разрываем циклы: зависимость только на шаги, стоящие раньше в списке
    const order = new Map(steps.map((s, i) => [s.id, i]));
    for (const s of steps) s.dependsOn = s.dependsOn.filter((d) => order.get(d) < order.get(s.id));
    return {
      title: String(raw.title || '').slice(0, 100),
      summary: String(raw.summary || '').slice(0, 1500),
      excluded: Array.isArray(raw.excluded) ? raw.excluded.filter((e) => byId[e.agent]).map((e) => ({ agent: e.agent, reason: String(e.reason).slice(0, 300) })) : [],
      steps,
    };
  }

  async function plan(runId) {
    const run = q.run.get(runId);
    if (!run) return;
    const st = state(runId);
    st.stopping = false;
    try {
      let p;
      if (run.mode === 'single') {
        const agentId = json(run.agents, [])[0];
        const a = byId[agentId];
        p = {
          title: run.title, summary: `Прямое поручение агенту «${a.name}».`, excluded: [],
          steps: [{ id: 's1', agent: a.id, title: a.name, instructions: 'Выполни задачу пользователя полностью.', dependsOn: [], artifacts: a.artifacts, criteria: ['Задача выполнена полностью'] }],
        };
      } else {
        logEv(runId, 'Анализирую задачу и подбираю команду', 'info', 'jarvis');
        const prev = json(run.plan);
        const allowed = run.mode === 'manual' ? json(run.agents, []) : null;
        const user = [
          `Задача пользователя:\n<task>\n${run.task}\n</task>`,
          `Режим: ${run.mode === 'manual' ? `ручной — используй ТОЛЬКО агентов: ${allowed.join(', ')} (можно не всех, JARVIS может взять PM-пакет)` : 'авто — подбери минимально достаточный состав'}.`,
          `Глубина: ${run.depth === 'quick' ? 'быстрая (черновики, без доработок)' : run.depth === 'full' ? 'полная (QA и ревью кода обязательны, если есть код)' : 'стандартная'}.`,
          `Каталог агентов:\n${catalogText(allowed)}`,
          'Правила плана: шаги образуют граф зависимостей (dependsOn — id более ранних шагов); независимые шаги выполняются параллельно;',
          'в поручении укажи, на какие результаты опираться и что выдать; у каждого шага 1–4 проверяемых критерия приёмки;',
          'не привлекай агентов «на всякий случай» — в excluded перечисли неиспользованных агентов с причиной;',
          'если нужен код — добавь ревьюера кода (cr) после разработчика, при полной глубине — и QA; протокол согласования (doc) — когда задача про новую фичу.',
          prev && run.feedback ? `Предыдущий план:\n${JSON.stringify(prev)}\nЗамечания пользователя к нему:\n<feedback>\n${run.feedback}\n</feedback>\nПерестрой план с учётом замечаний.` : '',
          'Ответь только вызовом инструмента submit_plan.',
        ].filter(Boolean).join('\n\n');
        const ctrl = new AbortController();
        st.controllers.add(ctrl);
        // запас max_tokens: у Opus 5.5 рассуждение включено всегда и расходует тот же лимит
        const r = await callTool(run, null, {
          model: config.models.opus, system: jarvisSystem(), maxTokens: 16000,
          messages: [{ role: 'user', content: withImages(runId, user) }],
          tools: [PLAN_TOOL], signal: ctrl.signal, log,
        }, 'submit_plan').finally(() => st.controllers.delete(ctrl));
        p = validatePlan(r.toolInput, run);
      }
      if (st.stopping) return;
      const est = estimate(p, run.depth, imageStore.tokens(runId));
      const title = (p.title || run.title).slice(0, 100);
      setRun(runId, { plan: JSON.stringify(p), estimate_low_micro: est.lowMicro, estimate_high_micro: est.highMicro, title, status: 'awaiting_approval' });
      events.emit(runId, 'plan.ready', { plan: p, estimate: { lowUsd: est.lowUsd, highUsd: est.highUsd }, title });
      events.emit(runId, 'run.status', { status: 'awaiting_approval' });
      const fresh = q.run.get(runId);
      if (run.mode === 'single') {
        try {
          await approve(runId, { userId: run.user_id, via: 'auto', removeSteps: [] });
          return;
        } catch (e) {
          if (!(e instanceof HttpError)) throw e;
          // бюджет или лимит прогонов: оставляем план ждать утверждения, а не роняем прогон
          logEv(runId, e.message, 'warn', 'jarvis');
        }
      }
      events.bus.emit('run:plan_ready', { run: publicRun(q.run.get(runId)), userId: fresh.user_id });
    } catch (e) {
      if (st.stopping) return;
      log.error({ err: e.message, runId }, 'planning failed');
      setStatus(runId, 'failed', { error: `Не удалось составить план: ${userMessage(e)}`, finished_at: now() });
      const fresh = q.run.get(runId);
      events.bus.emit('run:failed', { run: publicRun(fresh), userId: fresh.user_id });
    }
  }

  // ── Утверждение ───────────────────────────────────────────────────────────
  /** Проверки утверждения без изменения состояния: статус, шаги, бюджет. */
  function prepareApproval(runId, removeSteps = []) {
    const run = q.run.get(runId);
    if (!run || run.status !== 'awaiting_approval') throw new HttpError(409, 'conflict', 'План уже не ждёт утверждения');
    const p = json(run.plan);
    const remove = new Set(Array.isArray(removeSteps) ? removeSteps.map(String) : []);
    const steps = p.steps.filter((s) => !remove.has(s.id));
    if (!steps.length) throw new HttpError(400, 'validation', 'В плане не осталось шагов');
    const ids = new Set(steps.map((s) => s.id));
    for (const s of steps) s.dependsOn = s.dependsOn.filter((d) => ids.has(d));
    p.steps = steps;
    const est = estimate(p, run.depth, imageStore.tokens(runId));
    requireRunSlot(run.user_id, runId);
    const left = budgetLeftMicro(run.user_id, runId);
    if (est.highMicro > left) {
      throw new HttpError(402, 'budget_exceeded', `Оценка до $${est.highUsd.toFixed(2)} превышает остаток бюджета месяца ($${fromMicro(Math.max(0, left)).toFixed(2)}) с учётом идущих прогонов. Попросите администратора увеличить бюджет или уберите шаги.`);
    }
    return { run, p, steps, est };
  }
  function checkApproval(runId, removeSteps) { prepareApproval(runId, removeSteps); return true; }

  async function approve(runId, { userId, via, removeSteps = [] }) {
    const { p, steps, est } = prepareApproval(runId, removeSteps);
    db.transaction(() => {
      db.prepare('DELETE FROM steps WHERE run_id = ?').run(runId);
      const ins = db.prepare(`INSERT INTO steps(id, run_id, plan_id, idx, agent, title, instructions, depends_on, criteria, artifact_names, model)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
      steps.forEach((s, i) => ins.run(uuid(), runId, s.id, i, s.agent, s.title, s.instructions, JSON.stringify(s.dependsOn), JSON.stringify(s.criteria), JSON.stringify(s.artifacts || []), modelFor(s.agent)));
      setRun(runId, { plan: JSON.stringify(p), estimate_low_micro: est.lowMicro, estimate_high_micro: est.highMicro, approved_at: now(), approved_by: userId, approved_via: via });
    })();
    setStatus(runId, 'running');
    logEv(runId, via === 'auto' ? 'Запускаю агента' : `План утверждён (${via === 'telegram' ? 'Telegram' : 'веб'}). Запускаю команду`, 'info', 'jarvis');
    for (const s of q.steps.all(runId)) events.emit(runId, 'step.status', { stepId: s.id, planId: s.plan_id, agent: s.agent, title: s.title, status: 'pending', round: 0 });
    execute(runId).catch((e) => log.error({ err: e.message, runId }, 'execute crashed'));
    return q.run.get(runId);
  }

  // ── Исполнение графа ─────────────────────────────────────────────────────
  async function execute(runId) {
    const st = state(runId);
    if (st.executing) return;
    st.executing = true;
    st.stopping = false;
    const running = new Map();
    const starts = new Map(); // сколько раз шаг запускался в этом проходе: защита от бесконечного цикла
    try {
      for (;;) {
        await new Promise((r) => setImmediate(r)); // уступаем event loop: сервер отвечает на запросы и при сбое логики
        if (st.stopping) break;
        const steps = q.steps.all(runId);
        const byPlan = new Map(steps.map((s) => [s.plan_id, s]));
        const done = (s) => s && (s.status === 'accepted' || s.status === 'skipped');
        // Шаги, чья зависимость упала, — пропускаем
        for (const s of steps) {
          if (s.status !== 'pending') continue;
          const deps = json(s.depends_on, []).map((d) => byPlan.get(d));
          if (deps.some((d) => d && d.status === 'failed')) {
            setStep(s.id, { status: 'skipped', finished_at: now() });
            events.emit(runId, 'step.status', { stepId: s.id, status: 'skipped', round: s.round });
            logEv(runId, `«${s.title}» пропущен: не выполнена зависимость`, 'warn', 'jarvis');
          }
        }
        const fresh = q.steps.all(runId);
        const ready = fresh.filter((s) => s.status === 'pending' && !running.has(s.id)
          && json(s.depends_on, []).every((d) => done(fresh.find((x) => x.plan_id === d) || { status: 'accepted' })));
        for (const s of ready) {
          if (running.size >= config.limits.maxConcurrentSteps) break;
          const n = (starts.get(s.id) || 0) + 1;
          starts.set(s.id, n);
          if (n > (MAX_ROUNDS.full + 2)) {
            setStep(s.id, { status: 'failed', finished_at: now() });
            events.emit(runId, 'step.status', { stepId: s.id, status: 'failed', round: s.round });
            logEv(runId, `«${s.title}» не удалось выполнить — шаг остановлен`, 'error', 'jarvis');
            continue;
          }
          running.set(s.id, runStep(runId, s.id).finally(() => running.delete(s.id)));
        }
        if (!running.size) break;
        await Promise.race(running.values());
      }
      await Promise.allSettled(running.values());
      if (st.stopping) return;
      await maybeAddFixStep(runId);
      const after = q.steps.all(runId);
      if (after.some((s) => s.status === 'pending')) { st.executing = false; return execute(runId); }
      await finalize(runId);
    } catch (e) {
      log.error({ err: e.message, runId }, 'execute failed');
      setStatus(runId, 'failed', { error: e.message, finished_at: now() });
    } finally {
      st.executing = false;
    }
  }

  function upstreamContext(runId, step) {
    const deps = json(step.depends_on, []);
    const all = q.steps.all(runId);
    const parts = [];
    let budget = config.limits.maxUpstreamChars;
    for (const d of deps) {
      const s = all.find((x) => x.plan_id === d);
      if (!s || !s.output) continue;
      const text = s.output.length > budget ? `${s.output.slice(0, budget)}\n…(обрезано)` : s.output;
      budget -= text.length;
      parts.push(`<result step="${s.plan_id}" agent="${s.agent}" title="${s.title}">\n${text}\n</result>`);
      if (budget <= 2000) break;
    }
    return parts.join('\n\n');
  }

  async function runStep(runId, stepId) {
    const st = state(runId);
    const run = q.run.get(runId);
    let step = q.step.get(stepId);
    const agent = byId[step.agent];
    const maxRounds = MAX_ROUNDS[run.depth] || 2;
    let remarks = null;
    let prevOutput = null;
    // прерванный шаг повторяет свой раунд; хотя бы одна попытка есть всегда (иначе шаг «застревает» в pending)
    for (let round = Math.min(step.round + 1, maxRounds); round <= maxRounds; round++) {
      if (st.stopping) return;
      if (budgetLeftMicro(run.user_id, runId) <= 0) {
        st.stopping = true;
        setStatus(runId, 'stopped', { error: 'Бюджет месяца исчерпан — прогон остановлен', finished_at: now() });
        logEv(runId, 'Бюджет месяца исчерпан. Остановил прогон', 'error', 'jarvis');
        return;
      }
      setStep(stepId, { status: round > 1 ? 'rework' : 'running', round, started_at: step.started_at || now() });
      logEv(runId, round > 1 ? `Возвращаю «${step.title}» на доработку (раунд ${round})` : `Поручаю «${step.title}» агенту ${agent.name}`, round > 1 ? 'warn' : 'info', 'jarvis');
      events.emit(runId, 'step.status', { stepId, status: round > 1 ? 'rework' : 'running', round });
      const p = json(run.plan);
      const userMsg = [
        `Задача пользователя:\n<task>\n${run.task}\n</task>`,
        p && p.summary ? `Цель работы команды: ${p.summary}` : '',
        `Твоё поручение от JARVIS — «${step.title}»:\n${step.instructions}`,
        `Критерии приёмки:\n${json(step.criteria, []).map((c) => `- ${c}`).join('\n')}`,
        step.note ? `Дополнительное указание пользователя: ${step.note}` : '',
        upstreamContext(runId, step) ? `Результаты других агентов, на которые нужно опереться:\n${upstreamContext(runId, step)}` : '',
        remarks ? `Это доработка. Твой прошлый результат:\n<previous>\n${prevOutput.slice(0, 30000)}\n</previous>\nЗамечания JARVIS, которые нужно устранить:\n${remarks.map((r) => `- ${r}`).join('\n')}\nВыдай полный исправленный артефакт целиком.` : '',
      ].filter(Boolean).join('\n\n');

      const ctrl = new AbortController();
      st.controllers.add(ctrl);
      let pending = '';
      let timer = null;
      const flush = () => { if (pending) { events.emit(runId, 'step.delta', { stepId, text: pending }); pending = ''; } timer = null; };
      let r;
      try {
        r = await callLLM(run, stepId, {
          model: step.model, system: agentSystem(agent), maxTokens: agent.maxTokens,
          messages: [{ role: 'user', content: withImages(runId, userMsg, agent.id) }], signal: ctrl.signal, log,
          onDelta: (t) => { pending += t; if (!timer) timer = setTimeout(flush, 150); },
        });
      } catch (e) {
        if (timer) clearTimeout(timer);
        flush();
        st.controllers.delete(ctrl);
        if (st.stopping) return;
        setStep(stepId, { status: 'failed', finished_at: now() });
        events.emit(runId, 'step.status', { stepId, status: 'failed', round });
        log.warn({ err: e.message, runId, stepId }, 'step failed');
        logEv(runId, `«${step.title}»: ошибка — ${userMessage(e)}`, 'error', step.agent);
        return;
      }
      if (timer) clearTimeout(timer);
      flush();
      st.controllers.delete(ctrl);
      const output = r.text + (r.stopReason === 'max_tokens' ? '\n\n> ⚠️ Ответ обрезан по лимиту длины.' : '');
      setStep(stepId, { output });
      events.emit(runId, 'step.output', { stepId, round, agent: step.agent, text: output });
      saveArtifacts(run, q.step.get(stepId), output);
      if (r.maskedCount) logEv(runId, `Сервер дополнительно замаскировал ${r.maskedCount} знач. перед отправкой`, 'warn', 'jarvis');

      // Приёмка
      if (run.depth === 'quick' || run.mode === 'single') {
        setStep(stepId, { status: 'accepted', finished_at: now(), review: JSON.stringify({ accepted: true, remarks: [], summary: 'Принято без проверки (быстрый режим)' }) });
        events.emit(runId, 'step.status', { stepId, status: 'accepted', round });
        return;
      }
      setStep(stepId, { status: 'review' });
      events.emit(runId, 'step.status', { stepId, status: 'review', round });
      let review;
      try {
        review = await reviewStep(run, q.step.get(stepId), output, round, maxRounds);
      } catch (e) {
        // остановка во время приёмки — шаг не принимаем (он уже возвращён в «ожидает»)
        if (st.stopping) return;
        log.warn({ err: e.message, runId, stepId }, 'review failed');
        review = { accepted: true, remarks: [], summary: `Приёмка не выполнена (${userMessage(e)}) — принято без проверки` };
      }
      if (st.stopping) return;
      const last = round >= maxRounds;
      const accepted = review.accepted || last;
      const rv = { ...review, accepted, round, forced: !review.accepted && last };
      setStep(stepId, { review: JSON.stringify(rv) });
      events.emit(runId, 'step.review', { stepId, accepted: review.accepted, remarks: review.remarks, summary: review.summary, round, forced: rv.forced });
      if (accepted) {
        setStep(stepId, { status: 'accepted', finished_at: now() });
        events.emit(runId, 'step.status', { stepId, status: 'accepted', round });
        if (rv.forced) logEv(runId, `«${step.title}» принят с замечаниями: лимит доработок исчерпан`, 'warn', 'jarvis');
        else logEv(runId, `«${step.title}» принят`, 'info', 'jarvis');
        return;
      }
      remarks = review.remarks.length ? review.remarks : ['Не выполнены критерии приёмки'];
      prevOutput = output;
      step = q.step.get(stepId);
    }
  }

  async function reviewStep(run, step, output, round, maxRounds) {
    const ctrl = new AbortController();
    const st = state(run.id);
    st.controllers.add(ctrl);
    try {
      const r = await callTool(run, step.id, {
        model: config.models.opus, maxTokens: 8000, log, signal: ctrl.signal,
        system: jarvisSystem('Сейчас ты принимаешь работу агента. Будь требователен к сути, но не придирайся к стилю. Возвращай на доработку только при невыполненных критериях или фактических ошибках; замечания — конкретные и выполнимые.'),
        messages: [{ role: 'user', content: [
          `Задача пользователя:\n<task>\n${run.task}\n</task>`,
          `Шаг «${step.title}» (агент ${byId[step.agent].name}), раунд ${round} из ${maxRounds}.`,
          `Поручение:\n${step.instructions}`,
          `Критерии приёмки:\n${json(step.criteria, []).map((c) => `- ${c}`).join('\n')}`,
          `Результат агента:\n<result>\n${output.slice(0, 50000)}\n</result>`,
          'Ответь только вызовом инструмента review_step.',
        ].join('\n\n') }],
        tools: [REVIEW_TOOL],
      }, 'review_step');
      const t = r.toolInput || {};
      return { accepted: !!t.accepted, remarks: Array.isArray(t.remarks) ? t.remarks.map(String).slice(0, 10) : [], summary: String(t.summary || '') };
    } finally {
      st.controllers.delete(ctrl);
    }
  }

  // Исправление кода после ревью с вердиктом «ОТКЛОНИТЬ» (один раз за прогон)
  async function maybeAddFixStep(runId) {
    const run = q.run.get(runId);
    if (run.depth === 'quick') return;
    const steps = q.steps.all(runId);
    if (steps.some((s) => s.plan_id.startsWith('fix'))) return;
    const cr = steps.find((s) => s.agent === 'cr' && s.status === 'accepted' && /Вердикт:\s*ОТКЛОНИТЬ/i.test(s.output || ''));
    const dev = steps.filter((s) => s.agent === 'dev' && s.status === 'accepted');
    if (!cr || !dev.length) return;
    const qa = steps.find((s) => s.agent === 'qa' && s.status === 'accepted');
    const deps = [...dev.map((d) => d.plan_id), cr.plan_id, ...(qa ? [qa.plan_id] : [])];
    const id = uuid();
    const s = {
      id, run_id: runId, plan_id: 'fix1', idx: steps.length, agent: 'dev', title: 'Исправление кода по ревью',
      instructions: 'Исправь все замечания уровня 🔴 и 🟠 из ревью кода (и дефекты QA, если есть). Выдай исправленные файлы целиком и список исправлений: замечание → что изменено.',
      depends_on: JSON.stringify(deps), criteria: JSON.stringify(['Все замечания 🔴 и 🟠 из ревью устранены', 'Исправленные файлы приведены целиком']),
      artifact_names: JSON.stringify(['Исправленный код']), model: modelFor('dev'),
    };
    db.prepare(`INSERT INTO steps(id, run_id, plan_id, idx, agent, title, instructions, depends_on, criteria, artifact_names, model)
      VALUES (@id, @run_id, @plan_id, @idx, @agent, @title, @instructions, @depends_on, @criteria, @artifact_names, @model)`).run(s);
    logEv(runId, 'Ревьюер отклонил код — добавляю шаг исправления', 'warn', 'jarvis');
    events.emit(runId, 'step.added', { step: publicStep(q.step.get(id)) });
  }

  function saveArtifacts(run, step, output) {
    const agent = byId[step.agent];
    const version = db.prepare('SELECT COALESCE(MAX(version),0)+1 v FROM artifacts WHERE run_id = ? AND key = ?').get(run.id, step.plan_id).v;
    const items = [{ key: step.plan_id, name: step.title, kind: 'md', content: output }];
    const blocks = [...output.matchAll(/```(html|yaml|yml|csv)\s*\n([\s\S]*?)```/g)];
    const seen = {};
    for (const [, lang, body] of blocks) {
      const kind = lang === 'yml' ? 'yaml' : lang;
      seen[kind] = (seen[kind] || 0) + 1;
      if (seen[kind] > 1 && kind !== 'yaml') continue;
      const label = kind === 'html' ? 'Прототип' : kind === 'yaml' ? 'OpenAPI' : 'Задачи Jira';
      if (kind === 'yaml' && !/openapi\s*:/i.test(body)) continue;
      items.push({ key: `${step.plan_id}.${kind}${seen[kind] > 1 ? seen[kind] : ''}`, name: `${label} — ${step.title}`, kind, content: body.trim() });
    }
    void agent;
    for (const it of items) {
      const id = uuid();
      db.prepare('INSERT INTO artifacts(id, run_id, step_id, key, name, kind, version, content, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(id, run.id, step.id, it.key, it.name, it.kind, version, it.content, now());
      events.emit(run.id, 'artifact', { artifact: { id, runId: run.id, stepId: step.id, key: it.key, name: it.name, kind: it.kind, version, createdAt: now() } });
    }
  }

  async function finalize(runId) {
    const run = q.run.get(runId);
    const steps = q.steps.all(runId);
    const failed = steps.filter((s) => s.status === 'failed');
    let summary = '';
    if (!failed.length || steps.some((s) => s.status === 'accepted')) {
      try {
        const r = await callLLM(run, null, {
          model: config.models.sonnet, maxTokens: 2000, log, system: jarvisSystem(),
          messages: [{ role: 'user', content: [
            `Задача:\n<task>\n${run.task}\n</task>`,
            `Итоги шагов:\n${steps.map((s) => `- ${s.title} (${byId[s.agent].name}): ${s.status}${json(s.review) ? ` — ${json(s.review).summary}` : ''}`).join('\n')}`,
            'Напиши итоговое резюме для руководителя проекта: что готово, ключевые решения, риски и открытые вопросы (сведи из разделов «Допущения и открытые вопросы»), следующие шаги. До 300 слов, Markdown.',
          ].join('\n\n') }],
        });
        summary = r.text;
        const id = uuid();
        // после перезапуска шагов резюме пишется новой версией, а не второй «версией 1»
        const summaryVersion = (db.prepare("SELECT MAX(version) v FROM artifacts WHERE run_id = ? AND key = 'summary'").get(runId).v || 0) + 1;
        db.prepare('INSERT INTO artifacts(id, run_id, step_id, key, name, kind, version, content, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
          .run(id, runId, null, 'summary', 'Итоговое резюме JARVIS', 'md', summaryVersion, summary, now());
        events.emit(runId, 'artifact', { artifact: { id, runId, stepId: null, key: 'summary', name: 'Итоговое резюме JARVIS', kind: 'md', version: summaryVersion, createdAt: now() } });
      } catch (e) {
        logEv(runId, `Не удалось составить резюме: ${userMessage(e)}`, 'warn', 'jarvis');
      }
    }
    const status = failed.length && !steps.some((s) => s.status === 'accepted') ? 'failed' : 'done';
    const error = failed.length ? `Не выполнены шаги: ${failed.map((s) => s.title).join(', ')}` : null;
    setStatus(runId, status, { finished_at: now(), error });
    const fresh = q.run.get(runId);
    events.emit(runId, 'run.done', { summary, costUsd: fromMicro(fresh.cost_micro), status });
    events.bus.emit(status === 'done' ? 'run:done' : 'run:failed', { run: publicRun(fresh), userId: fresh.user_id });
  }

  // ── Управление ───────────────────────────────────────────────────────────
  function create(user, body) {
    const mode = ['auto', 'manual', 'single'].includes(body.mode) ? body.mode : 'auto';
    const depth = ['quick', 'standard', 'full'].includes(body.depth) ? body.depth : 'standard';
    const rawTask = String(body.task || '').trim();
    if (rawTask.length < 5) throw new HttpError(400, 'validation', 'Опишите задачу подробнее');
    if (rawTask.length > config.limits.maxTaskChars) throw new HttpError(400, 'validation', `Задача длиннее ${config.limits.maxTaskChars} символов`);

    let agents = null;
    if (mode === 'manual') {
      agents = (Array.isArray(body.agents) ? body.agents : []).filter((a) => byId[a] && a !== 'jarvis');
      if (!agents.length) throw new HttpError(400, 'validation', 'Выберите хотя бы одного агента');
    }
    if (mode === 'single') {
      if (!byId[body.agent]) throw new HttpError(400, 'validation', 'Выберите агента');
      agents = [body.agent];
    }
    // Скриншоты: формат и размеры проверяются до слотов и бюджета, метаданные вырезаются
    const images = parseImages(body.images, getPolicy(db));
    requireRunSlot(user.id);
    requirePlanningBudget(user.id, null, images.reduce((t, im) => t + imageTokens(im.width, im.height), 0));
    // Клиент маскирует до отправки; всё, что он пропустил, маскируем здесь, до записи в БД
    const task = llm.serverMask(rawTask).text;
    const id = uuid();
    const title = task.split('\n')[0].slice(0, 80);
    const ts = now();
    db.transaction(() => {
      db.prepare(`INSERT INTO runs(id, user_id, title, task, mode, depth, agents, visibility, status, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(id, user.id, title, task, mode, depth, agents ? JSON.stringify(agents) : null,
        body.visibility === 'team' ? 'team' : 'private', 'planning', ts, ts);
      imageStore.save(id, images, ts);
    })();
    events.emit(id, 'run.status', { status: 'planning' });
    setImmediate(() => plan(id).catch((e) => log.error({ err: e.message, runId: id }, 'plan crashed')));
    return q.run.get(id);
  }

  function replan(runId, feedback) {
    const run = q.run.get(runId);
    if (!['awaiting_approval', 'rejected'].includes(run.status)) throw new HttpError(409, 'conflict', 'Перепланировать можно только неутверждённый план');
    const raw = String(feedback || '').trim().slice(0, 5000);
    if (!raw) throw new HttpError(400, 'validation', 'Напишите, что изменить');
    const f = llm.serverMask(raw, [run.task, run.feedback || '', run.plan || '']).text;
    requireRunSlot(run.user_id, runId);
    requirePlanningBudget(run.user_id, runId);
    setStatus(runId, 'planning', { feedback: f });
    setImmediate(() => plan(runId).catch((e) => log.error({ err: e.message, runId: runId }, 'plan crashed')));
    return q.run.get(runId);
  }

  function reject(runId) {
    const run = q.run.get(runId);
    if (run.status !== 'awaiting_approval') throw new HttpError(409, 'conflict', 'План уже не ждёт утверждения');
    setStatus(runId, 'rejected', { finished_at: now() });
    return q.run.get(runId);
  }

  function stop(runId) {
    const run = q.run.get(runId);
    if (!['planning', 'running', 'awaiting_approval'].includes(run.status)) throw new HttpError(409, 'conflict', 'Прогон уже завершён');
    const st = state(runId);
    st.stopping = true;
    for (const c of st.controllers) c.abort();
    db.prepare("UPDATE steps SET status = 'pending', round = MAX(round - 1, 0) WHERE run_id = ? AND status IN ('running','review','rework')").run(runId);
    setStatus(runId, 'stopped', { finished_at: now(), error: 'Остановлен пользователем' });
    logEv(runId, 'Прогон остановлен', 'warn', 'jarvis');
    return q.run.get(runId);
  }

  function rerun(runId, stepId, note) {
    const run = q.run.get(runId);
    if (['planning', 'awaiting_approval', 'rejected'].includes(run.status)) throw new HttpError(409, 'conflict', 'Прогон ещё не запущен');
    if (state(runId).executing) throw new HttpError(409, 'conflict', 'Дождитесь окончания текущих шагов или остановите прогон');
    const steps = q.steps.all(runId);
    const target = steps.find((s) => s.id === stepId);
    if (!target) throw new HttpError(404, 'not_found', 'Шаг не найден');
    const rawNote = String(note || '').trim().slice(0, 2000);
    const cleanNote = rawNote ? llm.serverMask(rawNote, [run.task, run.feedback || '']).text : null;
    const reset = new Set([target.plan_id]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const s of steps) if (!reset.has(s.plan_id) && json(s.depends_on, []).some((d) => reset.has(d))) { reset.add(s.plan_id); grew = true; }
    }
    // повтор шагов тоже стоит денег: нужна свободная сумма на их оценку
    const again = estimateMicro({ steps: steps.filter((s) => reset.has(s.plan_id)).map((s) => ({ agent: s.agent, dependsOn: json(s.depends_on, []) })) }, run.depth, imageStore.tokens(runId));
    requireRunSlot(run.user_id, runId);
    if (again.highMicro > budgetLeftMicro(run.user_id, runId)) {
      throw new HttpError(402, 'budget_exceeded', `Повтор шагов оценивается до $${fromMicro(again.highMicro).toFixed(2)} — это больше остатка бюджета месяца`);
    }
    db.prepare('UPDATE runs SET estimate_high_micro = cost_micro + ? WHERE id = ?').run(again.highMicro, runId);
    for (const s of steps) {
      if (!reset.has(s.plan_id)) continue;
      setStep(s.id, { status: 'pending', round: 0, review: null, finished_at: null, note: s.id === stepId ? cleanNote : s.note });
      events.emit(runId, 'step.status', { stepId: s.id, status: 'pending', round: 0 });
    }
    setStatus(runId, 'running', { finished_at: null, error: null });
    logEv(runId, `Перезапуск с шага «${target.title}» (${reset.size} шаг.)`, 'info', 'jarvis');
    execute(runId).catch((e) => log.error({ err: e.message, runId }, 'execute crashed'));
    return q.run.get(runId);
  }

  // После рестарта сервера продолжаем незавершённые прогоны
  function resumeAll() {
    for (const r of db.prepare("SELECT id, status FROM runs WHERE status IN ('planning','running')").all()) {
      if (r.status === 'planning') { setImmediate(() => plan(r.id).catch((e) => log.error({ err: e.message, runId: r.id }, 'plan crashed'))); continue; }
      db.prepare("UPDATE steps SET status = 'pending', round = MAX(round - 1, 0) WHERE run_id = ? AND status IN ('running','review','rework')").run(r.id);
      logEv(r.id, 'Сервер перезапущен — продолжаю прогон', 'warn', 'jarvis');
      setImmediate(() => execute(r.id).catch((e) => log.error({ err: e.message, runId: r.id }, 'execute crashed')));
    }
  }

  return { create, approve, checkApproval, replan, reject, stop, rerun, resumeAll, publicRun, publicStep, budgetLeft, estimate, validatePlan, imageStore };
}

module.exports = { createOrchestrator, PLAN_TOOL, REVIEW_TOOL };
