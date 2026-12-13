import { fail } from '../http';
import type { Env } from '../types';
import { L1_MS } from './cache';
import { RECEIVED } from './mailboxes';
import { invalidateOtp } from './otp-cache';
import { inboxHub } from './inbox-hub';
import { boxVersion, publishVersion, userVersion } from './versions';

type MatchType = 'sender' | 'domain' | 'subject';
type Action = 'allow' | 'block';
export interface Rule { id: string; action: Action; matchType: MatchType; pattern: string }
const RULE_COLUMNS = 'id, action, match_type matchType, pattern';
const MAX_RULES = 100;
const lookups = new Map<string, { rules: Rule[]; until: number }>();
const refreshes = new Map<string, Promise<void>>();
const keyFor = (owner: string | null) => owner === null ? 'filter:global' : 'filter:user:' + owner;

export function filterRules(env: Env, owner: string | null) {
  return env.DB.prepare('SELECT ' + RULE_COLUMNS + ', hit_count hitCount, created_at createdAt FROM mail_filter_rule WHERE user_id IS ? ORDER BY created_at DESC, id')
    .bind(owner).all<Rule & { hitCount: number; createdAt: number }>().then(result => result.results);
}

async function loadRules(env: Env, owner: string | null): Promise<Rule[]> {
  const { results } = await env.DB.prepare('SELECT ' + RULE_COLUMNS + ' FROM mail_filter_rule WHERE user_id IS ?').bind(owner).all<Rule>();
  return results;
}

function remember(key: string, rules: Rule[]) {
  lookups.delete(key);
  if (lookups.size >= 512) lookups.delete(lookups.keys().next().value!);
  lookups.set(key, { rules, until: Date.now() + L1_MS });
  return rules;
}

async function rulesFor(env: Env, owner: string | null) {
  const key = keyFor(owner);
  const entry = lookups.get(key);
  if (entry && entry.until > Date.now()) return entry.rules;
  await refreshes.get(key);
  const current = lookups.get(key);
  if (current && current.until > Date.now()) return current.rules;
  const snapshot = await env.SITE_CONFIG.get<Rule[]>(key, 'json').catch(() => null);
  await refreshes.get(key);
  const refreshed = lookups.get(key);
  if (refreshed && refreshed.until > Date.now()) return refreshed.rules;
  if (Array.isArray(snapshot)) return remember(key, snapshot);
  // Cache an empty scope too, so new accounts do not read D1 on every cold isolate.
  await refreshRules(env, owner);
  return lookups.get(key)?.rules ?? await loadRules(env, owner);
}

export async function activeRules(env: Env, owner: string | null) {
  const [global, user] = await Promise.all([rulesFor(env, null), owner === null ? [] : rulesFor(env, owner)]);
  return [...global, ...user];
}

async function refreshRules(env: Env, owner: string | null) {
  const key = keyFor(owner);
  const pending = (refreshes.get(key) ?? Promise.resolve()).catch(() => {}).then(async () => {
    lookups.delete(key);
    const rules = await loadRules(env, owner);
    const publish = () => env.SITE_CONFIG.put(key, JSON.stringify(rules));
    try { await publish(); } catch {
      await new Promise(resolve => setTimeout(resolve, 1100));
      try { await publish(); } catch (error) {
        await env.SITE_CONFIG.delete(key).catch(() => {});
        console.error('Filter snapshot update failed', error instanceof Error ? error.name : 'unknown');
      }
    }
    remember(key, rules);
  });
  refreshes.set(key, pending);
  try { await pending; } finally { if (refreshes.get(key) === pending) refreshes.delete(key); }
}

export function senderAddress(value: string) {
  const normalized = value.trim().toLowerCase();
  return /<([^<>]+)>$/.exec(normalized)?.[1]?.trim() ?? normalized;
}

export function filterDecision(rules: Rule[], from: string, subject?: string) {
  const sender = senderAddress(from);
  const domain = sender.slice(sender.lastIndexOf('@') + 1);
  const title = subject?.toLowerCase();
  let block: Rule | undefined;
  for (const rule of rules) {
    const matches = rule.matchType === 'sender' ? rule.pattern === sender : rule.matchType === 'domain'
      ? rule.pattern === domain : title?.includes(rule.pattern);
    if (!matches) continue;
    if (rule.action === 'allow') return { whitelisted: true };
    block ??= rule;
  }
  // A subject whitelist can override an envelope block only after the subject is available.
  if (subject === undefined && block && rules.some(rule => rule.action === 'allow' && rule.matchType === 'subject')) block = undefined;
  return { whitelisted: false, block };
}

