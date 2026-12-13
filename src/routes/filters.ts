import { Hono } from 'hono/tiny';
import { fail, jsonObject } from '../http';
import { requireAccess } from '../services/auth';
import { addRule, deleteRule, filterRules, normalizeRule, trashFiltered } from '../services/filters';
import type { App, Ctx } from '../types';

export const filters = new Hono<App>();

function owner(c: Ctx, scope: unknown) {
  if (scope === 'global') { requireAccess(c, 'admin'); return null; }
  if (scope !== undefined && scope !== 'user') fail(400, 'Invalid filter scope');
  return c.get('principal').userId;
}

filters.get('/filters', async c => c.json({ rules: await filterRules(c.env, owner(c, c.req.query('scope'))) }));

filters.post('/filters', async c => {
  const input = await jsonObject(c.req.raw);
  const scope = owner(c, input.scope);
  const rule = normalizeRule(input);
  if (input.trashExisting !== undefined && typeof input.trashExisting !== 'boolean') fail(400, 'Invalid trashExisting');
  if (input.trashExisting && (rule.action !== 'block' || rule.matchType === 'subject')) fail(400, 'Only sender and domain blocks can move old mail');
  const saved = await addRule(c.env, scope, rule, input.trashExisting === true);
  const moved = input.trashExisting ? await trashFiltered(c.env, c.get('principal').userId, rule) : 0;
  return c.json({ rule: saved, moved }, 201);
});

filters.delete('/filters/:id', async c => {
  await deleteRule(c.env, owner(c, c.req.query('scope')), c.req.param('id'));
  return c.json({ success: true });
});
