// The server makes this file from its own drawing code.
declare module '*/face-drawing.js' {
  export const AV_SHAPES: readonly { id: string, label: string }[]
  export const AV_EXPRS: readonly { id: string, label: string }[]
  export const AV_ACCS: readonly { id: string, label: string }[]
  export const AV_PALETTES: Record<string, { name: string }>
  export const DEFAULT_NYX_AVATAR: Record<string, string>
  export function renderBotFaceSvg(avatar: object, size: number, state: string): string
}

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
}

declare class AudioWorkletProcessor {
  readonly port: MessagePort
}
declare function registerProcessor(name: string, processor: new () => AudioWorkletProcessor): void
