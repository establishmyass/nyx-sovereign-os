/** Reads a short written answer to one of her questions. */

const YES = /^(?:y|yes|yep|yeah|yup|sure|ok|okay|approve[d]?|go ahead|do it|yes,? (?:please|do it|go ahead|send it)|please do|có|vâng|đồng ý|sí|ja|oui|好|好的|好呀|行|可以|同意|批准|确认|是|是的|对|发吧|执行|继续)$/i
const NO = /^(?:n|no|nope|nah|deny|denied|don't|do not|don't do it|no,? (?:thanks|thank you|don't)|không|nein|non|不|不要|不行|不用|拒绝|取消|算了|别)$/i

/** What a short written answer to a question means. Everything else is a new message. @param {string} words */
export function plainAnswer(words) {
  const clean = words.trim().replace(/[.!]+$/, '').replaceAll('’', '\'')
  return YES.test(clean) ? 'approve' : NO.test(clean) ? 'deny' : undefined
}
