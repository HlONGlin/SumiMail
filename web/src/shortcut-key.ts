export function shortcutKey(event: KeyboardEvent, inputFocused: boolean, modalOpen: boolean) {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.key === 'Process' || event.altKey) return;
  const key = event.key.toLowerCase();
  if (event.metaKey || event.ctrlKey) return key === 'k' ? 'command' : undefined;
  if (!inputFocused && !modalOpen && (!event.repeat || key === 'j' || key === 'k')) return key;
}
