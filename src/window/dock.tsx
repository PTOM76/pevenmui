// ドックの状態。WindowDialog の dockable なダイアログを、ダイアログの代わりに画面の端の欄（DockArea）に置ける。
// どの端（下、左、右、上）に置くかは、ダイアログの名前（name）ごとに覚える。同じ端に複数置けば、欄の中で並べたり、タブで切り替えたりできる（DockArea）。
// アプリは DockProvider で包み、画面の端に DockArea を置く
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Box, alpha } from '@mui/material'
import { watchWindowSnap } from './dockSnap'
import { isNativeApp } from '../web/env'
import { nativePointerDown } from '../web/nativeWindow'
import { captureScreenset, writeScreenset, type Screenset } from './dockLayout'

/** 欄を置ける端 */
export type DockEdge = 'bottom' | 'left' | 'right' | 'top'
export const DOCK_EDGES: DockEdge[] = ['bottom', 'left', 'right', 'top']

/** 画面に出す文字（アプリが訳す） */
export interface DockLabels {
  /** ダイアログの題名の横のボタン（欄に置く） */
  dock: string
  /** 欄の中のボタン（ダイアログにする） */
  undock: string
  close: string
  /** 欄の中のタブの右クリックのメニュー（置く端を変える）。省くとメニューを出さない */
  edges?: Record<DockEdge, string>
}

export interface DockTab {
  name: string
  title: string
  /** 置いている端 */
  edge: DockEdge
  /** 欄の標準の大きさ（欄が下か上なら高さ、左か右なら幅。px。利用者が変えていなければ使う） */
  size?: number
  /** 左や右の欄に縦に積むときの、このパネルの高さ（px）。省くと等分 */
  length?: number
  onClose: () => void
}

export interface DockApi {
  labels: DockLabels
  /** 名前のダイアログを欄に置くと選んでいるか（覚えた設定。標準の置き場所は含めない） */
  isDocked: (name: string) => boolean
  /** 覚えた置き場所。端か、ダイアログにすると選んだ（'dialog'）か、まだ選んでいない（null。標準の置き場所に従う） */
  edgeOf: (name: string) => DockEdge | 'dialog' | null
  /** 置く、外す（ダイアログにする）。edge を省くと、置いていた端（なければ下） */
  setDocked: (name: string, docked: boolean, edge?: DockEdge) => void
  /** 欄の中の、そのダイアログの中身を入れる要素（欄にまだなければ null） */
  hostOf: (name: string) => HTMLElement | null
  /** 欄の側が、中身を入れる要素を知らせる */
  setHost: (name: string, el: HTMLElement | null) => void
  /** 欄の中で今見えているか（タブで隠れているものは false。見えているものだけ中身を出す） */
  isVisible: (name: string) => boolean
  setVisible: (name: string, visible: boolean) => void
  /** アプリのツールバーの中の、欄に置いた中身が自分のメニューやボタンを出す場所（DockToolHost が出していなければ null） */
  toolHost: HTMLElement | null
  /** タブを本体の窓の外へ出して窓にしたときの、窓を開く位置（画面の座標）。窓を閉じたら消える */
  tearOf: (name: string) => { x: number; y: number } | null
  /** 欄から外して、別の窓（ポップアップ）として screenX、screenY の位置に出す */
  tearOff: (name: string, at: { x: number; y: number }) => void
  clearTear: (name: string) => void
  /** 欄に置いて開いているダイアログ（タブ）。登録の順 */
  tabs: DockTab[]
  /** 欄に置いて開いているダイアログを、タブとして登録する。戻り値で外す */
  register: (tab: DockTab) => () => void
  /**
   * 別の窓（ポップアップ）に出しているダイアログの窓を見張る。本体の窓の端に寄せて離したら、その端の欄に置く
   * （寄せている間は、置ける端に印を出す）。windowSnap が false なら何もしない。戻り値で見張りをやめる
   */
  trackWindow: (name: string, win: Window) => () => void
  /** 今の配置（スクリーンセット）を取り出す */
  snapshot: () => Screenset
  /** 配置を戻す。今欄に置いているパネルのうち、配置で開いていなかったものは閉じる。戻り値は、配置で開いていたパネルの名前（開くのはアプリ） */
  applyScreenset: (s: Screenset) => string[]
  /** 配置を戻すたびに増える（欄を作り直す合図） */
  generation: number
}

export const DockContext = createContext<DockApi | null>(null)
export const useDock = () => useContext(DockContext)

/** 覚えている置き場所（名前 → 端、またはダイアログにすると選んだ 'dialog'）。古い形（置いたダイアログの名前の配列）は、すべて下として読む */
const loadDocked = (key: string): Record<string, DockEdge | 'dialog'> => {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(key) ?? '{}')
    if (Array.isArray(v)) return Object.fromEntries(v.filter((x): x is string => typeof x === 'string').map((n) => [n, 'bottom' as const]))
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).filter((e): e is [string, DockEdge | 'dialog'] => e[1] === 'dialog' || DOCK_EDGES.includes(e[1] as DockEdge)))
  } catch {
    // 読めなければ、何も置いていないことにする
  }
  return {}
}

