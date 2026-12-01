import { useSyncExternalStore } from 'react'
import { isNativeApp } from '../web/env'
import { notifyNative } from '../web/nativeWindow'
import { fill, LABELS } from '../labels'

/**
 * 進んでいる処理の一覧。
 * 画面にはまとめて 1 本のゲージ（JobGauge）を出し、押すとそれぞれの進み具合を見られる
 */

export interface Job<K extends string = string> {
  id: number
  /** 大まかな種類（ゲージに出す名前は JobGauge の `kindLabel` で決める） */
  kind: K
  /** 詳しい名前（「ボーカルを抽出中…」など） */
  label: string
  /** 0〜1。負なら割合が分からない */
  progress: number
  /** 中止（できないものは無し） */
  cancel?: () => void
}

let jobs: Job[] = []
let nextId = 1
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((f) => f())
const subscribe = (f: () => void) => {
  listeners.add(f)
  return () => listeners.delete(f)
}

/** 進んでいる処理（始めた順） */
export const useJobs = <K extends string = string>() => useSyncExternalStore(subscribe, () => jobs) as Job<K>[]

/** OS の通知で知らせる、長くかかった処理（ミリ秒） */
const LONG_JOB_MS = 15000

/** 今のページの言語の部品の文字（<html lang>） */
const labelsForPage = () => {
  const l = typeof document !== 'undefined' ? document.documentElement.lang : ''
  return l.startsWith('ja') ? LABELS.ja_jp : l.startsWith('ko') ? LABELS.ko_kr : /^zh-(tw|hk|hant)/i.test(l) ? LABELS.zh_tw : l.startsWith('zh') ? LABELS.zh_cn : LABELS.en_us
}

/** 処理を一覧に足す。返す `update` で進み具合を、`end` で終わりを知らせる */
export function startJob(kind: string, label: string, cancel?: () => void) {
  const id = nextId++
  const started = Date.now()
  jobs = [...jobs, { id, kind, label, progress: 0, cancel }]
  emit()
  return {
    update(progress: number) {
      const i = jobs.findIndex((j) => j.id === id)
      // 同じ値なら知らせない（細かく呼ばれても描き直さない）
      if (i < 0 || Math.abs(jobs[i].progress - progress) < 0.001) return
      jobs = jobs.map((j) => (j.id === id ? { ...j, progress } : j))
      emit()
    },
    end() {
      if (!jobs.some((j) => j.id === id)) return
      jobs = jobs.filter((j) => j.id !== id)
      emit()
      // ネイティブ版で、長くかかった処理が、窓を裏に回している間に終わったら、OS の通知で知らせる
      if (isNativeApp() && Date.now() - started >= LONG_JOB_MS && typeof document !== 'undefined' && !document.hasFocus()) notifyNative(document.title, fill(labelsForPage().jobFinished, { label }))
    },
  }
}
