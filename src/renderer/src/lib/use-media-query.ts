/**
 * 响应式媒体查询 Hook。
 *
 * `useSyncExternalStore` 保证首帧就读取到正确值，避免侧栏先按宽屏渲染
 * 284px、下一帧再跳到图标轨道；窗口尺寸或缩放变化时会重新订阅/刷新。
 */
import { useCallback, useSyncExternalStore } from 'react'

/** 返回当前是否匹配指定媒体查询。 */
export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (onChange: () => void) => {
      const media = window.matchMedia(query)
      media.addEventListener('change', onChange)
      return () => media.removeEventListener('change', onChange)
    },
    [query]
  )

  const getSnapshot = useCallback(
    () => window.matchMedia(query).matches,
    [query]
  )

  return useSyncExternalStore(subscribe, getSnapshot, () => false)
}
