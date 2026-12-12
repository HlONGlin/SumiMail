import { addressDomain, type Mailbox } from './api';

export const matchesBox = (box: Mailbox, query: string) => [box.address, box.note, box.latestOtp].join(' ').toLowerCase().includes(query);
export const inGroup = (box: Mailbox, group: string) => !group || (group === 'permanent' ? box.isPermanent : addressDomain(box.address) === group);

export function ExpiryOptions() {
  return <><option value="3600000">1 小时</option><option value="86400000">1 天</option><option value="604800000">7 天</option><option value="0">永久</option></>;
}
