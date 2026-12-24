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
}

declare class AudioWorkletProcessor {
  readonly port: MessagePort
}
declare function registerProcessor(name: string, processor: new () => AudioWorkletProcessor): void
