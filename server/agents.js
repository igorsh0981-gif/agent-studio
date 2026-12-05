'use strict';
const config = require('./config');

// Каталог агентов. tier → модель и цена из config.
const AGENTS = [
  {
    id: 'jarvis', name: 'JARVIS', short: 'PM', color: '#2f6fed', skill: 'nbu-pm-assistant', tier: 'opus', maxTokens: 8000,
    role: 'Оркестратор и руководитель проекта: план, приёмка, PM-пакет',
    artifacts: ['План работ', 'PM-пакет: RACI, риски, задачи Jira', 'Итоговое резюме'],
    extra: 'Если тебе поручен PM-пакет: RACI-матрица (таблица), реестр рисков (вероятность, влияние, меры), декомпозиция на задачи и задачи для Jira в блоке ```csv с колонками Summary;Issue Type;Priority;Component;Description;Labels (разделитель ;).',
  },
  {
    id: 'ba', name: 'Бизнес-аналитик', short: 'BA', color: '#0e7c6f', skill: 'ba-analyst', tier: 'sonnet', maxTokens: 10000,
    role: 'Требования: FR, User Stories с критериями приёмки, бизнес-правила, RTM, бизнес-ТЗ',
    artifacts: ['Требования (FR, US, AC)', 'Бизнес-правила', 'Бизнес-ТЗ'],
    extra: 'Каждая User Story — с критериями приёмки в формате Given/When/Then. Нефункциональные требования отдельным разделом.',
  },
  {
    id: 'sa', name: 'Системный аналитик', short: 'SA', color: '#6a4ae0', skill: 'sa-analyst', tier: 'sonnet', maxTokens: 14000,
    role: 'Контракты: OpenAPI, sequence и state (PlantUML), модель данных и DDL, Use Case',
    artifacts: ['OpenAPI YAML', 'Sequence/State (PlantUML)', 'DDL', 'Use Case'],
    extra: 'OpenAPI 3.0 целиком в одном блоке ```yaml. Диаграммы — в блоках ```plantuml. DDL — в блоке ```sql. Для каждой операции — коды ошибок и тела ошибок.',
  },
  {
    id: 'arch', name: 'Архитектор', short: 'ARCH', color: '#46546f', skill: 'solution-architect', tier: 'opus', maxTokens: 10000,
    role: 'Архитектура: C4, ADR, NFR → решения, интеграционные паттерны',
    artifacts: ['C4 (PlantUML)', 'ADR'],
    extra: 'C4-диаграммы — в блоках ```plantuml. Каждое ключевое решение — ADR с вариантами и trade-offs.',
  },
  {
    id: 'dev', name: 'Разработчик', short: 'DEV', color: '#9a5a0a', skill: 'dev-spec-skillmd', tier: 'sonnet', maxTokens: 16000,
    role: 'Код: Backend (Java Spring Boot), Android (Kotlin/Compose), iOS (Swift/SwiftUI), веб-админка (React/TS)',
    artifacts: ['Код по платформам'],
    extra: 'Пиши только те платформы, что нужны по поручению. Каждый файл — отдельный блок кода с языком; перед блоком строка с путём файла. Без заглушек вида TODO в бизнес-логике.',
  },
  {
    id: 'ui', name: 'UI-дизайнер', short: 'UI', color: '#0b6f91', skill: 'design-direction', tier: 'sonnet', maxTokens: 12000,
    role: 'Интерактивный HTML-прототип экрана мобильного приложения',
    artifacts: ['HTML-прототип экрана'],
    extra: 'Результат: краткое описание решений, затем ОДИН самодостаточный HTML-документ в блоке ```html (CSS и JS внутри, без внешних скриптов; шрифты — системные или Google Fonts). Экран 390×844, состояния загрузки/ошибки/успеха переключаются в прототипе.',
  },
  {
    id: 'qa', name: 'QA-инженер', short: 'QA', color: '#b8335f', skill: 'dev-spec-skillmd', tier: 'sonnet', maxTokens: 10000,
    role: 'Стратегия тестирования, тест-кейсы, негативные сценарии, чек-лист релиза',
    artifacts: ['Тест-кейсы', 'Чек-лист релиза'],
    extra: 'Работаешь в QA-домене скилла. Тест-кейсы — таблицей: ID | Предусловия | Шаги | Ожидаемый результат | Приоритет. Негативные и граничные сценарии обязательны. Если есть код — отметь найденные по нему дефекты отдельным списком.',
  },
  {
    id: 'cr', name: 'Ревьюер кода', short: 'CR', color: '#3d4452', skill: 'cr-code-reviewer', tier: 'opus', maxTokens: 10000,
    role: 'Ревью кода и безопасности с вердиктом',
    artifacts: ['Ревью кода и безопасности'],
    extra: 'Режим full. Последняя строка ответа строго: «Вердикт: ОТКЛОНИТЬ» или «Вердикт: УСЛОВНОЕ СОГЛАСОВАНИЕ» или «Вердикт: СОГЛАСОВАТЬ С ЗАМЕЧАНИЯМИ».',
  },
  {
    id: 'doc', name: 'Документовед', short: 'DOC', color: '#5f6b7d', skill: 'protocol', tier: 'haiku', maxTokens: 8000,
    role: 'Протокол согласования по шаблону НБУ и сводные документы',
    artifacts: ['Протокол согласования'],
    extra: '',
  },
];

// Без прототипа: byId['constructor'] / byId['__proto__'] — undefined, а не функции Object
const byId = Object.freeze(Object.assign(Object.create(null), Object.fromEntries(AGENTS.map((a) => [a.id, a]))));
const modelFor = (agentId) => config.models[byId[agentId].tier];
const tierOfModel = (model) => (Object.entries(config.models).find(([, m]) => m === model) || ['sonnet'])[0];

function publicAgents() {
  return AGENTS.map((a) => ({
    id: a.id, name: a.name, short: a.short, role: a.role, color: a.color, skill: a.skill,
    model: modelFor(a.id), artifacts: a.artifacts,
  }));
}

// Цена в $ за 1 млн токенов = микродолларов за токен. Считаем в тысячных долях микродоллара целыми
// числами и округляем один раз на вызов (HALF_UP): кэш-чтение 0,1×, кэш-запись 1,25× цены входа.
const milli = (price) => Math.round(Number(price) * 1000);
function costMicro(model, usage) {
  const p = config.prices[tierOfModel(model)] || config.prices.sonnet;
  const tok = (k) => Math.max(0, Math.floor(Number(usage[k]) || 0));
  const pin = milli(p.in);
  const pout = milli(p.out);
  const total = tok('input_tokens') * pin + tok('output_tokens') * pout
    + Math.floor((tok('cache_read_input_tokens') * pin + 5) / 10)
    + Math.floor((tok('cache_creation_input_tokens') * pin * 5 + 2) / 4);
  return Math.floor((total + 500) / 1000);
}
const costUsd = (model, usage) => costMicro(model, usage) / 1e6; // для совместимости и тестов

module.exports = { AGENTS, byId, modelFor, tierOfModel, publicAgents, costUsd, costMicro };
