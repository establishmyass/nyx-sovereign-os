// Unified bridge so all existing views (Auth, Commander, Downloads, Share, Sidebar) render Nyx's living interactive orb.
import { createOrb, setOrbState } from './orb.js';

export function createSigil(size = 44, state = 'idle') {
  return createOrb(size, state);
}

export function setSigilState(el, state) {
  setOrbState(el, state);
}
