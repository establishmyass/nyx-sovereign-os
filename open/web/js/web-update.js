// Service worker registration and update detection.
//
// A new build installs in the background and takes over at once, but the page that is open keeps
// running its own code until the owner reloads it.

const CHECK_EVERY_MS = 30 * 60 * 1000;
let started = false;

export function watchForUpdates(onReady) {
  if (started || !('serviceWorker' in navigator) || !window.isSecureContext) return;
  started = true;
  const sw = navigator.serviceWorker;
  let hadController = Boolean(sw.controller);
  sw.addEventListener('controllerchange', () => {
    // The first worker ever taking control is not an update.
    if (hadController) onReady();
    hadController = true;
  });
  sw.register('/sw.js', { updateViaCache: 'none' }).then((reg) => {
    const check = () => {
      if (!document.hidden) reg.update().catch(() => {});
    };
    setInterval(check, CHECK_EVERY_MS);
    document.addEventListener('visibilitychange', check);
  }).catch(() => {});
}
