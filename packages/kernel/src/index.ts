/**
 * @nyx-os/kernel — pure sovereign micro-kernel exports.
 * @module @nyx-os/kernel
 */

export {
  NyxError,
  brandString,
  type Branded,
} from './errors.ts'
export {
  BaseNyxService,
  NyxKernel,
  type Disposer,
  type KernelEventHandler,
  type NyxService,
  type WaterfallMiddleware,
} from './kernel.ts'
export {
  CredentialsVault,
  VAULT_CRYPTO_INFO,
  parseEnvFile,
  type SecretSourceKind,
  type SecretStatusEntry,
  openVault,
  vaultKeyFrom,
} from './vault.ts'
export {
  PersonalVault,
  PersonalVaultError,
  detectCardBrand,
  type CardInput,
  type CardSecrets,
  type ProfileData,
  type ProfileInput,
  type SavedCard,
  type SavedProfile,
} from './personal-vault.ts'
export { answered } from './answered.ts'
export { HiddenSecrets, findSecret, hideSecrets } from './hidden-secrets.ts'
export { decodeEntities, extractReadableHtml, plainText } from './html.ts'
export { SettingsStore } from './settings.ts'
export { openPrivateDatabase, protectSearch } from './database.ts'
export { workBot } from './work-owner.ts'
export { MACHINE_CHATS, helperOfChat, isOwnerActor, workOf } from './chats.ts'
export { AbilityRegistry, HOW_TO_SWITCH, offerAbility, putFirst, readSlotOrder, type Ability } from './abilities.ts'
export { Refusal, Slot, type FirstAnswer, type OwnersKey, type SlotMaker, type SlotOptions, type Trouble } from './slots.ts'
export { KEPT_MS, VersionLog, atOnce, leaveNothing, type Change, type ChangedBy, type Gone, type Version } from './versions.ts'
export { WayOutError, askRouter, lookUpThrough, openLine, readWayOut, withReasons, type WayOut } from './way-out.ts'
export { guardedFetch, guardedLookup, isBlockedPrivateIp, isHostersOwn, isLocalHost, type GuardedRequest } from './guarded-fetch.ts'
export { DOMAIN_SETTING, chosenDomain, parseDomain, publicAddress } from './address.ts'
export {
  SystemPromptRegistry,
  type AssembledPrompt,
  type PromptReader,
  type PromptSectionSpec,
  type RenderedPromptPart,
} from './prompt.ts'
export {
  ToolRegistry,
  defineTool, ToolTransportError,
  toolToJsonSchema,
  type NyxTool,
  type NyxToolCallContext,
  type NyxToolParamType,
  type NyxToolParameter,
  type NyxToolSchema,
  type ToolPostExecuteEvent,
  type ToolPreExecuteDecision,
  type ToolPreExecuteRequest,
  type ToolTouch,
  type ToolOutcome,
} from './tools.ts'
export {
  NyxHttpServer,
  SESSION_COOKIE,
  openSseStream,
  readBoundedBody,
  safeEqualString,
  verifyHmacOrBearer,
  writeJson,
  writeText,
  type HttpAuthenticator,
  type HttpPrincipal,
  type HttpRouteSpec,
  type RouteHandler,
  type SocketRouteSpec,
  type SseStreamHandle,
} from './http.ts'
export { ServerSocket, type SocketEars, type SocketLimits, type SocketLine } from './web-socket.ts'
export { scopedEgressPort, scopeOf, setScopedRoute, routeNeedsReview, type ScopedDoor, type ScopedRoute } from './scoped-egress.ts'
