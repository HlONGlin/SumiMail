import { Modal } from './ui';

export function Shortcuts({ close }: { close: () => void }) {
  const keys = [
    ['N', '速建邮箱'], ['C', '复制当前验证码'], ['V', '复制收件地址'], ['J / K', '下一封 / 上一封'],
    ['R', '立即刷新'], ['/', '搜索'], ['⌘ / Ctrl + K', '打开指令面板'], ['Delete', '移入回收站'],
    ['?', '快捷键帮助'], ['Esc', '退出弹层或阅读'],
  ];
  return <Modal title="快捷键帮助" close={close}>
    <dl class="form-pad shortcut-list">{keys.map(([key, action]) =>
      <div key={key} class="inline between"><dt><kbd class="kbd">{key}</kbd></dt><dd>{action}</dd></div>)}</dl>
  </Modal>;
}