/** ドックの状態を持つ。storageKey に、欄に置くダイアログの名前と端を覚える */
export function DockProvider({ labels, storageKey = 'peven.docked', windowSnap = true, children }: { labels: DockLabels; storageKey?: string; /** 別の窓を端に寄せて離したら置くか */ windowSnap?: boolean; children: ReactNode }) {
  const [docked, setDockedMap] = useState(() => loadDocked(storageKey))
  const [hosts, setHosts] = useState<Record<string, HTMLElement>>({})
  const [visible, setVisibleMap] = useState<Record<string, boolean>>({})
  const [toolHost, setToolHost] = useState<HTMLElement | null>(null)
  const [tabs, setTabs] = useState<DockTab[]>([])
  const setDocked = useCallback(
    (name: string, on: boolean, edge?: DockEdge) =>
      setDockedMap((map) => {
        const { [name]: old, ...rest } = map
        const next: Record<string, DockEdge | 'dialog'> = { ...rest, [name]: on ? (edge ?? (old && old !== 'dialog' ? old : 'bottom')) : 'dialog' }
        try {
          localStorage.setItem(storageKey, JSON.stringify(next))
        } catch {
          // 保存できなくても、このセッション中は使う
        }
        return next
      }),
    [storageKey],
  )
  const setHost = useCallback(
    (name: string, el: HTMLElement | null) =>
      setHosts((map) => {
        if (el ? map[name] === el : !(name in map)) return map
        const { [name]: _, ...rest } = map
        return el ? { ...rest, [name]: el } : rest
      }),
    [],
  )
  const setVisible = useCallback((name: string, on: boolean) => setVisibleMap((map) => (map[name] === on ? map : { ...map, [name]: on })), [])
  const [tear, setTear] = useState<Record<string, { x: number; y: number }>>({})
  const tearOff = useCallback(
    (name: string, at: { x: number; y: number }) => {
      setDocked(name, false)
      setTear((m) => ({ ...m, [name]: at }))
    },
    [setDocked],
  )
  const clearTear = useCallback(
    (name: string) =>
      setTear((m) => {
        if (!(name in m)) return m
        const { [name]: _, ...rest } = m
        return rest
      }),
    [],
  )
  const [guide, setGuide] = useState<DockEdge | null>(null)
  const trackWindow = useCallback(
    (name: string, win: Window) => (windowSnap ? watchWindowSnap(win, { onGuide: setGuide, onDrop: (edge) => setDocked(name, true, edge), ...(isNativeApp() ? { intervalMs: 50, pointerDown: nativePointerDown } : {}) }) : () => {}),
    [windowSnap, setDocked],
  )
  const [generation, setGeneration] = useState(0)
  const applyScreenset = useCallback(
    (s: Screenset) => {
      setDockedMap(() => {
        try {
          localStorage.setItem(storageKey, JSON.stringify(s.places))
        } catch {
          // 保存できなくても、このセッション中は使う
        }
        return s.places
      })
      writeScreenset(s)
      for (const t of tabs) if (!s.open.includes(t.name)) t.onClose()
      setGeneration((g) => g + 1)
      return s.open
    },
    [storageKey, tabs],
  )
  const register = useCallback((tab: DockTab) => {
    setTabs((list) => [...list.filter((t) => t.name !== tab.name), tab])
    return () => setTabs((list) => list.filter((t) => t.name !== tab.name))
  }, [])
  const api = useMemo<DockApi>(
    () => ({ labels, isDocked: (n) => !!docked[n] && docked[n] !== 'dialog', edgeOf: (n) => docked[n] ?? null, setDocked, hostOf: (n) => hosts[n] ?? null, setHost, isVisible: (n) => visible[n] ?? false, setVisible, toolHost, tabs, register, trackWindow, tearOf: (n) => tear[n] ?? null, tearOff, clearTear, snapshot: () => captureScreenset(docked, tabs.map((t) => t.name)), applyScreenset, generation }),
    [labels, docked, setDocked, hosts, setHost, visible, setVisible, toolHost, tabs, register, trackWindow, tear, tearOff, clearTear, applyScreenset, generation],
  )
  return (
    <DockContext.Provider value={api}>
      <ToolHostSetter.Provider value={setToolHost}>{children}</ToolHostSetter.Provider>
      <SnapGuide edge={guide} label={guide ? labels.edges?.[guide] : undefined} />
      <EdgeDrag onDrop={(name, edge) => setDocked(name, true, edge)} onTearOff={tearOff} onGuide={setGuide} />
    </DockContext.Provider>
  )
}

/** DockToolHost だけが読む（ツールバーの場所の要素の受け取り） */
const ToolHostSetter = createContext<(el: HTMLElement | null) => void>(() => {})

/**
 * アプリのツールバーに置く、欄の中身のための場所。欄に置いたダイアログは、ここへ portal で自分のメニューバーやボタンを出す
 * （ダイアログや別の窓のときは、自分の中に出す）。欄に何もなければ空
 */
export function DockToolHost() {
  const setToolHost = useContext(ToolHostSetter)
  return <Box ref={setToolHost} sx={{ display: 'flex', alignItems: 'center', minWidth: 0, overflowX: 'auto' }} />
}

