// フォルダーを選び、中のファイル（サブフォルダーも含む）を、フォルダーからの相対パスと一緒に一覧にする。showDirectoryPicker が無いブラウザは webkitdirectory の入力欄で選ぶ

/** 取り消し（AbortError）か。別の窓で開いた画面のエラーは、その窓の DOMException なので instanceof では見ない */
const isAbort = (e: unknown) => (e as { name?: string } | null)?.name === 'AbortError'

export interface FolderFile {
  /** 選んだフォルダーからの相対パス（/ 区切り） */
  path: string
  file: File
}

type Entry = { kind: 'file'; name: string; getFile: () => Promise<File> } | { kind: 'directory'; name: string; values: () => AsyncIterable<Entry> }
type DirWindow = Window & { showDirectoryPicker?: (o?: { id?: string; mode?: 'read' }) => Promise<Entry & { kind: 'directory' }> }

/** 読むファイルの数の上限（大きなフォルダーを選んで止まらないように） */
const MAX_FILES = 20000

async function walk(dir: Entry & { kind: 'directory' }, prefix: string, out: FolderFile[], accept: (name: string) => boolean) {
  for await (const e of dir.values()) {
    if (out.length >= MAX_FILES) return
    if (e.kind === 'directory') await walk(e, `${prefix}${e.name}/`, out, accept)
    else if (accept(e.name)) out.push({ path: `${prefix}${e.name}`, file: await e.getFile() })
  }
}

/** 入力欄（webkitdirectory）で選ぶ。取り消したら null */
function pickWithInput(win: Window, accept: (name: string) => boolean): Promise<FolderFile[] | null> {
  return new Promise((resolve) => {
    const input = win.document.createElement('input')
    input.type = 'file'
    input.setAttribute('webkitdirectory', '')
    input.multiple = true
    input.onchange = () => {
      // webkitRelativePath は「選んだフォルダーの名前/…」なので、先頭のフォルダーの名前を外す
      const files = [...(input.files ?? [])].filter((f) => accept(f.name)).slice(0, MAX_FILES)
      resolve(files.map((file) => ({ path: (file.webkitRelativePath || file.name).split('/').slice(1).join('/') || file.name, file })))
    }
    input.oncancel = () => resolve(null)
    input.click()
  })
}

/** フォルダーを選び、accept に合うファイルを一覧にする。取り消したら null */
export async function pickFolderFiles(accept: (name: string) => boolean = () => true, win: Window = window): Promise<FolderFile[] | null> {
  const pick = (win as DirWindow).showDirectoryPicker?.bind(win)
  if (!pick) return pickWithInput(win, accept)
  let dir: Entry & { kind: 'directory' }
  try {
    dir = await pick({ id: 'pickFolderFiles', mode: 'read' })
  } catch (e) {
    if (isAbort(e)) return null
    throw e
  }
  const out: FolderFile[] = []
  await walk(dir, '', out, accept)
  return out
}
