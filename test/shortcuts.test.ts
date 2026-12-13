import { describe, expect, it } from 'vitest';
import { shortcutKey } from '../web/src/shortcut-key';

const keydown = (key: string, fields: Partial<KeyboardEvent> = {}) => ({ key, ...fields }) as KeyboardEvent;

describe('workspace keyboard shortcuts', () => {
  it('suppresses commands during IME composition, including legacy IME events', () => {
    expect(shortcutKey(keydown('Delete', { isComposing: true }), false, false)).toBeUndefined();
    expect(shortcutKey(keydown('k', { keyCode: 229, ctrlKey: true }), true, false)).toBeUndefined();
    expect(shortcutKey(keydown('Process'), false, false)).toBeUndefined();
  });

  it('keeps typing and modal controls local while permitting the command palette chord', () => {
    expect(shortcutKey(keydown('n'), true, false)).toBeUndefined();
    expect(shortcutKey(keydown('?'), false, true)).toBeUndefined();
    expect(shortcutKey(keydown('k', { metaKey: true }), true, false)).toBe('command');
    expect(shortcutKey(keydown('k', { ctrlKey: true, altKey: true }), false, false)).toBeUndefined();
  });

  it('repeats navigation and suppresses automatic repeats for destructive actions', () => {
    expect(shortcutKey(keydown('j', { repeat: true }), false, false)).toBe('j');
    expect(shortcutKey(keydown('Delete', { repeat: true }), false, false)).toBeUndefined();
    expect(shortcutKey(keydown('Delete'), false, false)).toBe('delete');
  });
});
