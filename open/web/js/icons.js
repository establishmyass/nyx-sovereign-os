// Minimalist zero-dependency SVG line icons (1.65px rounded stroke)

const SVG_NS = 'http://www.w3.org/2000/svg';

const PATHS = {
  chat: ['M21 12a8.5 8.5 0 0 1-8.5 8.5c-1.5 0-2.9-.38-4.12-1.05L3 21l1.55-5.38A8.5 8.5 0 1 1 21 12Z'],
  plus: ['M12 5v14', 'M5 12h14'],
  sidebar: ['M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Z', 'M9 5v14'],
  search: ['M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14Z', 'M20 20l-3.8-3.8'],
  check: ['M5 12.5l4.5 4.5L19 7.5'],
  tasks: ['M9 11l2.5 2.5L17 8', 'M4 6h16', 'M4 12h2', 'M4 18h16'],
  space: ['M3.5 7.5A2.5 2.5 0 0 1 6 5h3.5l2 2H18a2.5 2.5 0 0 1 2.5 2.5v7A2.5 2.5 0 0 1 18 19H6a2.5 2.5 0 0 1-2.5-2.5v-9Z'],
  mail: ['M3.5 6.5h17v11h-17z', 'M4 7l8 6 8-6'],
  folder: ['M3.5 7.5A2.5 2.5 0 0 1 6 5h3.5l2 2H18a2.5 2.5 0 0 1 2.5 2.5v7A2.5 2.5 0 0 1 18 19H6a2.5 2.5 0 0 1-2.5-2.5v-9Z'],
  lock: ['M6 11h12v9H6z', 'M8.5 11V8a3.5 3.5 0 1 1 7 0v3'],
  unlock: ['M6 11h12v9H6z', 'M8.5 11V8a3.5 3.5 0 0 1 6.7-1.4'],
  globe: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z', 'M3.6 9h16.8', 'M3.6 15h16.8', 'M12 3a13 13 0 0 1 0 18', 'M12 3a13 13 0 0 0 0 18'],
  screen: ['M3.5 5h17v11.5h-17z', 'M8.5 20h7', 'M12 16.5V20'],
  lab: ['M9 3h6', 'M10 3v5.5L5.2 17a2.2 2.2 0 0 0 1.9 3.3h9.8a2.2 2.2 0 0 0 1.9-3.3L14 8.5V3'],
  code: ['M8.5 8L4 12l4.5 4', 'M15.5 8L20 12l-4.5 4', 'M13.5 5.5l-3 13'],
  sliders: ['M4 7h16', 'M4 12h16', 'M4 17h16', 'M9 5v4', 'M15 10v4', 'M10 15v4'],
  palette: ['M12 3a9 9 0 1 0 0 18 2 2 0 0 0 2-2c0-.55-.2-.95-.5-1.3-.3-.35-.45-.75-.45-1.2 0-1.1.9-2 2-2h2.45A3.5 3.5 0 0 0 21 12a9 9 0 0 0-9-9Z'],
  download: ['M12 4v11', 'M7.5 11.5L12 16l4.5-4.5', 'M5 19.5h14'],
  send: ['M12 19V5', 'M6.5 10.5L12 5l5.5 5.5'],
  stop: ['M7 7h10v10H7z'],
  sparkles: ['M12 3l1.7 5.3L19 10l-5.3 1.7L12 17l-1.7-5.3L5 10l5.3-1.7L12 3Z'],
  bolt: ['M13 2L4.5 13.5h6.5L10 22l9.5-11.5H13L13 2Z'],
  chevronDown: ['M6 9.5l6 6 6-6'],
  chevronRight: ['M9.5 6l6 6-6 6'],
  trash: ['M4 7h16', 'M9.5 4h5', 'M6.5 7l1 13h9l1-13'],
  close: ['M6 6l12 12', 'M18 6L6 18'],
  shield: ['M12 3l7 3v5.5c0 4.5-3 7.8-7 9.5-4-1.7-7-5-7-9.5V6l7-3Z'],
  external: ['M14 5h5v5', 'M10 14L19 5', 'M19 14v5H5V5h5'],
  copy: ['M9 9h10v10H9z', 'M5 15V5h10'],
  refresh: ['M20 12a8 8 0 1 1-2.3-5.6', 'M20 4v5h-5'],
  panelRight: ['M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Z', 'M15 5v14'],
  logout: ['M10 17l-5-5 5-5', 'M5 12h11', 'M14 5h5v14h-5'],
  edit: ['M12 20h9', 'M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z'],
  paperclip: ['M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48'],
  brain: ['M9.5 4.5a3 3 0 0 0-3 3v.5a3 3 0 0 0-2 2.8 3 3 0 0 0 1.4 2.5A3 3 0 0 0 7 18.5a3 3 0 0 0 2.5 1.3h.5V4.5Z', 'M14.5 4.5a3 3 0 0 1 3 3v.5a3 3 0 0 1 2 2.8 3 3 0 0 1-1.4 2.5A3 3 0 0 1 17 18.5a3 3 0 0 1-2.5 1.3h-.5V4.5Z']
};

export function icon(name, size = 17) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.7');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('ico');
  const list = PATHS[name] || PATHS.sparkles;
  for (const d of list) {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    svg.appendChild(p);
  }
  return svg;
}
