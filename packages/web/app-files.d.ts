interface Window {
  /** Made by db.js, for the page and the service worker. */
  NyxDb: Record<string, (...args: any[]) => Promise<any>>
  /** Only in the desktop app. See apps/desktop/src/preload.cjs. */
  nyxDesktop?: {
    settings(): Promise<{ version: string, server: string, shortcut: string, shortcutWorks: boolean, openAtLogin: boolean }>
    change(patch: { shortcut?: string, openAtLogin?: boolean }): Promise<{ shortcut: string, shortcutWorks: boolean, openAtLogin: boolean }>
    notify(alert: { title: string, body: string, url: string }): Promise<void>
    disconnect(): Promise<void>
  }
  /** Only in the Android app. See apps/android/src/main/res/raw/bridge.js. */
  nyxAndroid?: { postMessage(message: string): void }
}

declare class AudioWorkletProcessor {
  readonly port: MessagePort
}
declare function registerProcessor(name: string, processor: new () => AudioWorkletProcessor): void
