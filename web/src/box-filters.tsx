import { useEffect, useState } from 'preact/hooks';
import type { Mailbox } from './api';

export const isDue = (box: Mailbox, now = Date.now()) => !box.isPermanent && box.expiresAt - now < 7_200_000;

export function useBoxFilters(boxes: Mailbox[]) {
  const [filter, setFilter] = useState('');
  const [sort, setSort] = useState('newest');
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    let timer: number | undefined;
    const tick = () => {
      clearTimeout(timer);
      if (document.hidden) return;
      const time = Date.now();
      setNow(time);
      timer = window.setTimeout(tick, 60_000 - time % 60_000);
    };
    tick();
    document.addEventListener('visibilitychange', tick);
    return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', tick); };
  }, []);
  const rows = boxes.filter(box => !filter || (filter === 'due' ? isDue(box, now) :
    filter === 'empty' ? box.isEmpty : filter === 'favorite' ? box.favorite : box.groupName === filter.slice(1)))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) ||
      (sort === 'due' ? a.expiresAt - b.expiresAt : sort === 'unread' ? b.unreadCount - a.unreadCount : 0) ||
      b.createdAt - a.createdAt);
  const groups = [...new Set(boxes.map(box => box.groupName).filter(Boolean))].sort();
  const controls = <>
    <select aria-label="邮箱筛选" value={filter} onChange={event => setFilter(event.currentTarget.value)}>
      <option value="">全部邮箱</option><option value="favorite">★ 收藏</option><option value="empty">空邮箱</option><option value="due">两小时内到期</option>
      {groups.map(group => <option key={group} value={'g' + group}>{group}</option>)}
    </select>
    <select aria-label="邮箱排序" value={sort} onChange={event => setSort(event.currentTarget.value)}>
      <option value="newest">最新创建</option><option value="due">即将到期</option><option value="unread">未读数量</option>
    </select>
  </>;
  return { rows, controls, now };
}

export function Due({ box, now }: { box: Mailbox; now: number }) {
  return isDue(box, now) ? <small class="due">余 {Math.max(1, Math.ceil((box.expiresAt - now) / 60_000))} 分钟</small> : null;
}
