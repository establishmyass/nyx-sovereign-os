interface Window {
  /** Made by db.js, for the page and the service worker. */
  NyxDb: Record<string, (...args: any[]) => Promise<any>>
  /** Only in the desktop app. See apps/desktop/src/preload.cjs. */
  nyxDesktop?: {
    supportsScreenShare?: boolean
    openInBrowser?(): Promise<void>
    settings(): Promise<{ version: string, server: string, shortcut: string, shortcutWorks: boolean, openAtLogin: boolean }>
    change(patch: { shortcut?: string, openAtLogin?: boolean }): Promise<{ shortcut: string, shortcutWorks: boolean, openAtLogin: boolean }>
    notify(alert: { title: string, body: string, url: string }): Promise<void>
    disconnect(): Promise<void>
    /** Whether she may use this computer. An older app has none of it. */
    computer?: {
      state(): Promise<{ canBe: boolean, isOn: boolean, line: string, missing: string }>
      /** With the six digits. The app asks the owner once more, in a window of its own. */
      connect(code: string): Promise<void>
      /** Gives back what the server calls this computer. */
      disconnect(): Promise<string>
    }
  }
  /** Only in the Android app. See apps/android/src/main/res/raw/bridge.js. */
  nyxAndroid?: { postMessage(message: string): void }
  nyxAndroidScreen?: {
    supported: boolean
    start(): Promise<void>
    stop(): void
    onFrame(listener: (url: string) => void): () => void
    onStop(listener: () => void): () => void
  }
  openNyxInBrowser?(): void
}

declare class AudioWorkletProcessor {
  readonly port: MessagePort
}
declare function registerProcessor(name: string, processor: new () => AudioWorkletProcessor): void
