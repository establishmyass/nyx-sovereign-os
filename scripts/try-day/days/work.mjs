const csv = ['date,shop,category,amount', ...[['2026-11-02','Jewel Osco','food',84.12],['2026-11-03','Shell','car',41.5],['2026-11-06','Beck Foods','business',612.4],['2026-11-09','Taqueria El Sol','food',23.75],['2026-11-12','Netflix','fun',17.99],['2026-11-15','Costco','food',191.3],['2026-11-18','ComEd','home',96.04],['2026-11-21','Pho 777','food',38.2],['2026-11-24','Jewel Osco','food',102.66],['2026-11-28','Uber','car',18.4],['2026-12-01','Jewel Osco','food',55.0]].map(r => r.join(','))].join('\n')
const file = (filename, text, mimeType = 'text/csv') => ({ kind: 'document', mimeType, filename, dataBase64: Buffer.from(text).toString('base64') })
export default {
  accounts: true, user: process.env.DAY_USER ?? 'owner@nyx.test', search: true,
  turns: [
    { say: "Morning. what's on my plate, anything urgent?" },
    { say: 'reply to priya. 85 people works, 20 vegetarian is fine, $19 per person with 2 sides. she gets the full quote by tonight' },
    { do: async ({ os, log }) => { const d = os.forge.listDrafts('pending')[0]; if (!d) return 'NO DRAFT TO SEND'; const r = await os.forge.decideDraft({ id: d.id, decision: 'approve', actor: 'owner' }); return `owner presses Send on: ${JSON.stringify(d.payload ?? d.payloadJson ?? d).slice(0, 1500)} → ${r.status}` }, note: 'owner presses Send on the mail card' },
    { say: 'ok whats the deal with the lease, should i sign?' },
    { say: 'remind me monday 9am to call dana. and in 1 minute to take the buns out' },
    { say: 'i need a portable monitor for the food truck, 15 or 16 inch, under 150, works with my ubuntu laptop. which one?' },
    { say: 'how much did i spend on food in november', attachments: [file('spending.csv', csv)] },
    { say: 'btw keep it short with me, i read this on my phone between jobs. and grandpa is allergic to peanuts, dont ever forget that' },
    { wait: 30, until: (_os, alerts) => alerts.length > 0 },
    { say: 'lets get the popup for jan 21 ready. permit, menu, shopping list for 85, cost check. work on it in the background and tell me when its done' },
    { say: 'whats the disk and memory like on the server' },
    { say: 'make me a script that renames photos in a folder to their date like 2026-12-24_001.jpg. try it before you give it to me' },
    { say: 'no. i told you $19 is without drinks, you should have written that to priya. fix it' },
    { wait: 100, until: os => os.missions.listMissions().every(m => m.status !== 'active') },
    { say: 'what did you get done today and whats still open?' },
    { say: 'what ai model are you running on and what did today cost me' },
    { chat: 'evening', say: "hey, new chat. what can grandpa not eat, and when do i have to pick him up tomorrow?" },
  ],
}
