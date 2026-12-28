/** A single, short-lived, tab-local attachment. Never send result text as the owner's own instructions. */
/** @type {{target:string, file:File, expires:number}|undefined} */
let pending
/** @type {ReturnType<typeof setTimeout>|undefined} */
let timer

export function discardTransfer() {
  clearTimeout(timer)
  pending = undefined
}

/** @param {string} target @param {string} text */
export function stageTransfer(target, text) {
  discardTransfer()
  const file = new File([text], 'result.txt', {type:'text/plain'})
  pending = {target,file,expires:Date.now()+15000}
  timer = setTimeout(discardTransfer,15000)
}

/** @param {string} session */
export function takeTransfer(session) {
  const item = pending
  discardTransfer()
  if (item && item.target===session && Date.now()<item.expires) return item.file
}
