import { useEffect, useRef } from 'react'
import { isNativeApp } from '../web/env'

/** 今の確認（ネイティブ版で、窓を閉じるときに見る。真なら確認する） */
const guards = new Set<() => boolean>()

/**
 * ネイティブ版（Tauri）では、窓を閉じるときにページの beforeunload の確認が出ないので、アプリが閉じる前にここを呼ぶ（src-tauri）。
 * 確認が要らないか、確認で閉じると答えたら、ネイティブ側に閉じてよいと知らせる
 */
if (typeof window !== 'undefined' && isNativeApp()) {
  // only は、アプリを終えずにこの窓だけ閉じる（新しいウィンドウ。印のタイトルにするとアプリが閉じる）
  ;(window as Window & { __wevocalRequestClose?: (only?: boolean) => void }).__wevocalRequestClose = (only) => {
    const ja = document.documentElement.lang.startsWith('ja')
    const message = ja ? '保存していない変更があります。閉じますか？' : 'You have unsaved changes. Close anyway?'
    if ([...guards].some((g) => g()) && !window.confirm(message)) return
    if (only) document.title = '__wevocal_close__'
    else void fetch('http://wevocal.localhost/app/close', { method: 'POST' })
  }
}

/**
 * 閉じる（再読み込みする）ときに、ブラウザの確認ダイアログを出す。`dirty()` が真のときだけ出す。
 * ダイアログの文言はブラウザが決める（独自の文言は出せない）。ネイティブ版は窓を閉じるときにも確認する
 */
export function useLeaveGuard(enabled: boolean, dirty: () => boolean) {
  const dirtyRef = useRef(dirty)
  dirtyRef.current = dirty
  useEffect(() => {
    if (!enabled) return
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!dirtyRef.current()) return
      e.preventDefault()
      // 古いブラウザは returnValue を入れないと確認を出さない
      e.returnValue = ''
    }
    const guard = () => dirtyRef.current()
    guards.add(guard)
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => {
      guards.delete(guard)
      window.removeEventListener('beforeunload', onBeforeUnload)
    }
  }, [enabled])
}
