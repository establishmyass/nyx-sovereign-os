/**
 * Google's model listens to a recording and writes down the words. It is a question to a model like any other, so it goes
 * the same way and counts for the day's spending.
 * @module @nyx-os/adapters/voice/gemini
 */

import type { Recording, VoiceMaker } from '@nyx-os/slots'

export const geminiVoice = (writeDown: (recording: Recording, signal: AbortSignal) => Promise<string>): VoiceMaker => ({
  id: 'gemini', name: 'Gemini', needs: { name: 'GEMINI_API_KEY', label: 'Google Gemini' },
  hear: async (recording, _about, { signal }) => (await writeDown(recording, signal)).trim(),
})
