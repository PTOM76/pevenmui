// ネイティブ版（Tauri）の窓を、ブラウザと同じように振る舞わせる。窓のタイトルバーの色をアプリの配色（<html> の dark か light のクラス）に合わせ、F11 で全画面を切り替える
import { isNativeApp } from './env'
import { installNativeFs } from './nativeFs'

const BASE = 'http://wevocal.localhost/app'

/** 起動時に 1 回呼ぶ（ネイティブ版でなければ何もしない） */
export function setupNativeWindow() {
  if (!isNativeApp()) return
  // ファイルの仕組みをネイティブのものにする（許可を求めない）
  installNativeFs(window)
  const html = document.documentElement
  let last = ''
  const sync = () => {
    const dark = html.classList.contains('dark') ? '1' : html.classList.contains('light') ? '0' : ''
    if (dark === last) return
    last = dark
    void fetch(`${BASE}/theme?dark=${dark}`).catch(() => {})
  }
  sync()
  new MutationObserver(sync).observe(html, { attributes: true, attributeFilter: ['class'] })
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'F11' || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return
    e.preventDefault()
    const label = (window as Window & { __TAURI_INTERNALS__?: { metadata?: { currentWindow?: { label?: string } } } }).__TAURI_INTERNALS__?.metadata?.currentWindow?.label ?? 'main'
    void fetch(`${BASE}/fullscreen?label=${encodeURIComponent(label)}`).catch(() => {})
  })
}

/** 保存したファイルの場所（ネイティブ版の保存先なら。ほかは null） */
export const nativePathOf = (file: unknown): string | null => {
  const p = (file as { __nativePath?: unknown } | null | undefined)?.__nativePath
  return typeof p === 'string' ? p : null
}

/** ファイルの場所をエクスプローラー（macOS は Finder）で開き、そのファイルを選ぶ（ネイティブ版） */
export const revealNativePath = (path: string) => void fetch(`${BASE}/reveal?path=${encodeURIComponent(path)}`).catch(() => {})

/** OS の通知を出す（ネイティブ版。窓が前面にないときに、長い処理が終わったことを知らせる） */
export const notifyNative = (title: string, body: string) => void fetch(`${BASE}/notify?title=${encodeURIComponent(title)}&body=${encodeURIComponent(body)}`).catch(() => {})

/** マウスの左ボタンが押されているか（ネイティブ版の Windows。分からなければ null） */
export const nativePointerDown = (): Promise<boolean | null> =>
  fetch(`${BASE}/pointer`)
    .then((r) => (r.ok ? (r.json() as Promise<boolean | null>) : null))
    .catch(() => null)