export function normalizeRule(input: Record<string, unknown>) {
  const { action, matchType } = input;
  if ((action !== 'allow' && action !== 'block') || (matchType !== 'sender' && matchType !== 'domain' && matchType !== 'subject') ||
      typeof input.pattern !== 'string') fail(400, 'Invalid filter rule');
  const value = input.pattern.trim().toLowerCase();
  const pattern = matchType === 'domain' ? value.replace(/^@/, '') : value;
  if (!pattern || pattern.length > 254 || /[\x00-\x1f\x7f]/.test(pattern) ||
      (matchType !== 'subject' && !/^(?:[^\s<>@]+@)?[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z0-9-]+$/.test(pattern)) ||
      (matchType === 'sender' && !pattern.includes('@')) || (matchType === 'domain' && pattern.includes('@'))) fail(400, 'Invalid filter pattern');
  return { action, matchType, pattern } satisfies Omit<Rule, 'id'>;
}

export async function addRule(env: Env, owner: string | null, rule: Omit<Rule, 'id'>, existing = false) {
  const result = await env.DB.prepare(`INSERT INTO mail_filter_rule (id, user_id, action, match_type, pattern, created_at)
    SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE (SELECT count(*) FROM mail_filter_rule WHERE user_id IS ?2) < ?7
    ON CONFLICT DO NOTHING RETURNING id`).bind(crypto.randomUUID(), owner, rule.action, rule.matchType, rule.pattern, Date.now(), MAX_RULES).first<{ id: string }>();
  if (!result) {
    const saved = existing && await env.DB.prepare('SELECT id FROM mail_filter_rule WHERE user_id IS ? AND action = ? AND match_type = ? AND pattern = ?')
      .bind(owner, rule.action, rule.matchType, rule.pattern).first<{ id: string }>();
    if (!saved) fail(409, 'Filter already exists or rule limit reached');
    return { ...rule, id: saved.id };
  }
  await refreshRules(env, owner);
  return { ...rule, id: result.id };
}

export async function deleteRule(env: Env, owner: string | null, id: string) {
  const result = await env.DB.prepare('DELETE FROM mail_filter_rule WHERE id = ? AND user_id IS ?').bind(id, owner).run();
  if (!result.meta.changes) fail(404, 'Filter not found');
  await refreshRules(env, owner);
}

export function countBlocked(env: Env, rule: Rule) {
  return env.DB.prepare('UPDATE mail_filter_rule SET hit_count = hit_count + 1 WHERE id = ?').bind(rule.id).run();
}

export async function trashFiltered(env: Env, owner: string, rule: Omit<Rule, 'id'>) {
  const sender = "lower(trim(CASE WHEN instr(from_address, '<') > 0 AND substr(trim(from_address), -1) = '>' THEN substr(trim(from_address), instr(from_address, '<') + 1, length(trim(from_address)) - instr(from_address, '<') - 1) ELSE from_address END))";
  const matchSql = rule.matchType === 'sender' ? sender + ' = ?1' : 'substr(' + sender + ', -length(?1)) = ?1';
  const pattern = rule.matchType === 'sender' ? rule.pattern : '@' + rule.pattern;
  const condition = ' WHERE ' + RECEIVED + ' AND emailId IN (SELECT id FROM email WHERE userId = ?) AND ' +
    matchSql.replaceAll('?1', '?');
  const [affected, changed] = await env.DB.batch<{ emailId: string }>([
    env.DB.prepare('SELECT DISTINCT emailId FROM message' + condition).bind(owner, ...(rule.matchType === 'sender' ? [pattern] : [pattern, pattern])),
    env.DB.prepare('UPDATE message SET deleted_at = ?' + condition).bind(Date.now(), owner, ...(rule.matchType === 'sender' ? [pattern] : [pattern, pattern])),
  ]);
  if (changed.meta.changes) {
    const ids = affected.results.map(row => row.emailId);
    for (let index = 0; index < ids.length; index += 20) {
      const group = ids.slice(index, index + 20);
      await Promise.all([publishVersion(env, group.map(boxVersion)), ...group.map(id => invalidateOtp(env, id))]);
    }
    await publishVersion(env, [userVersion(owner)]);
    await inboxHub(env, owner)?.messagesChanged().catch(() => {});
  }
  return changed.meta.changes;
}
