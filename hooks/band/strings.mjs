// The band's UI chrome, one table per locale. English is the default and the
// fallback, so a missing or half-finished translation never hides a label.
// Only the band's own strings live here: the prompts, skills and board stay English.

export const DEFAULT_LOCALE = 'en';

const EN = {
  // Compact row.
  lastCost: 'last ${cost}',
  reuse: 'reuse',
  reuseShare: '${percent}% reuse',
  callersOpen: '⚠ ${count} callers open',
  testsPass: '✓ ${count} tests',
  testsFail: '✗ ${count} failed',
  testsStale: 'no test since change',
  review: 'Review',
  audit: 'Audit',
  board: 'Board',
  details: 'Details',
  compact: 'Compact',
  copy: 'Copy',
  // Details view.
  cost: 'cost',
  tokens: 'tokens',
  agentTime: 'agent time',
  callers: 'callers',
  tests: 'tests',
  lastAndAvg: 'last ${last} · ⌀ ${avg}',
  turnOne: '1 turn',
  turnMany: '${count} turns',
  avgTurn: '⌀ ${time} / turn',
  openCount: '${count} open',
  afterLastChange: 'after last change',
  lastRun: 'last run',
  codeChangedSince: 'code changed since',
  // Notices.
  taskCopied: 'Task copied as Markdown',
  copyFailed: 'Copy failed: ${reason}',
  boardOpenFailed: 'ponytail band: could not open the board',
  boardWriteFailed: 'ponytail band: could not write the board',
  ledgerWriteFailed: 'ponytail band: could not write the task ledger. Reopen the session to retry.',
  ledgerRestoreFailed: 'ponytail band: could not restore the task ledger. Reopen the session to retry. ${error}',
  threadRefreshFailed: 'ponytail band: could not refresh thread details',
  webhookRefused: 'ponytail band: ${reason}',
  webhookUnreachable: 'ponytail band: webhook unreachable',
  webhookAnswered: 'ponytail band: webhook answered ${status}',
};

// Simplified Chinese, the locale of i18n/README.zh-CN.md.
const ZH_CN = {
  lastCost: '上次 ${cost}',
  reuse: '复用',
  reuseShare: '复用 ${percent}%',
  callersOpen: '⚠ ${count} 个调用点待处理',
  testsPass: '✓ ${count} 项测试',
  testsFail: '✗ ${count} 项失败',
  testsStale: '改动后尚未测试',
  review: '审查',
  audit: '审计',
  board: '看板',
  details: '详情',
  compact: '收起',
  copy: '复制',
  cost: '成本',
  tokens: 'Token',
  agentTime: '代理耗时',
  callers: '调用方',
  tests: '测试',
  lastAndAvg: '上次 ${last} · ⌀ ${avg}',
  turnOne: '1 轮',
  turnMany: '${count} 轮',
  avgTurn: '⌀ 每轮 ${time}',
  openCount: '${count} 个待处理',
  afterLastChange: '上次改动后',
  lastRun: '上次运行',
  codeChangedSince: '此后代码有改动',
  taskCopied: '任务已复制为 Markdown',
  copyFailed: '复制失败：${reason}',
  boardOpenFailed: 'ponytail band：无法打开看板',
  boardWriteFailed: 'ponytail band：无法写入看板',
  ledgerWriteFailed: 'ponytail band：无法写入任务台账，请重新打开会话后重试。',
  ledgerRestoreFailed: 'ponytail band：无法恢复任务台账，请重新打开会话后重试。${error}',
  threadRefreshFailed: 'ponytail band：无法刷新会话详情',
  webhookRefused: 'ponytail band：${reason}',
  webhookUnreachable: 'ponytail band：无法连接 webhook',
  webhookAnswered: 'ponytail band：webhook 返回 ${status}',
};

const TABLES = { en: EN, 'zh-cn': ZH_CN };
export const LOCALES = Object.keys(TABLES);
export { TABLES };

// 'ZH_CN', 'zh' and 'zh-Hans' all reach the same table; an unshipped language
// (including zh-TW, which is not simplified) gets English rather than a guess.
export function normalizeLocale(value) {
  const raw = String(value || '').trim().toLowerCase().replace(/_/g, '-');
  if (!raw) return DEFAULT_LOCALE;
  if (TABLES[raw]) return raw;
  const base = raw.split('-')[0];
  return LOCALES.find((locale) => locale.split('-')[0] === base) || DEFAULT_LOCALE;
}

// A missing value stays as ${name} so a broken call is visible, not blank.
export function t(locale, key, vars = {}) {
  const template = TABLES[normalizeLocale(locale)][key] ?? EN[key] ?? key;
  return template.replace(/\$\{(\w+)\}/g, (match, name) => (name in vars ? String(vars[name]) : match));
}


