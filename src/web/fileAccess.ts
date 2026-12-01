import { downloadBlob } from './download'
import { isMobile, isNativeApp } from './env'
import type { Idb } from './idb'
import { nativeFileHandle } from './nativeFs'

/** 取り消し（AbortError）か。別の窓で開いた画面のエラーは、その窓の DOMException なので instanceof では見ない */
const isAbort = (e: unknown) => (e as { name?: string } | null)?.name === 'AbortError'

/**
 * ファイルを開く・保存する場所の選択（File System Access API。Chrome・Edge のみ）。
 * 対応していないブラウザ（Firefox・Safari）は、今までどおりファイル選択の input とダウンロードで行う。
 * 保存先の画面はユーザー操作の中でしか出せないので、時間のかかる処理（書き出しのエンコードなど）の前に選ぶ
 */

/** 保存先の画面で最初に開くフォルダ（ブラウザが用意している既定の場所） */
export type StartFolder = 'downloads' | 'documents' | 'desktop' | 'music'

/**
 * ファイル選択の方式（設定の開発者向け）。auto はパソコンだけ File System Access API を使い、スマホやタブレットは input にする
 * （Android では API の選択画面が端末の標準のファイルマネージャーになり、Google ドライブや外部のファイルマネージャーから選べなくなるため）
 */
export type PickerMode = 'auto' | 'api' | 'input'

export interface FileAccessOptions {
  /** 開く・保存するフォルダを、用途ごとにブラウザに覚えさせる */
  rememberFolder: boolean
  startFolder: StartFolder
  /** 最近使用したファイルを記録する */
  recentFiles: boolean
  pickerMode: PickerMode
}

const options: FileAccessOptions = { rememberFolder: true, startFolder: 'downloads', recentFiles: true, pickerMode: 'auto' }

export function configureFileAccess(o: FileAccessOptions) {
  Object.assign(options, o)
}

/** アプリごとの準備。`store` は最近使用したファイルの保存先、`idPrefix` はフォルダを覚える用途の名前の頭 */
let store: Pick<Idb, 'get' | 'put'> | null = null
let idPrefix = 'peven'
export function initFileAccess(o: { store: Pick<Idb, 'get' | 'put'>; idPrefix: string }) {
  store = o.store
  idPrefix = o.idPrefix
}

/** 準備で渡された保存先（folderSave.ts も使う） */
export const fileStore = () => store

// TypeScript の標準の型にまだない部分（Chrome・Edge の File System Access API）
interface PickerType {
  description?: string
  accept: Record<string, string[]>
}
interface PickerOptions {
  id?: string
  startIn?: StartFolder
  types?: PickerType[]
}
interface FileHandle {
  name: string
  getFile(): Promise<File>
  createWritable(): Promise<{ write(data: Blob): Promise<void>; close(): Promise<void> }>
  isSameEntry(other: FileHandle): Promise<boolean>
  queryPermission(d: { mode: 'read' | 'readwrite' }): Promise<PermissionState>
  requestPermission(d: { mode: 'read' | 'readwrite' }): Promise<PermissionState>
}
type PickerWindow = Window & {
  showSaveFilePicker?: (o: PickerOptions & { suggestedName?: string }) => Promise<FileHandle>
  showOpenFilePicker?: (o: PickerOptions & { multiple?: boolean }) => Promise<FileHandle[]>
}

/** 開く・保存する場所を選ぶ画面（File System Access API）を使うか。ブラウザが対応していて、設定の方式に合うとき */
export const canPickFiles = () => {
  if (typeof window === 'undefined' || !(window as PickerWindow).showSaveFilePicker || options.pickerMode === 'input') return false
  return options.pickerMode === 'api' || !isMobile()
}

/** 用途（`id`）ごとにフォルダを覚えさせる。覚えさせないときは毎回 `startFolder` から始める */
const pickerBase = (kind: string): PickerOptions => (options.rememberFolder ? { id: `${idPrefix}-${kind}`, startIn: options.startFolder } : { startIn: options.startFolder })

/** 選んだ保存先。null は選ぶのをやめたとき。`file` は上書き保存に使うファイルの参照（ダウンロードのときはなし） */
export type SaveTarget = { write: (blob: Blob) => Promise<void>; file?: SavedFile } | null

/** 開いた、または保存したファイルの参照（`overwriteTarget` で上書きする） */
export type SavedFile = { readonly name: string }

/** 選ぶ画面や最近使用したファイルから開いたファイルの参照 */
const opened = new WeakMap<File, FileHandle>()

