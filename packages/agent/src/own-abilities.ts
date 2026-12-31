/**
 * The abilities that come with the agent itself. All others stand in the packages that bring them.
 * @module @nyx-os/agent/own-abilities
 */

import { Slot, readSlotOrder, type Ability } from '@nyx-os/kernel'
import { READER_SLOT, SEARCH_SLOT, type PageReader, type SearchMaker } from '@nyx-os/slots'
import type { AgentParts } from './parts.ts'

export interface WebSlots {
  readonly search: Slot<SearchMaker>
  readonly reader: Slot<PageReader>
}

export function createWebSlots(parts: AgentParts): WebSlots {
  const about = (id: string) => ({ id, secret: (name: string) => parts.secret(name), order: () => readSlotOrder(parts.settings, id) })
  return { search: new Slot<SearchMaker>(about(SEARCH_SLOT)), reader: new Slot<PageReader>(about(READER_SLOT)) }
}

export const ownAbilities = ({ search, reader }: WebSlots): readonly Ability[] => [
  { id: 'web', order: 10, name: 'Searching the web', about: 'Finds pages on the web and reads them.', tools: /^web_/, slots: [search, reader] },
  { id: 'browser', order: 20, name: 'Browser', about: 'Uses websites with mouse and keyboard: forms, sign-ins, shops, maps and web apps.', tools: /^browser$/, words: /\b(?:sign (?:in|up)|log ?in|websites?|web ?site|book(?:ing)?|reserv\w+|order(?:ing)?|buy|checkout|cart|fill (?:in|out)|web forms?|browser)\b|登录|注册|网站|预订|订票|下单|购买|买|网购|浏览器/ },
  { id: 'workspace', order: 30, name: 'Files and programs', about: 'Works with files, runs programs, reads data and uses Git, in a dedicated workspace.', tools: /^(?:fs_|bash_|process_|data_|git_|attached_|file_|step_|project_task$)/, isFixed: true, words: /\b(?:git|repo(?:sitory)?|commit|branch|diff|sql(?:ite)?|csv|database|excel|xlsx|spreadsheet)\b|数据库|表格|代码库|提交/ },
  { id: 'library', order: 70, name: 'Pages and trackers', about: 'Makes pages, tables and lists that stay in your library.', tools: /^(?:artifact_|tracker_|library_)/, words: /\b(?:page|report|dashboard|slides?|presentation|diagram|chart|track(?:er|ing)?|list|habits?|library|share)\b|页面|报告|仪表盘|幻灯片|图表|清单|列表|习惯|记录|资料库|分享/ },
  { id: 'plans', order: 80, name: 'Plans and reminders', about: 'Reminds you, and does a job at its time or when a mail comes.', tools: /^schedule_/ },
  { id: 'helpers', order: 90, name: 'Bots', about: 'Ask Nyx to create a bot with its own tools, or delegate a single task.', tools: /^(?:subagent_|teammate_|ask_nyx$)/, words: /\b(?:helpers?|bots?|teammates?|in parallel|delegate)\b|助手|帮手|分头|机器人|機器人|智能[体體]|(?:create|make|add|set up) (?:an? |another |new )*agent\b/ },
  { id: 'skills', order: 100, name: 'Skills', about: 'Remembers how a kind of job is done well, and does it the same way again.', tools: /^skill_/, words: /\bskills?\b|技能/ },
  { id: 'server', order: 160, name: 'Server', about: 'Manage the server running Nyx.', tools: /^(?:server_|pulse_status$)/, words: /\b(?:server|disk|cpu|memory usage|updates?|reboot|restart|firewall|ports?)\b|服务器|磁盘|内存|重启|更新|防火墙/ },
  { id: 'safety', order: 190, name: 'Safety and saved keys', about: 'Find tools, saved keys, cards, contact profiles, and pending approvals.', tools: /^(?:tool_search$|context_fold$|vault_|sentinel_)/, isFixed: true, words: /\b(?:api keys?|saved keys?|vault|cards?|credit|billing|shipping|address|contacts?|profiles?|approvals?|safety log)\b|密钥|审批|银行卡|信用卡|地址|联系人|保险箱/ },
]
