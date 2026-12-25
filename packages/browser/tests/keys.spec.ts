import { describe, expect, it } from 'vitest'
import { heldKeys, pressesOf } from '../src/keys.ts'

const short = (combination: string): string[] => pressesOf(combination).map(({ type, key, modifiers, text, commands }) => [type, key, modifiers, ...(text === undefined ? [] : [text]), ...(commands ?? [])].join(' '))

describe('keys as from a real keyboard', () => {
  it('presses one key and lets it go', () => {
    expect(pressesOf('Enter')).toEqual([
      { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 0, text: '\r' },
      { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 0 },
    ])
    expect(pressesOf('a')[0]).toMatchObject({ type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, text: 'a' })
    expect(pressesOf('7')[0]).toMatchObject({ code: 'Digit7', text: '7' })
    // These write nothing.
    for (const [name, key] of [['Escape', 'Escape'], ['esc', 'Escape'], ['down', 'ArrowDown'], ['pageup', 'PageUp'], ['F5', 'F5']]) expect(short(name ?? '')).toEqual([`rawKeyDown ${key} 0`, `keyUp ${key} 0`])
  })

  it('holds the others down for a combination, and lets them go in turn', () => {
    // The browser does the editing itself, and no letter is written.
    expect(short('Control+a')).toEqual(['rawKeyDown Control 2', 'rawKeyDown a 2 selectAll', 'keyUp a 2', 'keyUp Control 0'])
    expect(short('Ctrl+Shift+Tab')).toEqual(['rawKeyDown Control 2', 'rawKeyDown Shift 10', 'rawKeyDown Tab 10', 'keyUp Tab 10', 'keyUp Shift 0', 'keyUp Control 0'])
    expect(short('Shift+A')).toEqual(['rawKeyDown Shift 8', 'keyDown A 8 A', 'keyUp A 8', 'keyUp Shift 0'])
    expect(short('cmd+V')[1]).toBe('rawKeyDown V 4 paste')
    expect(short('Shift')).toEqual(['rawKeyDown Shift 0', 'keyUp Shift 0'])
  })

  it('knows the plus sign too, alone and held', () => {
    expect(short('+')).toEqual(['keyDown + 0 +', 'keyUp + 0'])
    expect(short('Control++')).toEqual(['rawKeyDown Control 2', 'rawKeyDown + 2', 'keyUp + 2', 'keyUp Control 0'])
  })

  it('says which keys there are when it doesn\'t know one', () => {
    expect(() => pressesOf('Return to sender')).toThrow('Enter, Tab, Escape')
    expect(() => pressesOf('Hyper+A')).toThrow('I don\'t know the key "Hyper"')
    expect(() => pressesOf('')).toThrow('I don\'t know the key')
  })

  it('adds up what is held for a click', () => {
    expect([heldKeys([]), heldKeys(['Control']), heldKeys([' ctrl', 'SHIFT']), heldKeys(['banana'])]).toEqual([0, 2, 10, 0])
  })
})