/** 置ける端に出す印（別の窓や、欄のタブを端に寄せているあいだ。画面の端の帯で、操作は受けない） */
function SnapGuide({ edge, label }: { edge: DockEdge | null; label?: string }) {
  if (!edge) return null
  const vertical = edge === 'left' || edge === 'right'
  return (
    <Box
      aria-hidden
      sx={{ position: 'fixed', zIndex: 1600, pointerEvents: 'none', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 15, fontWeight: 500, color: '#fff', textShadow: '0 1px 3px rgba(0,0,0,.8)', bgcolor: (t) => alpha(t.palette.primary.main, 0.3), border: 2, borderColor: 'primary.main', [edge]: 0, [vertical ? 'top' : 'left']: 0, [vertical ? 'bottom' : 'right']: 0, [vertical ? 'width' : 'height']: vertical ? '30%' : '35%' }}
    >
      {label}
    </Box>
  )
}

/** 画面の端から、この距離（px）まで寄せると、その端に置く */
const NEAR = 72

/**
 * 欄のタブをドラッグしているあいだ、画面の端に近づいたら、置ける端に印を出す。そこで離すと、その端の欄に移る。
 * 欄の中でのタブの並べ替えや分割は dockview が受けるので、今の端には何もしない（欄の中の落とし先を邪魔しない）。
 * 受けるのは画面全体の dragover と drop で行い、印は見せるだけ（印の上で受けるようにすると、落とした瞬間に印が消えて受けられない）
 */
function EdgeDrag({ onDrop, onTearOff, onGuide }: { onDrop: (name: string, edge: DockEdge) => void; onTearOff: (name: string, at: { x: number; y: number }) => void; onGuide: (edge: DockEdge | null) => void }) {
  const drop = useRef(onDrop)
  drop.current = onDrop
  const tear = useRef(onTearOff)
  tear.current = onTearOff
  const guide = useRef(onGuide)
  guide.current = onGuide
  useEffect(() => {
    let drag: { name: string; edge: string | null } | null = null
    // 最後に分かったポインターの画面の座標（ドラッグの最後の drag イベントは 0 を返すので、それは使わない）
    let last: { x: number; y: number } | null = null
    /** ポインターが寄っている端（今の端は除く）。どれにも寄っていなければ null */
    const near = (e: DragEvent): DockEdge | null => {
      if (!drag) return null
      const d: Record<DockEdge, number> = { left: e.clientX, right: window.innerWidth - e.clientX, top: e.clientY, bottom: window.innerHeight - e.clientY }
      const [edge, dist] = (Object.entries(d) as [DockEdge, number][]).reduce((x, y) => (y[1] < x[1] ? y : x))
      return dist < NEAR && edge !== drag.edge ? edge : null
    }
    const start = (e: DragEvent) => {
      const tab = (e.target as Element | null)?.closest?.('.dv-tab')
      const mark = tab?.querySelector('[data-dock-name]')
      const name = mark?.getAttribute('data-dock-name')
      drag = name ? { name, edge: mark?.getAttribute('data-dock-edge') ?? null } : null
    }
    const over = (e: DragEvent) => {
      const edge = near(e)
      guide.current(edge)
      // 落とせる所だと知らせる（これがないと、離したときに drop が来ない）
      if (edge) e.preventDefault()
    }
    const track = (e: DragEvent) => {
      if (drag && (e.screenX !== 0 || e.screenY !== 0)) last = { x: e.screenX, y: e.screenY }
    }
    const end = () => {
      drag = null
      last = null
      guide.current(null)
    }
    // どこにも落とせずに終わり、ポインターが本体の窓の外にあったら、そこに窓として出す
    const ended = (e: DragEvent) => {
      const name = drag?.name
      const at = last
      end()
      if (!name || !at || e.dataTransfer?.dropEffect !== 'none') return
      const margin = 8
      const outside = at.x < window.screenX - margin || at.x > window.screenX + window.outerWidth + margin || at.y < window.screenY - margin || at.y > window.screenY + window.outerHeight + margin
      // つかんだ所が窓の左上になるよう、少しずらす
      if (outside) tear.current(name, { x: Math.round(at.x - 40), y: Math.round(at.y - 16) })
    }
    const dropped = (e: DragEvent) => {
      const edge = near(e)
      const name = drag?.name
      end()
      if (!edge || !name) return
      // 欄の中の落とし先（dockview）には渡さない
      e.preventDefault()
      e.stopPropagation()
      drop.current(name, edge)
    }
    document.addEventListener('dragstart', start, true)
    document.addEventListener('dragover', over, true)
    document.addEventListener('drop', dropped, true)
    document.addEventListener('dragend', ended, true)
    document.addEventListener('drag', track, true)
    return () => {
      document.removeEventListener('dragstart', start, true)
      document.removeEventListener('dragover', over, true)
      document.removeEventListener('drop', dropped, true)
      document.removeEventListener('dragend', ended, true)
      document.removeEventListener('drag', track, true)
    }
  }, [])
  return null
}
