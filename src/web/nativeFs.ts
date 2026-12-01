// ネイティブ版（Tauri）で、画面のファイルの仕組み（File System Access の showDirectoryPicker など）を、ネイティブのパスで読み書きするものに差し替える。
// 許可を求めず、開き直しても許可を取り直さない。保存しておいたフォルダーの情報（IndexedDB）は、読み出すときにこの形に戻す（revive）
import { isNativeApp } from './env'

const BASE = 'http://wevocal.localhost/fs'
const enc = encodeURIComponent

async function call(method: 'GET' | 'POST', path: string, body?: BodyInit): Promise<Response> {
  const r = await fetch(`${BASE}${path}`, { method, body })
  if (!r.ok) throw new DOMException(await r.text().catch(() => 'native fs'), 'NotFoundError')
  return r
}

const join = (dir: string, name: string) => `${dir.replace(/[\\/]+$/, '')}${dir.includes('\\') ? '\\' : '/'}${name}`
const baseName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p

/** 保存したときに残る印（メソッドは保存されないので、読み出すときに作り直す） */
type Stored = { kind: 'file' | 'directory'; name: string; __nativePath: string }

class NativeFileHandle implements Stored {
  readonly kind = 'file' as const
  readonly name: string
  readonly __nativePath: string
  constructor(path: string) {
    this.__nativePath = path
    this.name = baseName(path)
  }
  async queryPermission() {
    return 'granted' as PermissionState
  }
  async requestPermission() {
    return 'granted' as PermissionState
  }
  async isSameEntry(other: { __nativePath?: string }) {
    return other?.__nativePath === this.__nativePath
  }
  async getFile(): Promise<File> {
    const r = await call('GET', `/read?path=${enc(this.__nativePath)}`)
    return new File([await r.arrayBuffer()], this.name)
  }
  /** 書き込みはまとめて close のときに書く */
  async createWritable() {
    const parts: BlobPart[] = []
    const path = this.__nativePath
    return {
      async write(data: BlobPart | { type: 'write'; data: BlobPart }) {
        parts.push(typeof data === 'object' && data !== null && 'type' in data && (data as { type: string }).type === 'write' ? (data as { data: BlobPart }).data : (data as BlobPart))
      },
      async truncate() {
        parts.length = 0
      },
      async close() {
        await call('POST', `/write?path=${enc(path)}`, await new Blob(parts).arrayBuffer())
      },
      async abort() {
        parts.length = 0
      },
    }
  }
}

class NativeDirHandle implements Stored {
  readonly kind = 'directory' as const
  readonly name: string
  readonly __nativePath: string
  constructor(path: string) {
    this.__nativePath = path
    this.name = baseName(path)
  }
  async queryPermission() {
    return 'granted' as PermissionState
  }
  async requestPermission() {
    return 'granted' as PermissionState
  }
  async isSameEntry(other: { __nativePath?: string }) {
    return other?.__nativePath === this.__nativePath
  }
  private async stat(name: string) {
    return (await (await call('GET', `/stat?path=${enc(join(this.__nativePath, name))}`)).json()) as { exists: boolean; dir?: boolean }
  }
  async getFileHandle(name: string, o?: { create?: boolean }) {
    const s = await this.stat(name)
    if (s.exists && s.dir) throw new DOMException(name, 'TypeMismatchError')
    if (!s.exists) {
      if (!o?.create) throw new DOMException(name, 'NotFoundError')
      await call('POST', `/write?path=${enc(join(this.__nativePath, name))}`, new ArrayBuffer(0))
    }
    return new NativeFileHandle(join(this.__nativePath, name))
  }
  async getDirectoryHandle(name: string, o?: { create?: boolean }) {
    const s = await this.stat(name)
    if (s.exists && !s.dir) throw new DOMException(name, 'TypeMismatchError')
    if (!s.exists) {
      if (!o?.create) throw new DOMException(name, 'NotFoundError')
      await call('POST', `/mkdir?path=${enc(join(this.__nativePath, name))}`)
    }
    return new NativeDirHandle(join(this.__nativePath, name))
  }
  async removeEntry(name: string, o?: { recursive?: boolean }) {
    await call('POST', `/remove?path=${enc(join(this.__nativePath, name))}&recursive=${o?.recursive ? 1 : 0}`)
  }
  private async list() {
    return (await (await call('GET', `/list?path=${enc(this.__nativePath)}`)).json()) as { name: string; dir: boolean }[]
  }
  async *entries(): AsyncGenerator<[string, NativeFileHandle | NativeDirHandle]> {
    for (const e of await this.list()) yield [e.name, e.dir ? new NativeDirHandle(join(this.__nativePath, e.name)) : new NativeFileHandle(join(this.__nativePath, e.name))]
  }
  async *values() {
    for await (const [, h] of this.entries()) yield h
  }
  async *keys() {
    for await (const [k] of this.entries()) yield k
  }
  [Symbol.asyncIterator]() {
    return this.entries()
  }
}

/** パスのファイル（ネイティブ版。起動のときに渡されたファイルなど） */
export const nativeFileHandle = (path: string) => new NativeFileHandle(path)

/** 保存しておいた値の中のネイティブのファイルとフォルダーを、使える形に戻す（配列とオブジェクトの中も 2 段まで） */
export function reviveNativeHandles<T>(v: T, depth = 2): T {
  if (!v || typeof v !== 'object') return v
  const s = v as Partial<Stored>
  if (typeof s.__nativePath === 'string') return (s.kind === 'directory' ? new NativeDirHandle(s.__nativePath) : new NativeFileHandle(s.__nativePath)) as T
  if (depth <= 0) return v
  if (Array.isArray(v)) return v.map((x) => reviveNativeHandles(x, depth - 1)) as T
  if (Object.getPrototypeOf(v) === Object.prototype) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, reviveNativeHandles(x, depth - 1)])) as T
  return v
}

type PickerOptions = { suggestedName?: string; multiple?: boolean; types?: { description?: string; accept: Record<string, string[]> }[] }

const extsOf = (o?: PickerOptions) =>
  [...new Set((o?.types ?? []).flatMap((t) => Object.values(t.accept).flat()).map((e) => e.replace(/^\./, '')).filter(Boolean))].join(',')

async function pick(kind: 'dir' | 'open' | 'save', o?: PickerOptions): Promise<string | string[]> {
  const q = new URLSearchParams({ kind, exts: extsOf(o), desc: o?.types?.[0]?.description ?? 'Files', ...(o?.suggestedName ? { name: o.suggestedName } : {}), ...(o?.multiple ? { multiple: '1' } : {}) })
  const v = (await (await call('GET', `/pick?${q}`)).json()) as string | string[] | null
  // 選ばなかったときはブラウザと同じく AbortError
  if (!v || (Array.isArray(v) && !v.length)) throw new DOMException('canceled', 'AbortError')
  return v
}

/** 窓（メインとサブウィンドウ）の showDirectoryPicker、showSaveFilePicker、showOpenFilePicker をネイティブのものにする */
export function installNativeFs(win: Window = window) {
  if (!isNativeApp()) return
  const w = win as Window & Record<string, unknown>
  w.showDirectoryPicker = async () => new NativeDirHandle((await pick('dir')) as string)
  w.showSaveFilePicker = async (o?: PickerOptions) => new NativeFileHandle((await pick('save', o)) as string)
  w.showOpenFilePicker = async (o?: PickerOptions) => {
    const v = await pick('open', o)
    return (Array.isArray(v) ? v : [v]).map((p) => new NativeFileHandle(p))
  }
}
