export { HerBrowser, type BrowserOptions, type Frame, type OwnerInput, type Target, type View } from './browser.ts'
export { LoginBook, LoginError, makePassword, siteOf, type SavedLogin } from './logins.ts'
export { LOOKING_OPS, createBrowserTool, type BrowserToolHooks } from './tool.ts'
export { effectOf, namesPrice, stricter, type Effect } from './effects.ts'
export { BrowserAwayError, type BrowserAddress } from './wire.ts'

export {
  EgoTaskSpaceManager,
  TASK_SPACE_CHECKPOINT_VERSION,
  buildCompactAXTree,
  keyboardPasteShortcut,
  type CompactAXNode,
  type RawCdpAXNode,
  type TakeoverState,
  type TaskSpaceCheckpoint,
} from './ego-bridge.ts'

export {
  StealthDomainRouter,
  applyStealthToSession,
  bezierMousePath,
  buildStealthChromiumArgs,
  createStealthProfile,
  detectBotChallenge,
  humanClickDwellMs,
  humanKeyDelayMs,
  resolveBrowserBinary,
  type AntiDetectBackend,
  type BotChallengeMatch,
  type CdpSender,
  type ChromiumLaunchConfig,
  type DomainStealthStats,
  type Point2D,
  type StealthMode,
  type StealthOptions,
  type StealthPlatform,
  type StealthApplyFailure,
  type StealthApplyResult,
  type StealthProfile,
  type UserAgentBrand,
  type UserAgentMetadata,
} from './stealth.ts'
