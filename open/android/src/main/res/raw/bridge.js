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
      version: '6.0.0',
      openSettings: () => send({ op: 'settings' })
    })
  });
})();
