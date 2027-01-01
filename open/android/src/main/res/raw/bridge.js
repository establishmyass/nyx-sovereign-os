(() => {
  if (typeof nyxShellChannel === 'undefined') return;
  const send = (payload) => {
    try {
      nyxShellChannel.postMessage(JSON.stringify(payload));
    } catch {
      // ignore
    }
  };
  Object.defineProperty(window, 'nyxAndroid', {
    configurable: false,
    value: Object.freeze({
      shell: 'android-apk',
      version: '__NYX_VERSION__',
      openSettings: () => send({ op: 'settings' })
    })
  });
})();
