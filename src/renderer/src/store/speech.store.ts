/**
 * 朗读（语音合成）状态。
 *
 * 同一时间只朗读一条消息；再次点击正在朗读的消息会停止。使用浏览器内置的
 * `speechSynthesis`，不涉及网络请求。
 */
import { create } from 'zustand'
import { errorMessage } from '../lib/format'
import { useAppStore } from './app.store'

/** 朗读 store 的形状。 */
interface SpeechState {
  /** 正在朗读的消息 ID；null 表示空闲。 */
  speakingId: string | null
  /** 开始或停止朗读指定消息。 */
  speak: (id: string, text: string) => void
  /** 停止当前朗读。 */
  stop: () => void
}

/** 当前活动的语音对象，用于移除回调并避免竞态。 */
let activeUtterance: SpeechSynthesisUtterance | null = null

/** 当前环境是否支持语音合成。 */
export function speechSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.speechSynthesis !== 'undefined' &&
    typeof SpeechSynthesisUtterance !== 'undefined'
  )
}

/** 根据是否含中日韩统一表意文字选择朗读语言。 */
export function detectSpeechLang(text: string): string {
  return /[㐀-鿿]/.test(text) ? 'zh-CN' : 'en-US'
}

export const useSpeechStore = create<SpeechState>()((set, get) => ({
  speakingId: null,

  /** 空内容直接忽略；重复点击同一条则停止。 */
  speak: (id, text) => {
    const content = text.trim()
    if (!content) return
    if (!speechSupported()) {
      useAppStore.getState().notify('error', '当前环境不支持朗读')
      return
    }
    if (get().speakingId === id) {
      get().stop()
      return
    }

    // 先取消上一条，确保同一时间只有一段语音。
    window.speechSynthesis.cancel()
    const utterance = new SpeechSynthesisUtterance(content)
    utterance.lang = detectSpeechLang(content)
    // 结束/出错都复位，但要确认期间没有开始新的朗读。
    const finish = (): void => {
      if (get().speakingId !== id) return
      activeUtterance = null
      set({ speakingId: null })
    }
    utterance.onend = finish
    utterance.onerror = finish
    activeUtterance = utterance
    set({ speakingId: id })
    try {
      window.speechSynthesis.speak(utterance)
    } catch (error) {
      activeUtterance = null
      set({ speakingId: null })
      useAppStore.getState().notify('error', errorMessage(error))
    }
  },

  /** 主动停止：先解除回调，再取消合成，避免 finish 重复 set。 */
  stop: () => {
    const utterance = activeUtterance
    activeUtterance = null
    if (utterance) {
      utterance.onend = null
      utterance.onerror = null
    }
    if (typeof window !== 'undefined' && window.speechSynthesis) {
      window.speechSynthesis.cancel()
    }
    if (get().speakingId !== null) set({ speakingId: null })
  }
}))
