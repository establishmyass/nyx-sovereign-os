// Mood half-life decay, time-of-day awareness, and tactile poke/pat/jump/squish/dizzy gesture recognition.

const HALF_LIFE = 3600000;
export const LONG_PRESS = 380;
const DOUBLE_TAP = 300;
const COMBO = 1200;
const STILL = 8;

export function feelingAt(mood, now) {
  if (!mood || !Number.isFinite(mood.value) || !Number.isFinite(mood.at)) return 0;
  return mood.value * Math.pow(0.5, Math.max(0, now - mood.at) / HALF_LIFE);
}

export function feel(mood, change, now) {
  return {
    value: Math.max(-3, Math.min(3, feelingAt(mood, now) + change)),
    at: now
  };
}

const BUSY = {
  thinking: 'curious',
  working: 'focused',
  exploring: 'focused',
  speaking: 'happy',
  attention: 'surprised',
  alert: 'surprised',
  done: 'happy',
  failed: 'worried'
};

export function expressionFor(state, hour, feeling) {
  if (Object.prototype.hasOwnProperty.call(BUSY, state)) return BUSY[state];
  if (hour >= 23 || hour < 6) return 'sleepy';
  if (feeling <= -1) return 'worried';
  return hour >= 20 ? 'calm' : 'attentive';
}

export function idleBeat(hour, feeling, chance) {
  if (hour >= 23 || hour < 6) return chance < 0.7 ? 'sleepy' : 'calm';
  const all = feeling >= 1
    ? ['happy', 'wink', 'excited', 'curious']
    : (feeling <= -1 ? ['shy', 'attentive'] : ['curious', 'happy', 'wink', 'calm']);
  return all[Math.min(all.length - 1, Math.floor(chance * all.length))];
}

export class Hands {
  constructor() {
    this.isDown = false;
    this.isHeld = false;
    this._isStroke = false;
    this._startX = 0;
    this._startY = 0;
    this._x = undefined;
    this._dir = 0;
    this._turns = 0;
    this._way = 0;
    this._movedAt = 0;
    this._pokes = 0;
    this._pokedAt = -Infinity;
  }

  down(x, y) {
    this.isDown = true;
    this.isHeld = false;
    this._isStroke = false;
    this._startX = x;
    this._startY = y;
    this._forget(x);
  }

  hold() {
    if (!this.isDown || this._isStroke) return undefined;
    this.isHeld = true;
    return 'hold';
  }

  move(x, y, width, at) {
    if (this.isHeld) return undefined;
    if (this.isDown && Math.hypot(x - this._startX, y - this._startY) > STILL) {
      this._isStroke = true;
    }
    if (this._x === undefined || at - this._movedAt > 500) {
      this._forget(x);
      this._movedAt = at;
      return undefined;
    }
    const step = x - this._x;
    if (Math.abs(step) < 3) return undefined;
    const dir = Math.sign(step);
    if (this._dir !== 0 && dir !== this._dir) this._turns += 1;
    this._dir = dir;
    this._way += Math.abs(step);
    this._x = x;
    this._movedAt = at;
    if (this._turns < 2 || this._way < Math.max(36, width * 0.6)) return undefined;
    this._forget(x);
    return 'pat';
  }

  up(at) {
    if (!this.isDown) return undefined;
    this.isDown = false;
    if (this.isHeld) {
      this.isHeld = false;
      return 'let-go';
    }
    if (this._isStroke) return undefined;
    const since = at - this._pokedAt;
    this._pokes = since < COMBO ? this._pokes + 1 : 1;
    this._pokedAt = at;
    if (this._pokes >= 5) {
      this._pokes = 0;
      return 'dizzy';
    }
    if (this._pokes >= 3) return 'blush';
    if (this._pokes === 2 && since < DOUBLE_TAP) return 'jump';
    return 'poke';
  }

  leave() {
    const wasHeld = this.isHeld;
    this.isDown = false;
    this.isHeld = false;
    this._isStroke = false;
    this._forget(undefined);
    return wasHeld ? 'let-go' : undefined;
  }

  _forget(x) {
    this._x = x;
    this._dir = 0;
    this._turns = 0;
    this._way = 0;
  }
}
