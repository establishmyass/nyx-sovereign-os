/** Reads a short written answer to one of her questions. */

const YES = /^(?:y|yes|yep|yeah|yup|sure|ok|okay|approve[d]?|go ahead|do it|yes,? (?:please|do it|go ahead|send it)|please do|có|vâng|đồng ý|sí|ja|oui)$/i
const NO = /^(?:n|no|nope|nah|deny|denied|don't|do not|don't do it|no,? (?:thanks|thank you|don't)|không|nein|non)$/i

/** What a short written answer to a question means. Everything else is a new message. @param {string} words */
export function plainAnswer(words) {
  const clean = words.trim().replace(/[.!]+$/, '').replaceAll('’', '\'')
  return YES.test(clean) ? 'approve' : NO.test(clean) ? 'deny' : undefined
}
