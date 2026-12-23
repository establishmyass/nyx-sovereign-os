/**
 * Core micro-kernel service registry, lifecycle coordinator, event bus,
 * and async waterfall interceptor pipeline for Nyx OS.
 * @module @nyx-os/kernel/kernel
 */

/** Disposer function returned by event, interceptor, prompt, tool, and HTTP registrations. */
export type Disposer = () => void

/** Lifecycle contract implemented by every Nyx OS kernel service. */
export interface NyxService {
  readonly name: string
  start(kernel: NyxKernel): Promise<void> | void
  stop(): Promise<void> | void
}

/** Async waterfall middleware signature. */
export type WaterfallMiddleware<TInput, TOutput> = (
  input: TInput,
  next: (nextInput?: TInput) => Promise<TOutput>,
) => Promise<TOutput>

/** Event listener signature. */
export type KernelEventHandler<TPayload = unknown> = (payload: TPayload) => void | Promise<void>

/** Base abstract class providing default no-op lifecycle hooks for kernel services. */
export abstract class BaseNyxService implements NyxService {
  readonly name: string
  protected kernelRef: NyxKernel | undefined

  constructor(name: string) {
    this.name = name
  }

  protected get kernel(): NyxKernel {
    if (this.kernelRef === undefined) {
      throw new Error(`Service "${this.name}" accessed kernel before start().`)
    }
    return this.kernelRef
  }

  start(kernel: NyxKernel): Promise<void> | void {
    this.kernelRef = kernel
  }

  stop(): Promise<void> | void {
    this.kernelRef = undefined
  }
}

/**
 * Sovereign micro-kernel coordinating typed services, lifecycle hooks,
 * pub/sub events, and composable async waterfall middleware.
 */
export class NyxKernel {
  private readonly services = new Map<string, object>()
  private readonly mounted: NyxService[] = []
  private readonly events = new Map<string, Set<KernelEventHandler>>()
  private readonly waterfalls = new Map<string, WaterfallMiddleware<unknown, unknown>[]>()

  /** Register or replace a typed service instance by name. */
  provide<T extends object>(name: string, instance: T): Disposer {
    this.services.set(name, instance)
    return () => {
      if (this.services.get(name) === instance) {
        this.services.delete(name)
      }
    }
  }

  /** Retrieve an optional service by name. */
  get<T extends object = object>(name: string): T | undefined {
    return this.services.get(name) as T | undefined
  }

  /** Retrieve a required service by name, throwing if unmounted. */
  require<T extends object = object>(name: string): T {
    const found = this.services.get(name)
    if (found === undefined) {
      throw new Error(`Required Nyx service "${name}" is not mounted.`)
    }
    return found as T
  }

  /** List currently registered service names. */
  listServices(): string[] {
    return [...this.services.keys()].sort()
  }

  /** Mount, provide, and start one service in deterministic startup order. */
  async mount<T extends NyxService>(service: T): Promise<T> {
    this.services.set(service.name, service)
    this.mounted.push(service)
    try {
      await service.start(this)
    } catch (error) {
      const idx = this.mounted.indexOf(service)
      if (idx >= 0) this.mounted.splice(idx, 1)
      this.services.delete(service.name)
      throw error
    }
    return service
  }

  /** Stop all mounted services in reverse startup order. */
  async shutdown(): Promise<void> {
    const errors: unknown[] = []
    while (this.mounted.length > 0) {
      const svc = this.mounted.pop()
      if (svc === undefined) continue
      try {
        await svc.stop()
      } catch (error) {
        errors.push(error)
      } finally {
        if (this.services.get(svc.name) === svc) {
          this.services.delete(svc.name)
        }
      }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'One or more Nyx services failed during shutdown.')
  }

  /** Subscribe to a kernel event. */
  on<TPayload = unknown>(event: string, handler: KernelEventHandler<TPayload>): Disposer {
    let bucket = this.events.get(event)
    if (bucket === undefined) {
      bucket = new Set()
      this.events.set(event, bucket)
    }
    const wrapped = handler as KernelEventHandler
    bucket.add(wrapped)
    return () => {
      bucket.delete(wrapped)
      if (bucket.size === 0) this.events.delete(event)
    }
  }

  /** Emit a kernel event to all active subscribers (errors are isolated per listener). */
  emit<TPayload = unknown>(event: string, payload: TPayload): void {
    const bucket = this.events.get(event)
    if (bucket === undefined) return
    for (const handler of bucket) {
      try {
        const out = handler(payload)
        if (out instanceof Promise) {
          out.catch(() => {})
        }
      } catch {
        // Listener failure must not break kernel emission flow.
      }
    }
  }

  /** Attach middleware to a named async waterfall hook (outermost executes first). */
  intercept<TInput, TOutput>(
    hook: string,
    middleware: WaterfallMiddleware<TInput, TOutput>,
  ): Disposer {
    let chain = this.waterfalls.get(hook)
    if (chain === undefined) {
      chain = []
      this.waterfalls.set(hook, chain)
    }
    const entry = middleware as WaterfallMiddleware<unknown, unknown>
    chain.push(entry)
    return () => {
      const idx = chain.indexOf(entry)
      if (idx >= 0) chain.splice(idx, 1)
      if (chain.length === 0) this.waterfalls.delete(hook)
    }
  }

  /** Execute a waterfall hook through all attached middlewares down to `terminal`. */
  async runWaterfall<TInput, TOutput>(
    hook: string,
    input: TInput,
    terminal: (finalInput: TInput) => Promise<TOutput>,
  ): Promise<TOutput> {
    const chain = [...(this.waterfalls.get(hook) ?? [])]
    const dispatch = async (index: number, current: TInput): Promise<TOutput> => {
      const mw = chain[index]
      if (mw === undefined) {
        return terminal(current)
      }
      return mw(
        current,
        async (override?: unknown) => dispatch(index + 1, override === undefined ? current : override as TInput),
      ) as Promise<TOutput>
    }
    return dispatch(0, input)
  }
}
