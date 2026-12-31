/**
 * The contracts of her slots. Each one says in a few lines what a maker has to be able to do, and nothing of how. What
 * fills them stands in `@nyx-os/adapters`, in a plugin, or in a program beside her.
 * @module @nyx-os/slots
 */

export * from './coding.ts'
export * from './computer.ts'
export * from './mail.ts'
export * from './payments.ts'
export * from './search.ts'
export * from './voice.ts'

/** Product version shared by the server and the protocol handshakes. */
export const NYX_VERSION = '5.1.0'