/** `file` を開いたときの参照（選ぶ画面などから開いたときだけ。上書き保存に使う） */
export const fileRefOf = (file: File): SavedFile | undefined => opened.get(file)

/** `ready` は選んだ直後に開いておいた書き込み口（長い処理の後で開くと、ハンドルが使えなくなっていることがあるため） */
const writeTo = (handle: FileHandle, remember: boolean, ready?: Awaited<ReturnType<FileHandle['createWritable']>>): NonNullable<SaveTarget> => ({
  file: handle,
  write: async (blob) => {
    try {
      const w = ready ?? (await handle.createWritable())
      await w.write(blob)
      await w.close()
    } catch {
      // 書き込めなかったとき（長い処理の間にハンドルが使えなくなったなど）は、ダウンロードで保存する
      downloadBlob(blob, handle.name)
      return
    }
    if (remember) void addRecent(handle)
  },
})

/** 前に開いた、または保存したファイルに上書きする保存先。書き込みを許可されなければ null */
export async function overwriteTarget(file: SavedFile, remember = false): Promise<SaveTarget> {
  const handle = file as FileHandle
  try {
    if ((await handle.queryPermission({ mode: 'readwrite' })) !== 'granted' && (await handle.requestPermission({ mode: 'readwrite' })) !== 'granted') return null
    return writeTo(handle, remember)
  } catch {
    return null
  }
}

/**
 * 保存先を選ぶ。`kind` ごとにフォルダを覚える。`remember` なら保存したファイルを最近使用したファイルに記録する。
 * `win` は操作したウィンドウ（ダイアログを別ウィンドウで開いているときはそのウィンドウ。ほかのウィンドウからは画面を出せない）。
 * 使えない環境や、ユーザー操作の外で呼ばれて画面を出せなかったときは、ダウンロードで保存する
 */
export async function pickSaveTarget(
  fileName: string,
  kind: string,
  type: { description: string; mime: string; ext: string },
  win: Window = window,
  remember = false,
): Promise<SaveTarget> {
  const download: SaveTarget = { write: async (blob) => downloadBlob(blob, fileName) }
  const pick = (win as PickerWindow).showSaveFilePicker?.bind(win)
  if (!pick || !canPickFiles()) return download
  try {
    const handle = await pick({ suggestedName: fileName, ...pickerBase(kind), types: [{ description: type.description, accept: { [type.mime]: [type.ext] } }] })
    // 書き込み口を先に開いておく。開けないときは、処理を始める前にダウンロードに切り替える
    const ready = await handle.createWritable().catch(() => null)
    return ready ? writeTo(handle, remember, ready) : download
  } catch (e) {
    if (isAbort(e)) return null
    return download
  }
}

/**
 * 開くファイルを選ぶ（`exts` は「.wav」のような拡張子）。`multiple` なら複数選べる。選んだ最初のファイルは最近使用したファイルに記録する。
 * 使えない環境では undefined を返す（呼び出し側で input を使う）。やめたときは null
 */
export async function pickOpenFiles(exts: string[], description: string, multiple = false): Promise<File[] | null | undefined> {
  const pick = (window as PickerWindow).showOpenFilePicker
  if (!pick || !canPickFiles()) return undefined
  try {
    const handles = await pick({ ...pickerBase('open'), multiple, types: [{ description, accept: { 'application/octet-stream': exts } }] })
    const files = await Promise.all(handles.map((h) => h.getFile()))
    files.forEach((f, i) => opened.set(f, handles[i]))
    if (handles[0]) void addRecent(handles[0])
    return files
  } catch (e) {
    if (isAbort(e)) return null
    return undefined
  }
}

/** 開くファイルを1つ選ぶ（`pickOpenFiles` の1つ版） */
export const pickOpenFile = async (exts: string[], description: string): Promise<File | null | undefined> => {
  const files = await pickOpenFiles(exts, description)
  return files && (files[0] ?? null)
}

/** 最近使用したファイル（新しい順）。ファイルの参照（ハンドル）を IndexedDB に保存する */
export interface RecentFile {
  name: string
  handle: FileHandle
}
const RECENT_KEY = 'recentFiles'
const RECENT_MAX = 8

export async function listRecent(): Promise<RecentFile[]> {
  try {
    const list = await store?.get(RECENT_KEY)
    // ネイティブ版でも、以前のブラウザの方式で覚えたものは残す（開くときに 1 回だけ許可を求めることがある）
    return Array.isArray(list) ? (list as RecentFile[]) : []
  } catch {
    return []
  }
}

/** ネイティブ版で、場所の分かっているファイル（ダブルクリックで起動したときなど）を、上書きできるファイルとして覚え、最近使用したファイルに記録する */
export function rememberNativeFile(file: File, path: string) {
  rememberLaunched(nativeFileHandle(path), file)
}

/** OS から渡されたファイル（ダブルクリックで起動したとき）を、最近使用したファイルに記録する */
export function rememberLaunched(handle: unknown, file?: File) {
  if (file) opened.set(file, handle as FileHandle)
  void addRecent(handle as FileHandle)
}

/**
 * ドロップされたファイルを、最近使用したファイルに記録する。ドロップのイベントの中で呼ぶ
 * （ファイルの参照はイベントの間しか取り出せない）。最初の1つだけ記録する
 */
export function rememberDropped(e: DragEvent) {
  // ネイティブ版は、ドロップしたファイルを WebView2 に渡して場所を教えてもらい、場所で覚える（Windows。上書き保存で許可を求めない）
  if (isNativeApp()) {
    void rememberDroppedNative(Array.from(e.dataTransfer?.files ?? []))
    return
  }
  // DataTransferItemList は型の設定（DOM.Iterable）によっては反復できないので、Array.from で配列にする
  const item = Array.from(e.dataTransfer?.items ?? []).find((i) => i.kind === 'file') as (DataTransferItem & { getAsFileSystemHandle?: () => Promise<{ kind: string } | null> }) | undefined
  const p = item?.getAsFileSystemHandle?.()
  void p
    ?.then((h) => {
      if (h?.kind === 'file') void addRecent(h as unknown as FileHandle)
    })
    .catch(() => {})
}

/** 先頭に足す。同じファイルが前にあれば、そちらは消す */
async function addRecent(handle: FileHandle) {
  if (!options.recentFiles) return
  const list = await listRecent()
  const rest: RecentFile[] = []
  for (const r of list) if (!(await r.handle.isSameEntry(handle).catch(() => false))) rest.push(r)
  await store?.put(RECENT_KEY, [{ name: handle.name, handle }, ...rest].slice(0, RECENT_MAX)).catch(() => {})
  recentListeners.forEach((f) => f())
}

export async function clearRecent() {
  await store?.put(RECENT_KEY, []).catch(() => {})
  recentListeners.forEach((f) => f())
}

/** 最近使用したファイルを開く。読み込みの許可を求め、読めなければ（消された・移動したなど）一覧から外して null */
export async function openRecent(r: RecentFile): Promise<File | null> {
  try {
    if ((await r.handle.queryPermission({ mode: 'read' })) !== 'granted' && (await r.handle.requestPermission({ mode: 'read' })) !== 'granted') return null
    const file = await r.handle.getFile()
    opened.set(file, r.handle)
    void addRecent(r.handle)
    return file
  } catch {
    const list = await listRecent()
    const rest: RecentFile[] = []
    for (const x of list) if (!(await x.handle.isSameEntry(r.handle).catch(() => false))) rest.push(x)
    await store?.put(RECENT_KEY, rest).catch(() => {})
    recentListeners.forEach((f) => f())
    return null
  }
}

/** 一覧が変わったことを画面に知らせる */
const recentListeners = new Set<() => void>()
export function onRecentChange(f: () => void) {
  recentListeners.add(f)
  return () => void recentListeners.delete(f)
}

/** ドロップしたファイルの場所をネイティブ側（WebView2）から受け取り、場所で覚える。受け取れなければ何もしない（macOS、Linux） */
async function rememberDroppedNative(files: File[]) {
  const wv = (window as Window & { chrome?: { webview?: { postMessageWithAdditionalObjects?: (m: unknown, o: unknown[]) => void } } }).chrome?.webview
  if (!files.length || !wv?.postMessageWithAdditionalObjects) return
  wv.postMessageWithAdditionalObjects('wevocal-dropped', files)
  // ネイティブ側が場所を読むのを待って受け取る
  for (let k = 0; k < 10; k++) {
    await new Promise((r) => setTimeout(r, 50))
    const paths = (await fetch('http://wevocal.localhost/app/dropped').then((r) => r.json()).catch(() => [])) as string[]
    if (paths.length) {
      // 最近使用したファイルには最初の 1 つだけ記録する（ほかは上書き保存のために場所を覚えるだけ）
      files.forEach((f, i) => {
        if (!paths[i]) return
        if (i === 0) rememberNativeFile(f, paths[i])
        else opened.set(f, nativeFileHandle(paths[i]) as unknown as FileHandle)
      })
      return
    }
  }
}
