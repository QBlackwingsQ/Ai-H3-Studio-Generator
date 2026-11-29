'use client'

/**
 * ========================================
 * H3 CUT — ไทม์ไลน์หลายแทร็ก + เครื่องมือครบชุด
 * ========================================
 * Tracks: V1 (ลำดับหลัก) + V2..Vn (แทรกวิดีโอ/รูปซ้อนทับ, ลากวางตำแหน่งบนภาพได้)
 *         A1..An (เพลง/เสียง หลายแทร็ก) + T1..Tn (ข้อความ หลายแทร็ก)
 * Tools: Select (V) / Blade (B) / Range (R) / Crop (C) / Text (T)
 * ไทม์ไลน์เลื่อนแนวนอน + แนวตั้งได้ (sticky ruler)
 * Export: ffmpeg concat + overlay + ASS text + mix เสียง แล้วเข้าคลัง (cancel ได้)
 */

import * as React from 'react'
import Link from 'next/link'
import {
  Copy, Crop, Download, Film, GripVertical, Loader2, MousePointer2, Music,
  FolderInput, Type, Pause, Play, Plus, Repeat, Scissors, Search, SkipBack, SkipForward,
  SquareDashed, Trash2, Undo2, Redo2, Volume2, VolumeX, Waves, X, ZoomIn, Layers, RefreshCw,
} from 'lucide-react'
import { toast } from 'sonner'

import {
  cancelRender, deleteMediaFile, ensureFont, fetchAudioLibrary, fetchEncoderStatus,
  fetchFonts, fetchRenderStatus, getMediaUrl, importMediaFiles, interpolateVideo, renderTimeline,
  type AudioAsset, type EncoderStatus, type RenderTimelineResponse,
} from '@/lib/backend'

interface SourceClip { id: string; name: string; path: string; url: string; thumb: string | null; duration: number }
interface CropRect { x: number; y: number; w: number; h: number }
interface TimelineClip {
  uid: string; path: string; url: string; thumb: string | null; name: string
  sourceDuration: number; in: number; out: number; speed: number; volume: number
  fadeIn: number; fadeOut: number; crop: CropRect
}
interface OverlayClip {
  uid: string; track: number; path: string; url: string; thumb: string | null; name: string
  sourceDuration: number; offset: number; in: number; out: number; speed: number; volume: number
  fadeIn: number; fadeOut: number; x: number; y: number; scale: number
}
interface AudioClip {
  uid: string; track: number; path: string; url: string; name: string
  duration: number; offset: number; in: number; out: number; volume: number; fadeIn: number; fadeOut: number
}
interface TextOverlay {
  uid: string; track: number; text: string; font: string; size: number; color: string
  bold: boolean; italic: boolean; underline: boolean
  outlineW: number; shadow: number; alpha: number
  x: number; y: number; in: number; out: number; fadeIn: number; fadeOut: number
}
interface LibraryRow { id: string; prompt: string; videoPath: string | null; thumbnailPath: string | null; duration: number | null; status: string }
interface Snapshot { v: TimelineClip[]; o: OverlayClip[]; a: AudioClip[]; t: TextOverlay[]; vt: number; at: number; tt: number }
type Tool = 'select' | 'blade' | 'range' | 'crop' | 'text'

const DEFAULT_FONTS = [
  'Noto Sans Thai', 'Sarabun', 'Kanit', 'Prompt', 'Roboto',
  'Open Sans', 'Montserrat', 'Oswald', 'Bebas Neue', 'Anton',
  'Playfair Display', 'Pacifico', 'Lobster', 'Dancing Script', 'Caveat',
]
const MAX_TRACKS = 6

const FULL_CROP: CropRect = { x: 0, y: 0, w: 1, h: 1 }
const C = { bg: '#0a0d13', panel: '#10151f', line: '#232c3d', amber: '#ffb020', cyan: '#35e0ff', magenta: '#ff5fa2', green: '#3ddc84', red: '#ff5470', text: '#e8edf6', mut: '#8b96ab' }
const uid = () => Math.random().toString(36).slice(2, 10)
const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v))
const fmt = (s: number) => `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`
const segDur = (c: TimelineClip) => (c.out - c.in) / c.speed
const oSeg = (o: OverlayClip) => (o.out - o.in) / o.speed
const aDur = (a: AudioClip) => a.out - a.in
const isFullCrop = (c: CropRect) => c.x <= 0.001 && c.y <= 0.001 && c.w >= 0.999 && c.h >= 0.999
function fadeGain(d: number, local: number, fi: number, fo: number) {
  let g = 1
  if (fi > 0) g = Math.min(g, local / fi)
  if (fo > 0) g = Math.min(g, (d - local) / fo)
  return clamp(g, 0, 1)
}
const makeText = (playhead: number, track: number): TextOverlay => ({
  uid: uid(), track, text: 'ข้อความ', font: 'Noto Sans Thai', size: 64, color: '#ffffff',
  bold: false, italic: false, underline: false, outlineW: 2, shadow: 0, alpha: 0,
  x: 0.5, y: 0.5, in: playhead, out: playhead + 3, fadeIn: 0.3, fadeOut: 0.3,
})

export function VideoEditor() {
  const [library, setLibrary] = React.useState<SourceClip[]>([])
  const [audioLib, setAudioLib] = React.useState<AudioAsset[]>([])
  const [libLoading, setLibLoading] = React.useState(true)
  const [libTab, setLibTab] = React.useState<'video' | 'audio'>('video')
  const [libQuery, setLibQuery] = React.useState('')
  const [uploading, setUploading] = React.useState(false)
  const [previewAudioPath, setPreviewAudioPath] = React.useState<string | null>(null)
  const [previewPlaying, setPreviewPlaying] = React.useState(false)
  const previewAudioRef = React.useRef<HTMLAudioElement | null>(null)

  const [clips, setClips] = React.useState<TimelineClip[]>([])
  const [overlays, setOverlays] = React.useState<OverlayClip[]>([])
  const [audio, setAudio] = React.useState<AudioClip[]>([])
  const [texts, setTexts] = React.useState<TextOverlay[]>([])
  const [vTracks, setVTracks] = React.useState(1)
  const [aTracks, setATracks] = React.useState(1)
  const [tTracks, setTTracks] = React.useState(1)
  const [selected, setSelected] = React.useState<string | null>(null)
  const [selectedOverlay, setSelectedOverlay] = React.useState<string | null>(null)
  const [selectedAudio, setSelectedAudio] = React.useState<string | null>(null)
  const [selectedText, setSelectedText] = React.useState<string | null>(null)
  const [fontFamilies, setFontFamilies] = React.useState<string[]>(DEFAULT_FONTS)
  const [playhead, setPlayhead] = React.useState(0)
  const [playing, setPlaying] = React.useState(false)
  const [tool, setTool] = React.useState<Tool>('select')
  const [range, setRange] = React.useState<{ start: number; end: number } | null>(null)
  const [bladeX, setBladeX] = React.useState<number | null>(null)

  const [zoom, setZoom] = React.useState(60)
  const [fps, setFps] = React.useState(30)
  const [crf, setCrf] = React.useState(20)
  const [encoder, setEncoder] = React.useState<'cpu' | 'gpu'>('cpu')
  const [encStatus, setEncStatus] = React.useState<EncoderStatus | null>(null)
  const [encChecking, setEncChecking] = React.useState(false)
  const [smoothExport, setSmoothExport] = React.useState(false)
  const [smoothingUid, setSmoothingUid] = React.useState<string | null>(null)
  const [loop, setLoop] = React.useState(true)
  const [snap, setSnap] = React.useState(true)
  const [mute, setMute] = React.useState(false)
  const [masterVol, setMasterVol] = React.useState(1)
  const [videoVol, setVideoVol] = React.useState(1)
  const [duck, setDuck] = React.useState(true)

  const [undoStack, setUndoStack] = React.useState<Snapshot[]>([])
  const [redoStack, setRedoStack] = React.useState<Snapshot[]>([])
  const [exporting, setExporting] = React.useState(false)
  const [exportJobId, setExportJobId] = React.useState<string | null>(null)
  const [result, setResult] = React.useState<{ url: string } | null>(null)

  const [dims, setDims] = React.useState<Record<string, { w: number; h: number }>>({})
  const [previewUid, setPreviewUid] = React.useState<string | null>(null)
  const previewUidRef = React.useRef<string | null>(null)
  const selectedRef = React.useRef<string | null>(null)
  const activeUidRef = React.useRef<string | null>(null)
  const wasPlayingRef = React.useRef(false)
  React.useEffect(() => { selectedRef.current = selected }, [selected])
  const [stageSize, setStageSize] = React.useState({ w: 0, h: 0 })
  const stageRef = React.useRef<HTMLDivElement | null>(null)
  const videoRefs = React.useRef<Map<string, HTMLVideoElement>>(new Map())
  const overlayRefs = React.useRef<Map<string, HTMLVideoElement>>(new Map())
  const audioRefs = React.useRef<Map<string, HTMLAudioElement>>(new Map())
  const audioSeekAtRef = React.useRef<Map<string, number>>(new Map())
  const tlScrollRef = React.useRef<HTMLDivElement | null>(null)
  const scrubBarRef = React.useRef<HTMLDivElement | null>(null)
  const scrubbingRef = React.useRef(false)
  const mediaInputRef = React.useRef<HTMLInputElement | null>(null)
  const rafRef = React.useRef<number | null>(null)
  const lastTsRef = React.useRef(0)
  const playheadRef = React.useRef(0)
  const clipsRef = React.useRef(clips)
  const overlaysRef = React.useRef(overlays)
  const audioRef = React.useRef(audio)
  const textsRef = React.useRef(texts)
  const loopRef = React.useRef(loop)
  const muteRef = React.useRef(mute)
  const masterVolRef = React.useRef(masterVol)
  const videoVolRef = React.useRef(videoVol)
  const duckRef = React.useRef(duck)
  const fpsRef = React.useRef(fps)
  const toolRef = React.useRef(tool)
  const ensuredFontsRef = React.useRef<string>("")
  const trimRef = React.useRef<{ kind: 'v' | 'a' | 'o' | 't'; uid: string; side: 'in' | 'out'; startX: number; origIn: number; origOut: number; max: number; origOffset: number; speed: number } | null>(null)
  const moveRef = React.useRef<{ uid: string; startX: number; origOffset: number } | null>(null)
  const overlayMoveRef = React.useRef<{ uid: string; startX: number; origOffset: number; dur: number } | null>(null)
  const textMoveRef = React.useRef<{ uid: string; startX: number; origIn: number; duration: number } | null>(null)
  const rangeRef = React.useRef<{ anchor: number } | null>(null)
  const cropRef = React.useRef<{ mode: string; startX: number; startY: number; orig: CropRect; bw: number; bh: number } | null>(null)
  const scrubRef = React.useRef(false)

  React.useEffect(() => { clipsRef.current = clips }, [clips])
  React.useEffect(() => { overlaysRef.current = overlays }, [overlays])
  React.useEffect(() => { audioRef.current = audio }, [audio])
  React.useEffect(() => { textsRef.current = texts }, [texts])
  React.useEffect(() => { loopRef.current = loop }, [loop])
  React.useEffect(() => { muteRef.current = mute }, [mute])
  React.useEffect(() => { masterVolRef.current = masterVol }, [masterVol])
  React.useEffect(() => { videoVolRef.current = videoVol }, [videoVol])
  React.useEffect(() => { duckRef.current = duck }, [duck])
  React.useEffect(() => { fpsRef.current = fps }, [fps])
  React.useEffect(() => { toolRef.current = tool }, [tool])

  React.useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const ro = new ResizeObserver(() => setStageSize({ w: el.clientWidth, h: el.clientHeight }))
    ro.observe(el)
    setStageSize({ w: el.clientWidth, h: el.clientHeight })
    return () => ro.disconnect()
  }, [])

  const offsets = React.useMemo(() => { const arr: number[] = []; let t = 0; for (const c of clips) { arr.push(t); t += segDur(c) } return arr }, [clips])
  const total = React.useMemo(() => {
    const base = clips.reduce((s, c) => s + segDur(c), 0)
    const ovEnd = overlays.reduce((m, o) => Math.max(m, o.offset + oSeg(o)), 0)
    const aEnd = audio.reduce((m, a) => Math.max(m, a.offset + aDur(a)), 0)
    const tEnd = texts.reduce((m, t) => Math.max(m, t.out), 0)
    return Math.max(base, ovEnd, aEnd, tEnd)
  }, [clips, overlays, audio, texts])
  const totalRef = React.useRef(total)
  React.useEffect(() => { totalRef.current = total }, [total])

  const sel = clips.find((c) => c.uid === selected) ?? null
  const selO = overlays.find((o) => o.uid === selectedOverlay) ?? null
  const selA = audio.find((a) => a.uid === selectedAudio) ?? null
  const selT = texts.find((t) => t.uid === selectedText) ?? null
  const previewClip = clips.find((c) => c.uid === previewUid) ?? clips[0] ?? null
  const activeDims = previewClip ? dims[previewClip.uid] : undefined
  const box = React.useMemo(() => {
    if (!stageSize.w || !stageSize.h || !activeDims) return null
    const ar = activeDims.w / activeDims.h
    let w = stageSize.w; let h = w / ar
    if (h > stageSize.h) { h = stageSize.h; w = h * ar }
    return { left: (stageSize.w - w) / 2, top: (stageSize.h - h) / 2, width: w, height: h }
  }, [stageSize, activeDims])

  const loadLibrary = React.useCallback(async () => {
    setLibLoading(true)
    try {
      const res = await fetch('/api/history?limit=500', { cache: 'no-store' })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const rows = (await res.json()) as LibraryRow[]
      setLibrary(rows.filter((r) => r.status === 'DONE' && r.videoPath).map((r) => ({
        id: r.id, name: r.prompt.slice(0, 60) || r.id, path: r.videoPath as string,
        url: getMediaUrl(r.videoPath) ?? '', thumb: getMediaUrl(r.thumbnailPath), duration: r.duration ?? 5,
      })))
    } catch (err) { toast.error(err instanceof Error ? err.message : 'โหลดคลังไม่สำเร็จ') }
    try { setAudioLib((await fetchAudioLibrary()).audio) } catch {}
    setLibLoading(false)
  }, [])
  React.useEffect(() => { void loadLibrary() }, [loadLibrary])
  React.useEffect(() => { return () => { toast.dismiss() } }, [])

  const recheckEncoder = React.useCallback(async () => {
    setEncChecking(true)
    try {
      const s = await fetchEncoderStatus()
      setEncStatus(s)
      if (s.gpu) setEncoder('gpu')
      toast[s.gpu ? 'success' : 'warning'](s.gpu ? 'ตรวจพบ NVENC พร้อมใช้' : `ยังไม่ว่าง: ${s.reason}`)
    } catch (err) { toast.error(err instanceof Error ? err.message : 'ตรวจ GPU ไม่สำเร็จ') }
    finally { setEncChecking(false) }
  }, [])
  React.useEffect(() => {
    fetchEncoderStatus().then((s) => { setEncStatus(s); if (s.gpu) setEncoder('gpu') }).catch(() => setEncStatus(null))
  }, [])

  React.useEffect(() => {
    fetchFonts().then((r) => {
      if (r.families?.length) setFontFamilies((prev) => Array.from(new Set([...prev, ...r.families])))
    }).catch(() => {})
  }, [])
  React.useEffect(() => {
    const used = Array.from(new Set(texts.map((t) => t.font)))
    const key = used.join("|")
    if (used.length && key !== ensuredFontsRef.current) {
      ensuredFontsRef.current = key
      for (const fam of used) ensureFont(fam).catch(() => {})
    }
    if (!used.length) return
    const id = `gf-${used.map((f) => f.replace(/\s+/g, '_')).join(',')}`
    if (document.getElementById(id)) return
    const link = document.createElement('link')
    link.id = id
    link.rel = 'stylesheet'
    link.href = `https://fonts.googleapis.com/css2?${used
      .map((f) => `family=${f.replace(/\s+/g, '+')}:wght@400;700`)
      .join('&')}&display=swap`
    document.head.appendChild(link)
  }, [texts])

  const filteredLib = React.useMemo(() => { const q = libQuery.trim().toLowerCase(); return q ? library.filter((l) => l.name.toLowerCase().includes(q)) : library }, [library, libQuery])
  const filteredAudio = React.useMemo(() => { const q = libQuery.trim().toLowerCase(); return q ? audioLib.filter((l) => l.name.toLowerCase().includes(q)) : audioLib }, [audioLib, libQuery])

  const pushUndo = React.useCallback(() => {
    setUndoStack((s) => [...s.slice(-49), { v: clipsRef.current, o: overlaysRef.current, a: audioRef.current, t: textsRef.current, vt: vTracks, at: aTracks, tt: tTracks }])
    setRedoStack([])
  }, [vTracks, aTracks, tTracks])

  const clearSel = () => { setSelected(null); setSelectedOverlay(null); setSelectedAudio(null); setSelectedText(null) }

  const addSource = React.useCallback((s: SourceClip, atIndex?: number) => {
    const c: TimelineClip = { uid: uid(), path: s.path, url: s.url, thumb: s.thumb, name: s.name, sourceDuration: s.duration, in: 0, out: s.duration, speed: 1, volume: 1, fadeIn: 0, fadeOut: 0, crop: { ...FULL_CROP } }
    pushUndo()
    setClips((prev) => { const n = [...prev]; n.splice(atIndex ?? n.length, 0, c); return n })
    clearSel(); setSelected(c.uid)
    toast.success('เพิ่มคลิปเข้าแทร็กหลัก V1')
  }, [pushUndo])

  const addOverlay = React.useCallback((s: SourceClip, track: number, atOffset: number) => {
    const o: OverlayClip = {
      uid: uid(), track, path: s.path, url: s.url, thumb: s.thumb, name: s.name,
      sourceDuration: s.duration, offset: Math.max(0, atOffset), in: 0, out: s.duration,
      speed: 1, volume: 1, fadeIn: 0.2, fadeOut: 0.2, x: 0.5, y: 0.5, scale: 0.4,
    }
    pushUndo()
    setOverlays((prev) => [...prev, o])
    clearSel(); setSelectedOverlay(o.uid)
    toast.success(`เพิ่มเลเยอร์แทรกบน V${track + 1}`)
  }, [pushUndo])

  const addAudio = React.useCallback((s: AudioAsset, atOffset?: number, track?: number) => {
    const a: AudioClip = { uid: uid(), track: track ?? 0, path: s.path, url: getMediaUrl(s.path) ?? '', name: s.name, duration: s.duration || 5, offset: atOffset ?? playheadRef.current, in: 0, out: s.duration || 5, volume: 0.9, fadeIn: 0.5, fadeOut: 1 }
    pushUndo()
    setAudio((prev) => [...prev, a])
    clearSel(); setSelectedAudio(a.uid)
    toast.success(`เพิ่มเพลงที่ ${fmt(a.offset)} แทร็ก A${a.track + 1}`)
  }, [pushUndo])

  const addText = React.useCallback(() => {
    pushUndo()
    const track = selT?.track ?? 0
    const t = makeText(playheadRef.current, track)
    setTexts((p) => [...p, t])
    clearSel(); setSelectedText(t.uid)
    setTool('select')
    toast.success('เพิ่มข้อความ — ลากบนภาพเพื่อกำหนดตำแหน่ง')
  }, [pushUndo, selT])

  const addTrack = (kind: 'v' | 'a' | 't') => {
    if (kind === 'v') { if (vTracks >= MAX_TRACKS) { toast.warning(`แทร็กวิดีโอสูงสุด ${MAX_TRACKS}`); return } setVTracks((n) => n + 1); toast.success(`เพิ่มแทร็ก V${vTracks + 1} — ลากคลิปจากคลังมาวางเพื่อแทรก`) }
    if (kind === 'a') { if (aTracks >= MAX_TRACKS) { toast.warning(`แทร็กเสียงสูงสุด ${MAX_TRACKS}`); return } setATracks((n) => n + 1); toast.success(`เพิ่มแทร็ก A${aTracks + 1}`) }
    if (kind === 't') { if (tTracks >= MAX_TRACKS) { toast.warning(`แทร็กข้อความสูงสุด ${MAX_TRACKS}`); return } setTTracks((n) => n + 1); toast.success(`เพิ่มแทร็ก T${tTracks + 1}`) }
  }
  const removeLastTrack = (kind: 'v' | 'a' | 't') => {
    if (kind === 'v') {
      if (vTracks <= 1) return
      const last = vTracks - 1
      if (overlays.some((o) => o.track === last)) { toast.error(`แทร็ก V${vTracks} ยังไม่ว่าง — ลบคลิปก่อน`); return }
      pushUndo(); setVTracks((n) => n - 1)
    }
    if (kind === 'a') {
      if (aTracks <= 1) return
      const last = aTracks - 1
      if (audio.some((a) => a.track === last)) { toast.error(`แทร็ก A${aTracks} ยังไม่ว่าง`); return }
      pushUndo(); setATracks((n) => n - 1)
    }
    if (kind === 't') {
      if (tTracks <= 1) return
      const last = tTracks - 1
      if (texts.some((t) => t.track === last)) { toast.error(`แทร็ก T${tTracks} ยังไม่ว่าง`); return }
      pushUndo(); setTTracks((n) => n - 1)
    }
  }

  const onImportMedia = async (fileList: FileList | null) => {
    if (!fileList || !fileList.length) return
    setUploading(true)
    try {
      const res = await importMediaFiles(Array.from(fileList))
      const vids = res.imported.filter((i) => i.type === 'video' || i.type === 'image')
      const auds = res.imported.filter((i) => i.type === 'audio')
      if (vids.length) setLibrary((prev) => [...vids.map((v) => ({ id: `imp-${v.path}`, name: v.name, path: v.path, url: getMediaUrl(v.path) ?? '', thumb: getMediaUrl(v.thumbnail_path), duration: v.duration ?? 3 })), ...prev])
      if (auds.length) setAudioLib((prev) => [...auds.map((a) => ({ path: a.path, name: a.name, duration: a.duration ?? 5, size_bytes: 0, modified_at: new Date().toISOString() })), ...prev])
      const parts: string[] = []
      if (vids.length) parts.push(`${vids.length} คลิป`)
      if (auds.length) parts.push(`${auds.length} เสียง`)
      if (parts.length) toast.success(`import สำเร็จ: ${parts.join(' + ')}`)
      if (res.skipped.length) toast.warning(`ข้าม ${res.skipped.length} ไฟล์ (${res.skipped[0].reason})`)
      if (!vids.length && auds.length) setLibTab('audio')
    } catch (err) { toast.error(err instanceof Error ? err.message : 'import ไม่สำเร็จ') }
    finally { setUploading(false); if (mediaInputRef.current) mediaInputRef.current.value = '' }
  }

  const stopPreview = React.useCallback(() => {
    const el = previewAudioRef.current
    if (el) { el.pause(); el.src = ''; previewAudioRef.current = null }
    setPreviewAudioPath(null); setPreviewPlaying(false)
  }, [])
  const togglePreview = React.useCallback(async (s: AudioAsset) => {
    if (previewAudioRef.current && previewAudioPath === s.path) {
      const el = previewAudioRef.current
      if (previewPlaying) { el.pause(); setPreviewPlaying(false) }
      else { try { await el.play(); setPreviewPlaying(true) } catch { toast.error('เล่นตัวอย่างไม่ได้') } }
      return
    }
    stopPreview()
    const url = getMediaUrl(s.path)
    if (!url) { toast.error('ไม่พบ URL ของไฟล์เสียง'); return }
    const el = new Audio(url)
    el.preload = 'auto'
    el.volume = clamp(masterVolRef.current, 0, 1)
    el.onended = () => { previewAudioRef.current = null; setPreviewAudioPath(null); setPreviewPlaying(false) }
    el.onerror = () => { toast.error('เล่นตัวอย่างเสียงไม่ได้'); stopPreview() }
    previewAudioRef.current = el
    setPreviewAudioPath(s.path)
    try { await el.play(); setPreviewPlaying(true) } catch { toast.error('เบราว์เซอร์บล็อก autoplay'); stopPreview() }
  }, [previewAudioPath, previewPlaying, stopPreview])
  const deleteLibraryAudio = React.useCallback(async (s: AudioAsset) => {
    if (previewAudioPath === s.path) stopPreview()
    try { await deleteMediaFile(s.path) } catch (err) { toast.error(err instanceof Error ? err.message : 'ลบไฟล์เสียงไม่สำเร็จ'); return }
    pushUndo()
    setAudio((prev) => prev.filter((a) => a.path !== s.path))
    setAudioLib((prev) => prev.filter((x) => x.path !== s.path))
    toast.success('ลบเพลงออกจากคลังแล้ว')
  }, [previewAudioPath, pushUndo, stopPreview])
  React.useEffect(() => () => stopPreview(), [stopPreview])

  const removeSelected = React.useCallback(() => {
    if (selectedText) { pushUndo(); setTexts((p) => p.filter((t) => t.uid !== selectedText)); setSelectedText(null); return }
    if (selectedOverlay) { pushUndo(); setOverlays((p) => p.filter((o) => o.uid !== selectedOverlay)); setSelectedOverlay(null); return }
    if (selectedAudio) { pushUndo(); setAudio((p) => p.filter((a) => a.uid !== selectedAudio)); setSelectedAudio(null); return }
    if (selected) { pushUndo(); setClips((p) => p.filter((c) => c.uid !== selected)); setSelected(null) }
  }, [selected, selectedOverlay, selectedAudio, selectedText, pushUndo])

  const duplicateSelected = React.useCallback(() => {
    if (selT) { pushUndo(); setTexts((p) => [...p, { ...selT, uid: uid(), in: selT.out, out: selT.out + (selT.out - selT.in) }]); return }
    if (selO) { pushUndo(); setOverlays((p) => [...p, { ...selO, uid: uid(), offset: selO.offset + oSeg(selO) }]); return }
    if (selA) { pushUndo(); setAudio((p) => [...p, { ...selA, uid: uid(), offset: selA.offset + aDur(selA) }]); return }
    if (sel) { pushUndo(); setClips((p) => { const i = p.findIndex((c) => c.uid === sel.uid); const n = [...p]; n.splice(i + 1, 0, { ...sel, uid: uid(), crop: { ...sel.crop } }); return n }) }
  }, [sel, selO, selA, selT, pushUndo])

  const moveVideo = React.useCallback((id: string, dir: -1 | 1) => {
    pushUndo()
    setClips((p) => { const i = p.findIndex((c) => c.uid === id); const t = i + dir; if (i < 0 || t < 0 || t >= p.length) return p; const n = [...p]; const [m] = n.splice(i, 1); n.splice(t, 0, m); return n })
  }, [pushUndo])

  const splitVideoAt = React.useCallback((t: number): boolean => {
    const list = clipsRef.current; let acc = 0
    for (let i = 0; i < list.length; i++) {
      const d = segDur(list[i])
      if (t > acc + 0.04 && t < acc + d - 0.04) {
        const cut = list[i].in + (t - acc) * list[i].speed
        pushUndo()
        setClips((p) => { const n = [...p]; n.splice(i, 1, { ...list[i], out: cut }, { ...list[i], uid: uid(), in: cut, crop: { ...list[i].crop } }); return n })
        return true
      }
      acc += d
    }
    return false
  }, [pushUndo])

  
  const splitOverlayAt = React.useCallback((o: OverlayClip, t: number): boolean => {
    const local = t - o.offset
    const seg = oSeg(o)
    if (local <= 0.04 || local >= seg - 0.04) return false
    const cut = o.in + local * o.speed
    pushUndo()
    setOverlays((p) => p.flatMap((x) => x.uid === o.uid ? [
      { ...x, out: cut },
      { ...x, uid: uid(), in: cut, offset: t }
    ] : [x]))
    return true
  }, [pushUndo])

    const splitAudioAt = React.useCallback((a: AudioClip, t: number): boolean => {
    const local = t - a.offset
    if (local <= 0.04 || local >= aDur(a) - 0.04) return false
    const cut = a.in + local
    pushUndo()
    setAudio((p) => p.flatMap((x) => x.uid === a.uid ? [
      { ...x, out: cut },
      { ...x, uid: uid(), in: cut, offset: t }
    ] : [x]))
    return true
  }, [pushUndo])

  const splitAtPlayhead = React.useCallback(() => {
    if (splitVideoAt(playheadRef.current)) toast.success('แยกคลิปที่ playhead แล้ว')
    else toast.error('วาง playhead กลางคลิปก่อนแยก')
  }, [splitVideoAt])

  const rippleRange = React.useCallback(() => {
    if (!range) { toast.error('ลากเลือกช่วงบนไทม์ไลน์ก่อน (เครื่องมือ Range)'); return }
    const rs = Math.min(range.start, range.end); const re = Math.max(range.start, range.end)
    if (re - rs < 0.05) { toast.error('ช่วงสั้นเกินไป'); return }
    pushUndo()
    const newV: TimelineClip[] = []; let acc = 0
    for (const c of clipsRef.current) {
      const d = segDur(c); const s = acc; const e = acc + d; acc = e
      if (e <= rs || s >= re) { newV.push(c); continue }
      if (s < rs) newV.push({ ...c, out: c.in + (rs - s) * c.speed })
      if (e > re) newV.push({ ...c, uid: uid(), in: c.in + (re - s) * c.speed })
    }
    const removed = re - rs
    const newA: AudioClip[] = []
    for (const a of audioRef.current) {
      const s = a.offset; const e = a.offset + aDur(a)
      if (e <= rs) { newA.push(a); continue }
      if (s >= re) { newA.push({ ...a, offset: s - removed }); continue }
      if (s < rs) newA.push({ ...a, out: a.in + (rs - s) })
      if (e > re) newA.push({ ...a, uid: uid(), in: a.in + (re - s), offset: rs })
    }
    const newO: OverlayClip[] = []
    for (const o of overlaysRef.current) {
      const s = o.offset; const e = o.offset + oSeg(o)
      if (e <= rs) { newO.push(o); continue }
      if (s >= re) { newO.push({ ...o, offset: s - removed }); continue }
      if (s < rs) newO.push({ ...o, out: o.in + (rs - s) * o.speed })
      if (e > re) newO.push({ ...o, uid: uid(), in: o.in + (re - s) * o.speed, offset: rs })
    }
    const newT: TextOverlay[] = []
    for (const t of textsRef.current) {
      const s = t.in; const e = t.out
      if (e <= rs) { newT.push(t); continue }
      if (s >= re) { newT.push({ ...t, in: s - removed, out: e - removed }); continue }
      if (s < rs) newT.push({ ...t, out: rs })
      if (e > re) newT.push({ ...t, uid: uid(), in: rs, out: e - removed })
    }
    setClips(newV); setAudio(newA); setOverlays(newO); setTexts(newT); setRange(null)
    toast.success(`ตัดช่วง ${fmt(removed)} ออกและขยับชิดแล้ว`)
  }, [range, pushUndo])

  const fitMusic = React.useCallback(() => {
    const target = selA ?? audioRef.current[0]
    if (!target) { toast.error('เพิ่มเพลงก่อน'); return }
    // คำนวณความยาว V1 (video track หลัก)
    const videoDuration = clips.reduce((s, c) => s + segDur(c), 0)
    if (videoDuration <= 0) { toast.error('ไม่มีคลิปวิดีโอ'); return }
    if (videoDuration <= target.offset) { toast.error('เพลงเริ่มหลังจบวิดีโอ'); return }
    pushUndo()
    setAudio((p) => p.map((a) => a.uid === target.uid ? { ...a, out: clamp(a.in + (videoDuration - a.offset), a.in + 0.1, a.duration) } : a))
    toast.success('ตัดเพลงให้พอดีความยาววิดีโอแล้ว')
  }, [selA, pushUndo, clips])
  const loopMusic = React.useCallback(() => {
    const target = selA ?? audioRef.current[0]
    if (!target) { toast.error('เพิ่มเพลงก่อน'); return }
    pushUndo()
    const series: AudioClip[] = []; let off = target.offset; const d = aDur(target)
    if (d <= 0.05) { toast.error('เพลงสั้นเกินไป'); return }
    while (off < totalRef.current - 0.05) {
      const use = Math.min(d, totalRef.current - off)
      series.push({ ...target, uid: uid(), offset: off, in: target.in, out: target.in + use, fadeIn: off === target.offset ? target.fadeIn : 0, fadeOut: off + use >= totalRef.current - 0.05 ? target.fadeOut : 0 })
      off += use
    }
    setAudio((p) => [...p.filter((a) => a.uid !== target.uid), ...series])
    toast.success(`ลูปเพลง ${series.length} ท่อนจนจบเรื่อง`)
  }, [selA, pushUndo])

  const undo = React.useCallback(() => {
    setUndoStack((s) => { if (!s.length) return s; const prev = s[s.length - 1]; setRedoStack((r) => [...r, { v: clipsRef.current, o: overlaysRef.current, a: audioRef.current, t: textsRef.current, vt: vTracks, at: aTracks, tt: tTracks }]); setClips(prev.v); setOverlays(prev.o); setAudio(prev.a); setTexts(prev.t); setVTracks(prev.vt); setATracks(prev.at); setTTracks(prev.tt); return s.slice(0, -1) })
  }, [vTracks, aTracks, tTracks])
  const redo = React.useCallback(() => {
    setRedoStack((r) => { if (!r.length) return r; const next = r[r.length - 1]; setUndoStack((s) => [...s, { v: clipsRef.current, o: overlaysRef.current, a: audioRef.current, t: textsRef.current, vt: vTracks, at: aTracks, tt: tTracks }]); setClips(next.v); setOverlays(next.o); setAudio(next.a); setTexts(next.t); setVTracks(next.vt); setATracks(next.at); setTTracks(next.tt); return r.slice(0, -1) })
  }, [vTracks, aTracks, tTracks])

  const patchSel = (patch: Partial<TimelineClip>, withUndo = true) => { if (!selected) return; if (withUndo) pushUndo(); setClips((p) => p.map((c) => (c.uid === selected ? { ...c, ...patch } : c))) }
  const patchSelO = (patch: Partial<OverlayClip>, withUndo = true) => { if (!selectedOverlay) return; if (withUndo) pushUndo(); setOverlays((p) => p.map((o) => (o.uid === selectedOverlay ? { ...o, ...patch } : o))) }
  const patchSelA = (patch: Partial<AudioClip>, withUndo = true) => { if (!selectedAudio) return; if (withUndo) pushUndo(); setAudio((p) => p.map((a) => (a.uid === selectedAudio ? { ...a, ...patch } : a))) }
  const patchSelT = (patch: Partial<TextOverlay>, withUndo = true) => { if (!selectedText) return; if (withUndo) pushUndo(); setTexts((p) => p.map((t) => (t.uid === selectedText ? { ...t, ...patch } : t))) }
  const patchCrop = (patch: Partial<CropRect>, withUndo = false) => { if (!sel) return; if (withUndo) pushUndo(); setClips((p) => p.map((c) => (c.uid === sel.uid ? { ...c, crop: { ...c.crop, ...patch } } : c))) }

  const smoothSelectedClip = React.useCallback(async () => {
    if (!sel) return
    setSmoothingUid(sel.uid)
    try {
      const res = await interpolateVideo({ path: sel.path, multiplier: 2, encoder })
      pushUndo()
      setClips((prev) => prev.map((c) => c.uid === sel.uid ? { ...c, path: res.video_path, url: getMediaUrl(res.video_path) ?? c.url, thumb: res.thumbnail_path ? getMediaUrl(res.thumbnail_path) : c.thumb } : c))
      toast.success(`คลิปนี้ลื่นด้วย ffmpeg: ${res.fps_before}→${res.fps_after} fps`)
    } catch (err) { toast.error(err instanceof Error ? err.message : 'ทำลื่นไหลรายคลิปไม่สำเร็จ') }
    finally { setSmoothingUid(null) }
  }, [sel, encoder, pushUndo])

  const applyPreset = (targetAR: number) => {
    if (!sel || !activeDims) return
    const srcAR = activeDims.w / activeDims.h
    let w = 1; let h = 1
    if (targetAR < srcAR) w = targetAR / srcAR; else h = srcAR / targetAR
    pushUndo()
    patchCrop({ x: (1 - w) / 2, y: (1 - h) / 2, w, h })
  }

  // ---------- playback ----------
  const syncPlayback = React.useCallback((t: number, isPlaying: boolean) => {
    const list = clipsRef.current; const alist = audioRef.current; const olist = overlaysRef.current
    const musicActive = alist.some((a) => t >= a.offset && t < a.offset + aDur(a))
    const vGain = videoVolRef.current * (duckRef.current && musicActive ? 0.35 : 1)

    let acc = 0; let activeIdx = -1
    for (let i = 0; i < list.length; i++) { const d = segDur(list[i]); if (t >= acc && t < acc + d) { activeIdx = i; break } acc += d }
    if (activeIdx < 0 && list.length && t >= totalRef.current - 0.001) { activeIdx = list.length - 1; acc = totalRef.current - segDur(list[activeIdx]) }

    const cropFocus = toolRef.current === 'crop' ? selectedRef.current : null
    const focusIdx = cropFocus ? list.findIndex((c) => c.uid === cropFocus) : -1
    const showIdx = focusIdx >= 0 ? focusIdx : activeIdx
    const wantUid = showIdx >= 0 ? list[showIdx].uid : null
    if (wantUid !== previewUidRef.current) { previewUidRef.current = wantUid; setPreviewUid(wantUid) }

    if (wantUid !== activeUidRef.current) {
      const oldEl = activeUidRef.current ? videoRefs.current.get(activeUidRef.current) : null
      if (oldEl && !oldEl.paused) oldEl.pause()
      activeUidRef.current = wantUid
      wasPlayingRef.current = false
    }

    let offset = 0
    for (let i = 0; i < list.length; i++) {
      const c = list[i]; const el = videoRefs.current.get(c.uid)
      const d = segDur(c)
      if (!el) { offset += d; continue }
      const isActive = i === showIdx
      if (isActive) {
        el.style.display = 'block'; el.style.zIndex = '2'
        const local = clamp(t - offset, 0, d)
        const g = (focusIdx >= 0) ? 1 : fadeGain(d, local, c.fadeIn, c.fadeOut)
        el.style.opacity = String(g)
        el.playbackRate = c.speed
        const audible = focusIdx < 0
        el.volume = (!audible || muteRef.current) ? 0 : clamp(masterVolRef.current * c.volume * vGain * g, 0, 1)
        if (isFullCrop(c.crop)) { el.style.transform = 'none'; el.style.transformOrigin = '50% 50%' }
        else {
          el.style.transformOrigin = `${(c.crop.x + c.crop.w / 2) * 100}% ${(c.crop.y + c.crop.h / 2) * 100}%`
          el.style.transform = `scale(${1 / c.crop.w},${1 / c.crop.h})`
        }
        const target = focusIdx >= 0 ? c.in : c.in + local * c.speed
        if (Math.abs(el.currentTime - target) > 0.12) el.currentTime = target
        if (isPlaying && focusIdx < 0) {
          if (el.paused && !wasPlayingRef.current) { void el.play().catch(() => {}); wasPlayingRef.current = true }
        } else if (!el.paused) { el.pause(); wasPlayingRef.current = false }
      } else {
        if (!el.paused) el.pause()
        el.style.display = 'none'
        wasPlayingRef.current = false
      }
      offset += d
    }

    // pre-buffer คลิปถัดไปก่อนถึงรอยต่อ (กันกระตุกจาก decode ไม่ทัน)
    if (isPlaying && focusIdx < 0 && showIdx >= 0 && showIdx < list.length - 1) {
      let offCur = 0
      for (let i = 0; i < showIdx; i++) offCur += segDur(list[i])
      const remain = offCur + segDur(list[showIdx]) - t
      if (remain < 0.6) {
        const nx = list[showIdx + 1]
        const nel = videoRefs.current.get(nx.uid)
        if (nel && nel.readyState >= 1) {
          nel.playbackRate = nx.speed
          if (Math.abs(nel.currentTime - nx.in) > 0.05) nel.currentTime = nx.in
        }
      }
    }

    // overlay layers
    for (const o of olist) {
      const el = overlayRefs.current.get(o.uid)
      if (!el) continue
      const d = oSeg(o)
      const local = t - o.offset
      if (local >= 0 && local < d) {
        el.style.display = 'block'
        const g = fadeGain(d, local, o.fadeIn, o.fadeOut)
        el.style.opacity = String(g)
        el.playbackRate = o.speed
        el.volume = muteRef.current ? 0 : clamp(masterVolRef.current * o.volume * g, 0, 1)
        const target = o.in + local * o.speed
        if (Math.abs(el.currentTime - target) > 0.12) el.currentTime = target
        if (isPlaying && el.paused) void el.play().catch(() => {})
        if (!isPlaying && !el.paused) el.pause()
      } else {
        el.style.display = 'none'
        if (!el.paused) el.pause()
      }
    }

    for (const a of alist) {
      const el = audioRefs.current.get(a.uid)
      if (!el) continue
      const local = t - a.offset
      if (local >= 0 && local < aDur(a)) {
        const g = fadeGain(aDur(a), local, a.fadeIn, a.fadeOut)
        el.volume = muteRef.current ? 0 : clamp(masterVolRef.current * a.volume * g, 0, 1)
        const target = a.in + local
        const drift = target - el.currentTime
        if (!isPlaying) {
          if (!el.paused) el.pause()
          el.playbackRate = 1
          if (Math.abs(drift) > 0.05) el.currentTime = target
        } else if (el.paused) {
          el.currentTime = target
          el.playbackRate = 1
          void el.play().catch(() => {})
        } else if (Math.abs(drift) > 0.3) {
          // หลุดมากจริงเท่านั้นจึง seek (ไม่เกิน 1 ครั้ง/1s ต่อเพลง)
          const now = performance.now()
          if (now - (audioSeekAtRef.current.get(a.uid) ?? 0) > 1000) {
            audioSeekAtRef.current.set(a.uid, now)
            el.currentTime = target
          }
          el.playbackRate = 1
        } else {
          // ปล่อยเล่นความเร็วปกติเสมอ (ไม่ปรับ rate = ไม่ช้า/ไม่เพี้ยน)
          el.playbackRate = 1
        }
      } else {
        if (!el.paused) el.pause()
        el.playbackRate = 1
      }
    }
  }, [])

  React.useEffect(() => {
    if (!playing) { syncPlayback(playheadRef.current, false); return }
    lastTsRef.current = performance.now()
    const step = (ts: number) => {
      const dt = (ts - lastTsRef.current) / 1000; lastTsRef.current = ts
      let raw: number
      const actUid = activeUidRef.current
      const actEl = actUid ? videoRefs.current.get(actUid) : null
      const list = clipsRef.current
      const ai = actUid ? list.findIndex((c) => c.uid === actUid) : -1
      if (actEl && !actEl.paused && ai >= 0) {
        let off = 0; for (let i = 0; i < ai; i++) off += segDur(list[i])
        raw = off + (actEl.currentTime - list[ai].in) / list[ai].speed
      } else {
        raw = playheadRef.current + dt
      }
      let t: number
      if (raw >= totalRef.current) {
        if (loopRef.current && totalRef.current > 0) t = 0
        else { t = totalRef.current; setPlaying(false) }
      } else {
        // เดินหน้าอย่างเดียว: ไม่ถอยหลังที่รอยต่อคลิป (กันเพลงถูกดึงถอย/ช้า)
        const prev = playheadRef.current
        t = clamp(raw, prev, prev + dt * 1.6 + 0.05)
      }
      playheadRef.current = t; setPlayhead(t); syncPlayback(t, true)
      rafRef.current = requestAnimationFrame(step)
    }
    rafRef.current = requestAnimationFrame(step)
    return () => { if (rafRef.current) cancelAnimationFrame(rafRef.current) }
  }, [playing, syncPlayback])

  React.useEffect(() => { syncPlayback(playheadRef.current, playing) }, [clips, overlays, audio, mute, masterVol, videoVol, duck, playing, syncPlayback])

  const seek = React.useCallback((t: number) => { const v = clamp(t, 0, totalRef.current); playheadRef.current = v; setPlayhead(v); syncPlayback(v, playing) }, [playing, syncPlayback])
  const togglePlay = React.useCallback(() => {
    if (!clipsRef.current.length) { toast.error('เพิ่มคลิปเข้าไทม์ไลน์ก่อน'); return }
    stopPreview()
    if (!playing && playheadRef.current >= totalRef.current - 0.01) seek(0)
    setPlaying((p) => !p)
  }, [playing, seek, stopPreview])

  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
      const k = e.key.toLowerCase()
      if (e.code === 'Space') { e.preventDefault(); togglePlay() }
      else if (k === 'v') setTool('select')
      else if (k === 'b') setTool('blade')
      else if (k === 'r') setTool('range')
      else if (k === 'c') setTool('crop')
      else if (k === 't') { setTool('text'); addText() }
      else if (k === 's') splitAtPlayhead()
      else if (e.key === 'Delete' || e.key === 'Backspace') removeSelected()
      else if ((e.ctrlKey || e.metaKey) && k === 'z' && !e.shiftKey) { e.preventDefault(); undo() }
      else if ((e.ctrlKey || e.metaKey) && (k === 'y' || (k === 'z' && e.shiftKey))) { e.preventDefault(); redo() }
      else if (e.key === 'ArrowLeft') seek(playheadRef.current - 1 / fpsRef.current)
      else if (e.key === 'ArrowRight') seek(playheadRef.current + 1 / fpsRef.current)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [togglePlay, splitAtPlayhead, removeSelected, undo, redo, seek, addText])

  // ---------- pointer helpers ----------
  const tlTimeFromEvent = (e: React.PointerEvent) => {
    const sc = tlScrollRef.current
    if (!sc) return 0
    const rect = sc.getBoundingClientRect()
    return (e.clientX - rect.left + sc.scrollLeft - 8) / zoom
  }
  const laneAtPoint = (e: React.PointerEvent): { kind: 'o' | 'a' | 't'; track: number } | null => {
    const els = document.elementsFromPoint(e.clientX, e.clientY)
    for (const el of els) {
      const lane = (el as HTMLElement).getAttribute?.('data-lane')
      if (lane) {
        const [kind, tr] = lane.split(':')
        if (kind === 'o' || kind === 'a' || kind === 't') return { kind, track: Number(tr) }
      }
    }
    return null
  }

  const startTrim = (e: React.PointerEvent, kind: 'v' | 'a' | 'o' | 't', id: string, side: 'in' | 'out', curIn: number, curOut: number, max: number, curOffset = 0, speed = 1) => {
    e.stopPropagation()
    e.preventDefault()
    ;(e.target as Element).setPointerCapture(e.pointerId)
    pushUndo()
    trimRef.current = { kind, uid: id, side, startX: e.clientX, origIn: curIn, origOut: curOut, max, origOffset: curOffset, speed }
  }
  const moveTrim = (e: React.PointerEvent) => {
    const tr = trimRef.current
    if (!tr) return
    const d = (e.clientX - tr.startX) / zoom
    const step = snap ? 1 / fpsRef.current : 0.01
    const q = (v: number) => Math.round(v / step) * step
    if (tr.kind === 'v') setClips((p) => p.map((c) => c.uid !== tr.uid ? c : tr.side === 'in' ? { ...c, in: clamp(q(tr.origIn + d), 0, tr.origOut - 0.1) } : { ...c, out: clamp(q(tr.origOut + d), tr.origIn + 0.1, tr.max) }))
    else if (tr.kind === 'o') setOverlays((p) => p.map((o) => {
      if (o.uid !== tr.uid) return o
      if (tr.side === 'in') {
        const ni = clamp(q(tr.origIn + d), 0, tr.origOut - 0.1)
        return { ...o, in: ni, offset: Math.max(0, tr.origOffset + (ni - tr.origIn) / tr.speed) }
      }
      return { ...o, out: clamp(q(tr.origOut + d), tr.origIn + 0.1, tr.max) }
    }))
    else if (tr.kind === 't') setTexts((p) => p.map((t) => t.uid !== tr.uid ? t : tr.side === 'in' ? { ...t, in: clamp(q(tr.origIn + d), 0, tr.origOut - 0.1) } : { ...t, out: clamp(q(tr.origOut + d), tr.origIn + 0.1, tr.max) }))
    else setAudio((p) => p.map((a) => {
      if (a.uid !== tr.uid) return a
      if (tr.side === 'in') {
        const ni = clamp(q(tr.origIn + d), 0, tr.origOut - 0.1)
        return { ...a, in: ni, offset: Math.max(0, tr.origOffset + (ni - tr.origIn)) }
      }
      return { ...a, out: clamp(q(tr.origOut + d), tr.origIn + 0.1, tr.max) }
    }))
  }
  const endTrim = () => { trimRef.current = null }

  const startMoveAudio = (e: React.PointerEvent, a: AudioClip) => {
    if (toolRef.current === 'blade') return
    e.stopPropagation()
    ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
    pushUndo()
    moveRef.current = { uid: a.uid, startX: e.clientX, origOffset: a.offset }
    clearSel(); setSelectedAudio(a.uid)
  }
  const moveAudio = (e: React.PointerEvent) => {
    const mv = moveRef.current
    if (!mv) return
    const d = (e.clientX - mv.startX) / zoom
    const lane = laneAtPoint(e)
    setAudio((p) => p.map((a) => (a.uid === mv.uid ? { ...a, offset: Math.max(0, mv.origOffset + d), track: lane && lane.kind === 'a' ? clamp(lane.track, 0, aTracks - 1) : a.track } : a)))
  }
  const endMoveAudio = () => { moveRef.current = null }

  const startMoveOverlay = (e: React.PointerEvent, o: OverlayClip) => {
    if (toolRef.current === 'blade') return
    e.stopPropagation()
    ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
    pushUndo()
    overlayMoveRef.current = { uid: o.uid, startX: e.clientX, origOffset: o.offset, dur: oSeg(o) }
    clearSel(); setSelectedOverlay(o.uid)
  }
  const moveOverlay = (e: React.PointerEvent) => {
    const mv = overlayMoveRef.current
    if (!mv) return
    const d = (e.clientX - mv.startX) / zoom
    const lane = laneAtPoint(e)
    setOverlays((p) => p.map((o) => (o.uid === mv.uid ? { ...o, offset: Math.max(0, mv.origOffset + d), track: lane && lane.kind === 'o' ? clamp(lane.track, 1, vTracks - 1) : o.track } : o)))
  }
  const endMoveOverlay = () => { overlayMoveRef.current = null }

  const startMoveText = (e: React.PointerEvent, t: TextOverlay) => {
    e.stopPropagation()
    ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
    pushUndo()
    textMoveRef.current = { uid: t.uid, startX: e.clientX, origIn: t.in, duration: t.out - t.in }
    clearSel(); setSelectedText(t.uid)
  }
  const moveText = (e: React.PointerEvent) => {
    const mv = textMoveRef.current
    if (!mv) return
    const d = (e.clientX - mv.startX) / zoom
    const step = snap ? 1 / fpsRef.current : 0.01
    const q = (v: number) => Math.round(v / step) * step
    const maxIn = Math.max(0, totalRef.current - mv.duration)
    const newIn = clamp(q(mv.origIn + d), 0, maxIn)
    const lane = laneAtPoint(e)
    setTexts((p) => p.map((t) => t.uid === mv.uid ? { ...t, in: newIn, out: newIn + mv.duration, track: lane && lane.kind === 't' ? clamp(lane.track, 0, tTracks - 1) : t.track } : t))
  }
  const endMoveText = () => { textMoveRef.current = null }

  const onTlDown = (e: React.PointerEvent) => {
    const sc = tlScrollRef.current
    if (sc) {
      const r = sc.getBoundingClientRect()
      if (r.bottom - e.clientY <= 16 || e.clientX >= r.right - 16) return
    }
    if ((e.target as HTMLElement).closest('[data-clip]')) return
    const t = tlTimeFromEvent(e)
    if (toolRef.current === 'range') {
      pushUndo()
      rangeRef.current = { anchor: t }
      setRange({ start: t, end: t })
      ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
      return
    }
  }
  const onTlMove = (e: React.PointerEvent) => {
    if (toolRef.current === 'blade') {
      const sc = tlScrollRef.current
      if (sc) {
        const rect = sc.getBoundingClientRect()
        if (rect.bottom - e.clientY > 16 && e.clientX < rect.right - 16) setBladeX(e.clientX - rect.left + sc.scrollLeft - 8)
        else setBladeX(null)
      }
    } else setBladeX(null)
    if (trimRef.current) { moveTrim(e); return }
    if (moveRef.current) { moveAudio(e); return }
    if (overlayMoveRef.current) { moveOverlay(e); return }
    if (textMoveRef.current) { moveText(e); return }
    if (rangeRef.current) { setRange({ start: rangeRef.current.anchor, end: tlTimeFromEvent(e) }); return }
  }
  const onTlUp = () => { scrubRef.current = false; endTrim(); endMoveAudio(); endMoveOverlay(); endMoveText(); rangeRef.current = null }

  const onClipClick = (e: React.MouseEvent, kind: 'v' | 'a' | 'o', id: string) => {
    e.stopPropagation()
    if (toolRef.current === 'blade') {
      const sc = tlScrollRef.current
      if (!sc) return
      const rect = sc.getBoundingClientRect()
      const t = (e.clientX - rect.left + sc.scrollLeft - 8) / zoom
      if (kind === 'v') { 
        if (splitVideoAt(t)) toast.success('ตัดคลิปที่จุดคลิกแล้ว'); 
        else toast.error('คลิกกลางคลิปก่อนตัด') 
      } else if (kind === 'a') { 
        const a = audioRef.current.find((x) => x.uid === id)
        if (a && splitAudioAt(a, t)) toast.success('ตัดเพลงที่จุดคลิกแล้ว'); 
        else toast.error('คลิกกลางแถบเพลงก่อนตัด') 
      } else if (kind === 'o') {
        const o = overlaysRef.current.find((x) => x.uid === id)
        if (o && splitOverlayAt(o, t)) toast.success('ตัดเลเยอร์แทรกที่จุดคลิกแล้ว');
        else toast.error('คลิกกลางแถบเลเยอร์แทรกก่อนตัด')
      }
      return
    }
    if (kind === 'v') { clearSel(); setSelected(id) } 
    else if (kind === 'a') { clearSel(); setSelectedAudio(id) }
    else if (kind === 'o') { clearSel(); setSelectedOverlay(id) }
  }

  const [dragUid, setDragUid] = React.useState<string | null>(null)
  const onClipDrop = (e: React.DragEvent, targetUid: string) => {
    e.preventDefault()
    const libData = e.dataTransfer.getData('application/h3-source')
    if (libData) { try { const s = JSON.parse(libData) as SourceClip; const idx = clipsRef.current.findIndex((c) => c.uid === targetUid); addSource(s, idx < 0 ? undefined : idx) } catch {} ; return }
    const from = dragUid ?? e.dataTransfer.getData('text/h3-uid')
    if (!from || from === targetUid) return
    pushUndo()
    setClips((p) => { const fi = p.findIndex((c) => c.uid === from); const ti = p.findIndex((c) => c.uid === targetUid); if (fi < 0 || ti < 0) return p; const n = [...p]; const [m] = n.splice(fi, 1); n.splice(ti, 0, m); return n })
    setDragUid(null)
  }
  const onOverlayLaneDrop = (e: React.DragEvent, track: number) => {
    e.preventDefault(); e.stopPropagation()
    const libData = e.dataTransfer.getData('application/h3-source')
    if (!libData) return
    try {
      const s = JSON.parse(libData) as SourceClip
      const sc = tlScrollRef.current
      const rect = sc?.getBoundingClientRect()
      const t = rect ? (e.clientX - rect.left + (sc?.scrollLeft ?? 0) - 8) / zoom : playheadRef.current
      addOverlay(s, track, t)
    } catch {}
  }
  const onAudioLaneDrop = (e: React.DragEvent, track: number) => {
    e.preventDefault(); e.stopPropagation()
    const data = e.dataTransfer.getData('application/h3-audio')
    if (!data) return
    try {
      const s = JSON.parse(data) as AudioAsset
      const sc = tlScrollRef.current
      const rect = sc?.getBoundingClientRect()
      const t = rect ? (e.clientX - rect.left + (sc?.scrollLeft ?? 0) - 8) / zoom : playheadRef.current
      addAudio(s, Math.max(0, t), track)
    } catch {}
  }

  // ---------- crop overlay ----------
  const startCrop = (e: React.PointerEvent, mode: string) => {
    if (!sel || !box) return
    e.stopPropagation()
    ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
    pushUndo()
    cropRef.current = { mode, startX: e.clientX, startY: e.clientY, orig: { ...sel.crop }, bw: box.width, bh: box.height }
  }
  const moveCrop = (e: React.PointerEvent) => {
    const cr = cropRef.current
    if (!cr || !sel) return
    const dx = (e.clientX - cr.startX) / cr.bw
    const dy = (e.clientY - cr.startY) / cr.bh
    const o = cr.orig
    let { x, y, w, h } = o
    if (cr.mode === 'move') { x = clamp(o.x + dx, 0, 1 - o.w); y = clamp(o.y + dy, 0, 1 - o.h) }
    else {
      if (cr.mode.includes('w')) { const nx = clamp(o.x + dx, 0, o.x + o.w - 0.1); w = o.w + (o.x - nx); x = nx }
      if (cr.mode.includes('e')) { w = clamp(o.w + dx, 0.1, 1 - o.x) }
      if (cr.mode.includes('n')) { const ny = clamp(o.y + dy, 0, o.y + o.h - 0.1); h = o.h + (o.y - ny); y = ny }
      if (cr.mode.includes('s')) { h = clamp(o.h + dy, 0.1, 1 - o.y) }
    }
    setClips((p) => p.map((c) => (c.uid === sel.uid ? { ...c, crop: { x, y, w, h } } : c)))
  }
  const endCrop = () => { cropRef.current = null }

  // ---------- drag ตำแหน่งบนภาพ (text + overlay) ----------
  const textDragRef = React.useRef<{ uid: string; startX: number; startY: number; origX: number; origY: number } | null>(null)
  const startTextDrag = (e: React.PointerEvent, t: TextOverlay) => {
    if (!box) return
    e.stopPropagation()
    ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
    pushUndo()
    textDragRef.current = { uid: t.uid, startX: e.clientX, startY: e.clientY, origX: t.x, origY: t.y }
    clearSel(); setSelectedText(t.uid)
  }
  const moveTextDrag = (e: React.PointerEvent) => {
    const dr = textDragRef.current
    if (!dr || !box) return
    const dx = (e.clientX - dr.startX) / box.width
    const dy = (e.clientY - dr.startY) / box.height
    setTexts((p) => p.map((t) => t.uid !== dr.uid ? t : { ...t, x: clamp(dr.origX + dx, 0, 1), y: clamp(dr.origY + dy, 0, 1) }))
  }
  const endTextDrag = () => { textDragRef.current = null }

  const overlayPosRef = React.useRef<{ uid: string; startX: number; startY: number; origX: number; origY: number } | null>(null)
  const startOverlayPosDrag = (e: React.PointerEvent, o: OverlayClip) => {
    if (!box) return
    e.stopPropagation()
    ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
    pushUndo()
    overlayPosRef.current = { uid: o.uid, startX: e.clientX, startY: e.clientY, origX: o.x, origY: o.y }
    clearSel(); setSelectedOverlay(o.uid)
  }
  const moveOverlayPosDrag = (e: React.PointerEvent) => {
    const dr = overlayPosRef.current
    if (!dr || !box) return
    const dx = (e.clientX - dr.startX) / box.width
    const dy = (e.clientY - dr.startY) / box.height
    setOverlays((p) => p.map((o) => o.uid !== dr.uid ? o : { ...o, x: clamp(dr.origX + dx, 0, 1), y: clamp(dr.origY + dy, 0, 1) }))
  }
  const endOverlayPosDrag = () => { overlayPosRef.current = null }

  // ---------- scrubber / ruler / playhead ----------
  const scrubTimeFromEvent = (e: React.PointerEvent) => {
    const bar = scrubBarRef.current
    if (!bar) return 0
    const rect = bar.getBoundingClientRect()
    return clamp((e.clientX - rect.left) / rect.width, 0, 1) * totalRef.current
  }
  const onScrubDown = (e: React.PointerEvent) => { scrubbingRef.current = true; ;(e.currentTarget as Element).setPointerCapture(e.pointerId); seek(scrubTimeFromEvent(e)) }
  const onScrubMove = (e: React.PointerEvent) => { if (!scrubbingRef.current) return; seek(scrubTimeFromEvent(e)) }
  const onScrubUp = () => { scrubbingRef.current = false }

  const phDragRef = React.useRef(false)
  const phTimeFromEvent = (e: React.PointerEvent) => {
    const sc = tlScrollRef.current
    if (!sc) return 0
    const rect = sc.getBoundingClientRect()
    return clamp((e.clientX - rect.left + sc.scrollLeft - 8) / zoom, 0, totalRef.current)
  }
  const onPhDown = (e: React.PointerEvent) => { e.stopPropagation(); phDragRef.current = true; ;(e.currentTarget as Element).setPointerCapture(e.pointerId); seek(phTimeFromEvent(e)) }
  const onPhMove = (e: React.PointerEvent) => { if (!phDragRef.current) return; seek(phTimeFromEvent(e)) }
  const onPhUp = () => { phDragRef.current = false }
  const onRulerDown = (e: React.PointerEvent) => { e.stopPropagation(); scrubRef.current = true; ;(e.currentTarget as Element).setPointerCapture(e.pointerId); seek(tlTimeFromEvent(e)) }
  const onRulerMove = (e: React.PointerEvent) => { if (!scrubRef.current) return; seek(tlTimeFromEvent(e)) }
  const onRulerUp = () => { scrubRef.current = false }

  const cancelExport = React.useCallback(async () => {
    if (!exportJobId) return
    try { await cancelRender(exportJobId); toast.info('ส่งคำขอยกเลิกแล้ว') }
    catch (err) { toast.error(err instanceof Error ? err.message : 'ยกเลิกไม่สำเร็จ') }
  }, [exportJobId])

  const doExport = async () => {
    if (!clips.length || exporting) return
    setExporting(true); setPlaying(false); stopPreview()
    let activeJob: string | null = null
    try {
      const start = await renderTimeline({
        clips: clips.map((c) => ({ path: c.path, start: c.in, end: c.out, speed: c.speed, volume: mute ? 0 : c.volume, fade_in: c.fadeIn, fade_out: c.fadeOut, crop_x: c.crop.x, crop_y: c.crop.y, crop_w: c.crop.w, crop_h: c.crop.h })),
        overlays: overlays.map((o) => ({ path: o.path, offset: o.offset, start: o.in, end: o.out, speed: o.speed, volume: mute ? 0 : o.volume, fade_in: o.fadeIn, fade_out: o.fadeOut, x: o.x, y: o.y, scale: o.scale })),
        audio: audio.map((a) => ({ path: a.path, start: a.offset, trim_in: a.in, trim_out: a.out, volume: mute ? 0 : a.volume, fade_in: a.fadeIn, fade_out: a.fadeOut })),
        texts: texts.map((t) => ({ text: t.text, font: t.font, size: t.size, color: t.color, bold: t.bold, italic: t.italic, underline: t.underline, outline_w: t.outlineW, shadow: t.shadow, alpha: t.alpha, x: t.x, y: t.y, in: t.in, out: t.out, fade_in: t.fadeIn, fade_out: t.fadeOut })),
        video_volume: videoVol * (duck && audio.length ? 0.35 : 1),
        fps, crf, encoder,
        interpolate_multiplier: smoothExport ? 2 : 1,
      })
      activeJob = start.job_id
      setExportJobId(start.job_id)
      let res: RenderTimelineResponse | null = null
      for (;;) {
        await new Promise((r) => setTimeout(r, 1200))
        const st = await fetchRenderStatus(start.job_id)
        if (st.status === 'done' && st.result) { res = st.result; break }
        if (st.status === 'cancelled') { toast.warning('ยกเลิก Export แล้ว'); return }
        if (st.status === 'error') throw new Error(st.error || 'เรนเดอร์ล้มเหลว')
      }
      setExportJobId(null)
      const now = new Date().toISOString()
      await fetch('/api/history', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: `edit-${Date.now()}-${uid()}`, prompt: `[ตัดต่อ${audio.length ? '+เพลง' : ''}${texts.length ? '+ข้อความ' : ''}${overlays.length ? '+แทรก' : ''}] ${clips.length} คลิป · ${fmt(total)}`,
          negative_prompt: null, type: 'EDIT', resolution: `${fps}fps`, steps: 0, seed: -1, task_adapter: null, lora_used: null,
          status: 'DONE', progress: 100, message: 'เรนเดอร์จาก H3 CUT', error: null, created_at: now, updated_at: now,
          reference_count: 0, reference_names: [], video_path: res.video_path, thumbnail_path: res.thumbnail_path,
          output_filename: res.video_path.split('/').pop() ?? null, duration: res.duration,
        }),
      })
      setResult({ url: getMediaUrl(res.video_path) ?? '' })
      if (res.interpolated) toast.success('เรนเดอร์เสร็จ + ลื่นไหล 2x แล้ว')
      else if (res.warning) toast.warning(`เรนเดอร์เสร็จ แต่: ${res.warning}`)
      else toast.success('เรนเดอร์เสร็จ — เข้าคลังเรียบร้อย')
      void loadLibrary()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'เรนเดอร์ไม่สำเร็จ')
      if (activeJob) { try { await cancelRender(activeJob) } catch {} }
    } finally { setExporting(false); setExportJobId(null) }
  }

  const contentW = Math.max(total * zoom + 240, 800)
  const ticks = React.useMemo(() => { const every = zoom >= 50 ? 1 : zoom >= 28 ? 2 : 5; const arr: number[] = []; for (let t = 0; t <= Math.ceil(total) + every; t += every) arr.push(t); return arr }, [total, zoom])
  const rangeNorm = range ? { s: Math.min(range.start, range.end), e: Math.max(range.start, range.end) } : null

  const btn = 'inline-flex items-center justify-center gap-1.5 rounded-md border px-2.5 h-8 text-xs font-medium transition-colors disabled:opacity-40 disabled:pointer-events-none'
  const ghost = `${btn} border-[#232c3d] bg-[#151c2a] text-[#e8edf6] hover:bg-[#1d2637]`
  const amber = `${btn} border-[#ffb020] bg-[#ffb020] text-[#1a1209] hover:bg-[#ffc44d] font-semibold`
  const toolBtn = (t: Tool, icon: React.ReactNode, label: string, key: string) => (
    <button key={t} onClick={() => setTool(t)} title={`${label} (${key})`}
      className={`${btn} ${tool === t ? 'border-[#ffb020] bg-[#ffb020]/20 text-[#ffb020]' : 'border-[#232c3d] bg-[#151c2a] text-[#8b96ab] hover:text-[#e8edf6]'}`}>
      {icon}<span className="hidden xl:inline">{label}</span>
    </button>
  )
  const slider = 'ved-range w-full'
  const laneLabel = 'pointer-events-none absolute left-0 top-0 z-10 rounded-br bg-[#0a0d13]/85 px-1 font-mono text-[8px]'

  return (
    <div className="ved min-h-screen overflow-x-clip text-[#e8edf6]" style={{ background: C.bg }}>
      <style>{`
        .ved ::-webkit-scrollbar { width: 10px; height: 10px; }
        .ved ::-webkit-scrollbar-track { background: #0a0d13; }
        .ved ::-webkit-scrollbar-thumb { background: #2a3548; border-radius: 6px; border: 2px solid #0a0d13; }
        .ved ::-webkit-scrollbar-thumb:hover { background: #ffb020; }
        .ved * { scrollbar-width: thin; scrollbar-color: #2a3548 #0a0d13; }
        .ved-scroll::-webkit-scrollbar { width: 10px; height: 12px; }
        .ved-scroll::-webkit-scrollbar-track { background: #0a0d13; border-top: 1px solid #232c3d; }
        .ved-scroll::-webkit-scrollbar-thumb { background: #3a465c; border-radius: 6px; border: 3px solid #0a0d13; }
        .ved-scroll::-webkit-scrollbar-thumb:hover { background: #8b96ab; }
        .ved-range { -webkit-appearance: none; appearance: none; height: 4px; border-radius: 4px; background: #232c3d; outline: none; }
        .ved-range::-webkit-slider-thumb { -webkit-appearance: none; appearance: none; width: 14px; height: 14px; border-radius: 50%; background: #ffb020; border: 2px solid #0a0d13; box-shadow: 0 0 0 1px #ffb020; cursor: pointer; }
        .ved-range::-moz-range-thumb { width: 12px; height: 12px; border-radius: 50%; background: #ffb020; border: 2px solid #0a0d13; cursor: pointer; }
        .ved-range.cyan::-webkit-slider-thumb { background: #35e0ff; box-shadow: 0 0 0 1px #35e0ff; }
        .ved-range.magenta::-webkit-slider-thumb { background: #ff5fa2; box-shadow: 0 0 0 1px #ff5fa2; }
        .ved-range.green::-webkit-slider-thumb { background: #3ddc84; box-shadow: 0 0 0 1px #3ddc84; }
        .ved video { transition: opacity 60ms linear; }
      `}</style>

      <div className="sticky top-0 z-30 flex flex-wrap items-center gap-2 border-b border-[#232c3d] bg-[#0a0d13]/95 px-4 py-2.5 backdrop-blur">
        <div className="flex items-center gap-2 pr-2">
          <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-[#ffb020] text-[#1a1209]"><Scissors className="h-4 w-4" /></span>
          <div className="leading-tight"><div className="text-sm font-bold tracking-wide">H3 CUT</div><div className="text-[10px] text-[#8b96ab]">ตัดต่อ + หลายแทร็ก + ข้อความ</div></div>
        </div>
        <nav className="flex flex-wrap items-center gap-1 rounded-lg border border-[#232c3d] bg-[#10151f] p-1">
          {[{ href: '/', label: 'สร้างคลิป' }, { href: '/shortfilm', label: 'หนังสั้น' }, { href: '/media', label: 'คลังมีเดีย' }, { href: '/projects', label: 'โปรเจค' }, { href: '/settings', label: 'ตั้งค่า' }].map((n) => (
            <Link key={n.href} href={n.href} className="rounded-md px-2.5 py-1.5 text-[11px] font-medium text-[#8b96ab] transition-colors hover:bg-[#1d2637] hover:text-[#e8edf6]">{n.label}</Link>
          ))}
          <span className="rounded-md bg-[#ffb020]/15 px-2.5 py-1.5 text-[11px] font-semibold text-[#ffb020]">ตัดต่อ</span>
        </nav>
        <button className={ghost} onClick={undo} disabled={!undoStack.length}><Undo2 className="h-3.5 w-3.5" /></button>
        <button className={ghost} onClick={redo} disabled={!redoStack.length}><Redo2 className="h-3.5 w-3.5" /></button>
        <button className={ghost} onClick={() => setLoop((v) => !v)} style={loop ? { borderColor: C.cyan, color: C.cyan } : undefined}><Repeat className="h-3.5 w-3.5" /></button>
        <button className={ghost} onClick={() => setMute((v) => !v)} style={mute ? { borderColor: C.red, color: C.red } : undefined}>{mute ? <VolumeX className="h-3.5 w-3.5" /> : <Volume2 className="h-3.5 w-3.5" />}</button>
        <div className="ml-auto flex min-w-0 flex-nowrap items-center gap-2 overflow-x-auto">
          <label className="flex items-center gap-1.5 text-[10px] text-[#8b96ab]"><ZoomIn className="h-3.5 w-3.5" /><input type="range" min={20} max={160} value={zoom} onChange={(e) => setZoom(Number(e.target.value))} className={`${slider} w-24`} /></label>
          <select value={fps} onChange={(e) => setFps(Number(e.target.value))} className="h-8 rounded-md border border-[#232c3d] bg-[#151c2a] px-2 text-xs">{[24, 30, 60].map((f) => <option key={f} value={f}>{f} fps</option>)}</select>
          <select value={crf} onChange={(e) => setCrf(Number(e.target.value))} className="h-8 rounded-md border border-[#232c3d] bg-[#151c2a] px-2 text-xs"><option value={18}>คุณภาพสูง</option><option value={20}>สมดุล</option><option value={26}>ไฟล์เล็ก</option></select>
          <select value={encoder} onChange={(e) => setEncoder(e.target.value as 'cpu' | 'gpu')} className="h-8 rounded-md border border-[#232c3d] bg-[#151c2a] px-2 text-xs"
            title={encStatus === null ? 'กำลังตรวจสถานะ GPU…' : encStatus.gpu ? 'NVENC พร้อมใช้' : `GPU ไม่ว่าง: ${encStatus.reason}`}>
            <option value="cpu">CPU (x264 ช้า/คุณภาพสุด)</option>
            <option value="gpu" disabled={!encStatus?.gpu}>{encStatus?.gpu ? 'GPU (NVENC เร็ว)' : 'GPU (ไม่ว่าง)'}</option>
          </select>
          <button className={ghost} onClick={() => void recheckEncoder()} disabled={encChecking} title="ตรวจสถานะ NVENC ใหม่">
            {encChecking ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
          </button>
          <label className="flex items-center gap-1.5 rounded-md border border-[#232c3d] bg-[#151c2a] px-2 py-1.5 text-[10px] text-[#8b96ab]" title="แทรกเฟรมด้วย ffmpeg minterpolate (CPU) หลังรวมคลิป">
            <input type="checkbox" checked={smoothExport} onChange={(e) => setSmoothExport(e.target.checked)} className="accent-[#35e0ff]" />
            <Waves className="h-3.5 w-3.5 text-[#35e0ff]" />
            ลื่นไหล 2x
          </label>
          {exporting ? (
            <button className={`${btn} shrink-0 border-[#ff5470] bg-[#ff5470]/15 font-semibold text-[#ff5470] hover:bg-[#ff5470]/25`} onClick={() => void cancelExport()} disabled={!exportJobId}>
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              กำลังเรนเดอร์… · ยกเลิก
            </button>
          ) : (
            <button className={`${amber} shrink-0`} onClick={() => void doExport()} disabled={!clips.length}>
              <Download className="h-3.5 w-3.5" />
              Export Video
            </button>
          )}
        </div>
      </div>

      <div className="grid gap-3 p-3 lg:grid-cols-[250px_minmax(0,1fr)_280px]">
        <aside className="flex min-w-0 max-h-[calc(100vh-96px)] flex-col overflow-hidden rounded-xl border border-[#232c3d] bg-[#10151f]">
          <div className="shrink-0 border-b border-[#232c3d] p-2">
            <div className="mb-2 grid grid-cols-2 gap-1 rounded-lg border border-[#232c3d] bg-[#0a0d13] p-1">
              <button onClick={() => setLibTab('video')} className={`rounded-md py-1 text-[11px] font-semibold transition-colors ${libTab === 'video' ? 'bg-[#ffb020] text-[#1a1209]' : 'text-[#8b96ab] hover:text-[#e8edf6]'}`}>คลิป ({library.length})</button>
              <button onClick={() => setLibTab('audio')} className={`rounded-md py-1 text-[11px] font-semibold transition-colors ${libTab === 'audio' ? 'bg-[#ff5fa2] text-[#2a0d1a]' : 'text-[#8b96ab] hover:text-[#e8edf6]'}`}>เพลง ({audioLib.length})</button>
            </div>
            <button className="mb-2 inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-md border border-[#ffb020] bg-[#ffb020] px-2 text-[11px] font-semibold text-[#1a1209] transition-colors hover:bg-[#ffc44d] disabled:pointer-events-none disabled:opacity-40" onClick={() => mediaInputRef.current?.click()} disabled={uploading}>
              {uploading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <FolderInput className="h-3.5 w-3.5" />}
              Import Media
            </button>
            <input ref={mediaInputRef} type="file" multiple className="hidden" accept="audio/*,.mp3,.wav,.flac,.ogg,.m4a,.aac" onChange={(e) => void onImportMedia(e.target.files)} />
            <div className="relative">
              <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-[#8b96ab]" />
              <input value={libQuery} onChange={(e) => setLibQuery(e.target.value)} placeholder="ค้นหา..." className="h-7 w-full rounded-md border border-[#232c3d] bg-[#0a0d13] pl-6 pr-2 text-[11px] outline-none focus:border-[#ffb020]" />
            </div>
            <p className="mt-1.5 text-[9px] leading-relaxed text-[#8b96ab]">Import ได้เฉพาะเพลง/เสียง · คลิปวิดีโอใช้จากคลังมีเดีย (สร้างจากหน้าสร้างคลิป)</p>
          </div>
          <div className="min-w-0 flex-1 space-y-1 overflow-y-auto overflow-x-hidden p-2">
            {libLoading ? (
              <div className="flex items-center gap-2 px-1 py-2 text-[11px] text-[#8b96ab]"><Loader2 className="h-4 w-4 animate-spin" />กำลังโหลด...</div>
            ) : libTab === 'video' ? (
              filteredLib.length === 0 ? <p className="px-1 py-2 text-[11px] text-[#8b96ab]">ไม่พบคลิป</p> :
              filteredLib.map((s) => (
                <div key={s.id} draggable onDragStart={(e) => e.dataTransfer.setData('application/h3-source', JSON.stringify(s))} className="group flex min-w-0 items-center gap-2 rounded-lg border border-[#232c3d] bg-[#151c2a] p-1.5 transition-colors hover:border-[#ffb020]">
                  <div className="relative h-12 w-20 shrink-0 overflow-hidden rounded bg-black">
                    {s.thumb ? <img src={s.thumb} alt="" className="h-full w-full object-cover" /> : <Film className="m-auto h-5 w-5 text-[#8b96ab]" />}
                    <span className="absolute bottom-0.5 right-0.5 rounded bg-black/75 px-1 font-mono text-[8px] text-[#35e0ff]">{s.duration.toFixed(1)}s</span>
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="line-clamp-1 text-[10px] leading-tight text-[#e8edf6]" title={s.name}>{s.name}</p>
                    <p className="mt-0.5 truncate font-mono text-[8px] text-[#8b96ab]">{s.path}</p>
                  </div>
                  <button className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-[#232c3d] bg-[#0a0d13] text-[#e8edf6] transition-colors hover:border-[#ffb020] hover:text-[#ffb020]" onClick={() => addSource(s)} title="เพิ่มเข้าแทร็กหลัก V1"><Plus className="h-3.5 w-3.5" /></button>
                </div>
              ))
            ) : filteredAudio.length === 0 ? (
              <p className="px-1 py-2 text-[11px] text-[#8b96ab]">ยังไม่มีเพลง — กด Import Media ด้านบน</p>
            ) : (
              filteredAudio.map((s) => {
                const isPlayingPreview = previewAudioPath === s.path && previewPlaying
                return (
                  <div key={s.path} draggable onDragStart={(e) => e.dataTransfer.setData('application/h3-audio', JSON.stringify(s))} className="flex min-w-0 flex-col gap-1.5 rounded-lg border border-[#232c3d] bg-[#151c2a] p-2 transition-colors hover:border-[#ff5fa2]">
                    <div className="flex min-w-0 items-center gap-2">
                      <Music className="h-3.5 w-3.5 shrink-0 text-[#ff5fa2]" />
                      <span className="min-w-0 flex-1 truncate text-[10px] text-[#e8edf6]" title={s.name}>{s.name}</span>
                      <span className="shrink-0 font-mono text-[8px] text-[#ff5fa2]">{s.duration.toFixed(1)}s</span>
                    </div>
                    <div className="h-2 w-full min-w-0 rounded bg-[repeating-linear-gradient(90deg,#ff5fa2_0_2px,transparent_2px_5px)] opacity-35" />
                    <div className="flex items-center justify-end gap-1">
                      <button className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border bg-[#0a0d13] transition-colors ${isPlayingPreview ? 'border-[#35e0ff] text-[#35e0ff]' : 'border-[#232c3d] text-[#e8edf6] hover:border-[#35e0ff] hover:text-[#35e0ff]'}`} onClick={() => void togglePreview(s)} title={isPlayingPreview ? 'หยุดตัวอย่าง' : 'ฟังตัวอย่าง'}>
                        {isPlayingPreview ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
                      </button>
                      <button className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-[#ff5470]/40 bg-[#0a0d13] text-[#ff5470] transition-colors hover:bg-[#ff5470]/10" onClick={() => void deleteLibraryAudio(s)} title="ลบเพลงออกจากคลัง"><Trash2 className="h-3.5 w-3.5" /></button>
                      <button className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-[#232c3d] bg-[#0a0d13] px-2 text-[10px] text-[#e8edf6] transition-colors hover:border-[#ff5fa2] hover:text-[#ff5fa2]" onClick={() => addAudio(s)} title="เพิ่มเข้าไทม์ไลน์ที่ playhead"><Plus className="h-3 w-3" />เพิ่ม</button>
                    </div>
                  </div>
                )
              })
            )}
          </div>
        </aside>

        <main className="flex min-w-0 flex-col gap-3">
          <div className="min-w-0 overflow-hidden rounded-xl border border-[#232c3d] bg-[#10151f] p-3">
            <div ref={stageRef} className="relative mx-auto aspect-video max-h-[42vh] w-full overflow-hidden rounded-lg bg-black">
              {clips.length === 0 ? (
                <div className="flex h-full flex-col items-center justify-center gap-2 text-[#8b96ab]"><Film className="h-8 w-8" /><p className="text-xs">เพิ่มคลิปจากคลังเพื่อเริ่มตัดต่อ</p></div>
              ) : (
                <div className="absolute overflow-hidden" style={box ? { left: box.left, top: box.top, width: box.width, height: box.height } : { inset: 0 }}>
                  {clips.map((c) => (
                    <video key={c.uid} src={c.url} preload="auto" playsInline
                      onLoadedMetadata={(e) => { const v = e.currentTarget; setDims((d) => ({ ...d, [c.uid]: { w: v.videoWidth || 16, h: v.videoHeight || 9 } })) }}
                      ref={(el) => { if (el) videoRefs.current.set(c.uid, el); else videoRefs.current.delete(c.uid) }}
                      className="absolute inset-0 h-full w-full object-contain" style={{ display: 'none' }} />
                  ))}
                </div>
              )}
              {/* overlay layers บนภาพ */}
              {box && overlays.map((o) => {
                const d = dims[o.uid] ?? { w: 16, h: 9 }
                const w = box.width * o.scale
                const h = w * (d.h / d.w)
                const isSel = o.uid === selectedOverlay
                return (
                  <video key={o.uid} src={o.url} preload="auto" playsInline
                    onLoadedMetadata={(e) => { const v = e.currentTarget; setDims((dm) => ({ ...dm, [o.uid]: { w: v.videoWidth || 16, h: v.videoHeight || 9 } })) }}
                    ref={(el) => { if (el) overlayRefs.current.set(o.uid, el); else overlayRefs.current.delete(o.uid) }}
                    onPointerDown={(e) => startOverlayPosDrag(e, o)} onPointerMove={moveOverlayPosDrag} onPointerUp={endOverlayPosDrag}
                    className="absolute cursor-move object-contain"
                    style={{
                      display: 'none', left: box.left + o.x * box.width, top: box.top + o.y * box.height,
                      width: w, height: h, transform: 'translate(-50%, -50%)', zIndex: 4,
                      outline: isSel ? '2px dashed #35e0ff' : 'none', outlineOffset: 2,
                      pointerEvents: tool === 'select' ? 'auto' : 'none',
                    }} />
                )
              })}
              {tool === 'crop' && sel && box && (
                <div className="absolute" style={{ left: box.left, top: box.top, width: box.width, height: box.height }}>
                  <div className="pointer-events-none absolute inset-0 bg-black/60" style={{ clipPath: `polygon(0 0,100% 0,100% 100%,0 100%,0 ${sel.crop.y * 100}%,${sel.crop.x * 100}% ${sel.crop.y * 100}%,${sel.crop.x * 100}% ${(sel.crop.y + sel.crop.h) * 100}%,${(sel.crop.x + sel.crop.w) * 100}% ${(sel.crop.y + sel.crop.h) * 100}%,${(sel.crop.x + sel.crop.w) * 100}% ${sel.crop.y * 100}%,0 ${sel.crop.y * 100}%)` }} />
                  <div onPointerDown={(e) => startCrop(e, 'move')} onPointerMove={moveCrop} onPointerUp={endCrop}
                    className="absolute cursor-move border-2 border-[#35e0ff]"
                    style={{ left: `${sel.crop.x * 100}%`, top: `${sel.crop.y * 100}%`, width: `${sel.crop.w * 100}%`, height: `${sel.crop.h * 100}%`, boxShadow: `0 0 0 1px #0a0d13, 0 0 18px -4px ${C.cyan}` }}>
                    <div className="pointer-events-none absolute inset-0 grid grid-cols-3 grid-rows-3 opacity-40">
                      {Array.from({ length: 9 }).map((_, i) => <div key={i} className="border border-[#35e0ff]/40" />)}
                    </div>
                    {(['nw', 'ne', 'sw', 'se'] as const).map((m) => (
                      <div key={m} onPointerDown={(e) => startCrop(e, m)} onPointerMove={moveCrop} onPointerUp={endCrop}
                        className="absolute h-3.5 w-3.5 border-2 border-[#0a0d13] bg-[#35e0ff]"
                        style={{ left: m.includes('w') ? -7 : undefined, right: m.includes('e') ? -7 : undefined, top: m.includes('n') ? -7 : undefined, bottom: m.includes('s') ? -7 : undefined, cursor: m === 'nw' || m === 'se' ? 'nwse-resize' : 'nesw-resize' }} />
                    ))}
                  </div>
                </div>
              )}
              {box && texts.filter((t) => playhead >= t.in && playhead < t.out).map((t) => {
                const g = fadeGain(t.out - t.in, playhead - t.in, t.fadeIn, t.fadeOut)
                const isSel = t.uid === selectedText
                return (
                  <div key={t.uid} onPointerDown={(e) => startTextDrag(e, t)} onPointerMove={moveTextDrag} onPointerUp={endTextDrag}
                    className="absolute cursor-move select-none whitespace-pre text-center leading-tight"
                    style={{
                      left: box.left + t.x * box.width, top: box.top + t.y * box.height, transform: 'translate(-50%, -50%)',
                      fontFamily: `"${t.font}", sans-serif`, fontSize: `${t.size * (box.width / 1280)}px`, color: t.color,
                      fontWeight: t.bold ? 700 : 400, fontStyle: t.italic ? 'italic' : 'normal', textDecoration: t.underline ? 'underline' : 'none',
                      WebkitTextStroke: t.outlineW ? `${t.outlineW * (box.width / 1280)}px rgba(0,0,0,0.9)` : undefined,
                      textShadow: t.shadow ? `${t.shadow}px ${t.shadow}px ${t.shadow * 2}px rgba(0,0,0,0.8)` : undefined,
                      opacity: g * (1 - t.alpha / 255), zIndex: 5,
                      outline: isSel ? '2px dashed #35e0ff' : 'none', outlineOffset: 4,
                      pointerEvents: tool === 'select' || tool === 'text' ? 'auto' : 'none',
                    }}>
                    {t.text}
                  </div>
                )
              })}
              {audio.map((a) => (
                <audio key={a.uid} src={a.url} preload="auto" ref={(el) => { if (el) audioRefs.current.set(a.uid, el); else audioRefs.current.delete(a.uid) }} />
              ))}
              {result && (
                <div className="absolute inset-0 z-10 flex flex-col bg-black/95 p-3">
                  <div className="mb-2 flex items-center justify-between"><span className="text-xs font-semibold text-[#3ddc84]">ผลลัพธ์เรนเดอร์</span><button className={ghost} onClick={() => setResult(null)}><X className="h-3.5 w-3.5" /></button></div>
                  <video src={result.url} controls autoPlay className="min-h-0 w-full flex-1 rounded object-contain" />
                  <a href={result.url} download className={`${amber} mt-2`}><Download className="h-3.5 w-3.5" />ดาวน์โหลด</a>
                </div>
              )}
            </div>
            <div ref={scrubBarRef} className="mt-3 h-2.5 w-full cursor-pointer rounded-full bg-[#232c3d]" onPointerDown={onScrubDown} onPointerMove={onScrubMove} onPointerUp={onScrubUp} title="เลื่อนเวลา">
              <div className="relative h-full">
                {offsets.slice(1).map((t, i) => (<div key={i} className="absolute top-0 h-full w-px bg-[#3a465c]" style={{ left: `${(t / Math.max(total, 0.001)) * 100}%` }} />))}
                <div className="absolute left-0 top-0 h-full rounded-full bg-[#35e0ff]" style={{ width: `${(playhead / Math.max(total, 0.001)) * 100}%` }} />
                <div className="absolute top-1/2 h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-[#0a0d13] bg-[#35e0ff]" style={{ left: `${(playhead / Math.max(total, 0.001)) * 100}%` }} />
              </div>
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <button className={ghost} onClick={() => seek(playhead - 1 / fps)}><SkipBack className="h-3.5 w-3.5" /></button>
              <button className={`${amber} h-10 w-10 rounded-full px-0`} onClick={togglePlay}>{playing ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}</button>
              <button className={ghost} onClick={() => seek(playhead + 1 / fps)}><SkipForward className="h-3.5 w-3.5" /></button>
              <span className="ml-2 font-mono text-sm text-[#35e0ff]">{fmt(playhead)}</span>
              <span className="font-mono text-xs text-[#8b96ab]">/ {fmt(total)}</span>
              {overlays.length > 0 && <span className="rounded-full bg-[#35e0ff]/15 px-2 py-0.5 text-[10px] font-semibold text-[#35e0ff]"><Layers className="mr-1 inline h-3 w-3" />{overlays.length} แทรก</span>}
              {audio.length > 0 && <span className="rounded-full bg-[#ff5fa2]/15 px-2 py-0.5 text-[10px] font-semibold text-[#ff5fa2]"><Music className="mr-1 inline h-3 w-3" />{audio.length} เพลง</span>}
              {texts.length > 0 && <span className="rounded-full bg-[#3ddc84]/15 px-2 py-0.5 text-[10px] font-semibold text-[#3ddc84]"><Type className="mr-1 inline h-3 w-3" />{texts.length} ข้อความ</span>}
              <span className="ml-auto text-[10px] text-[#8b96ab]">V เลือก · B ใบมีด · R ช่วง · C ครอป · T ข้อความ · S แยก · Del ลบ</span>
            </div>
          </div>

          <div className="min-w-0 overflow-hidden rounded-xl border border-[#232c3d] bg-[#10151f]">
            <div className="flex flex-wrap items-center gap-1.5 border-b border-[#232c3d] px-3 py-2">
              {toolBtn('select', <MousePointer2 className="h-3.5 w-3.5" />, 'เลือก', 'V')}
              {toolBtn('blade', <Scissors className="h-3.5 w-3.5" />, 'ใบมีด', 'B')}
              {toolBtn('range', <SquareDashed className="h-3.5 w-3.5" />, 'เลือกช่วง', 'R')}
              {toolBtn('crop', <Crop className="h-3.5 w-3.5" />, 'ครอป', 'C')}
              <button onClick={() => { setTool('text'); addText() }} className={`${btn} ${tool === 'text' ? 'border-[#3ddc84] bg-[#3ddc84]/20 text-[#3ddc84]' : 'border-[#232c3d] bg-[#151c2a] text-[#8b96ab] hover:text-[#e8edf6]'}`} title="เพิ่มข้อความที่ playhead (T)">
                <Type className="h-3.5 w-3.5" /><span className="hidden xl:inline">ข้อความ</span>
              </button>
              <span className="mx-1 h-5 w-px bg-[#232c3d]" />
              <button className={ghost} onClick={splitAtPlayhead} disabled={!clips.length} title="แยกที่ playhead (S)"><Scissors className="h-3.5 w-3.5" />แยกที่เส้น</button>
              <button className={`${ghost} border-[#ff5470]/50 text-[#ff5470]`} onClick={rippleRange} disabled={!rangeNorm || rangeNorm.e - rangeNorm.s < 0.05}>
                <Trash2 className="h-3.5 w-3.5" />ตัดช่วงออก{rangeNorm && rangeNorm.e - rangeNorm.s >= 0.05 ? ` (${fmt(rangeNorm.e - rangeNorm.s)})` : ''}
              </button>
              <button className={ghost} onClick={() => setRange(null)} disabled={!range}>ล้างช่วง</button>
              <span className="mx-1 h-5 w-px bg-[#232c3d]" />
              <button className={`${ghost} border-[#35e0ff]/50 text-[#35e0ff]`} onClick={() => addTrack('v')} title="เพิ่มแทร็กวิดีโอแทรก"><Layers className="h-3.5 w-3.5" />+V</button>
              <button className={`${ghost} border-[#ff5fa2]/50 text-[#ff5fa2]`} onClick={() => addTrack('a')} title="เพิ่มแทร็กเสียง"><Music className="h-3.5 w-3.5" />+A</button>
              <button className={`${ghost} border-[#3ddc84]/50 text-[#3ddc84]`} onClick={() => addTrack('t')} title="เพิ่มแทร็กข้อความ"><Type className="h-3.5 w-3.5" />+T</button>
              <button className={ghost} onClick={() => removeLastTrack('v')} disabled={vTracks <= 1} title="ลบแทร็กวิดีโอสุดท้าย (ต้องว่าง)">−V</button>
              <button className={ghost} onClick={() => removeLastTrack('a')} disabled={aTracks <= 1} title="ลบแทร็กเสียงสุดท้าย (ต้องว่าง)">−A</button>
              <button className={ghost} onClick={() => removeLastTrack('t')} disabled={tTracks <= 1} title="ลบแทร็กข้อความสุดท้าย (ต้องว่าง)">−T</button>
              <span className="mx-1 h-5 w-px bg-[#232c3d]" />
              <button className={`${ghost} border-[#ff5fa2]/50 text-[#ff5fa2]`} onClick={fitMusic} disabled={!audio.length}><Music className="h-3.5 w-3.5" />เพลงพอดีวิดีโอ</button>
              <button className={`${ghost} border-[#ff5fa2]/50 text-[#ff5fa2]`} onClick={loopMusic} disabled={!audio.length}><Repeat className="h-3.5 w-3.5" />ลูปเพลง</button>
              <label className="ml-auto flex items-center gap-1.5 text-[10px] text-[#8b96ab]"><input type="checkbox" checked={snap} onChange={(e) => setSnap(e.target.checked)} className="accent-[#ffb020]" />snap เฟรม</label>
            </div>

            {/* ===== ไทม์ไลน์หลายแทร็ก: เลื่อนแนวนอน + แนวตั้ง ===== */}
            <div ref={tlScrollRef} className="ved-scroll w-full min-w-0 max-w-full overflow-auto p-2 max-h-[52vh]"
              style={{ cursor: tool === 'blade' ? 'crosshair' : tool === 'range' ? 'col-resize' : 'default' }}
              onPointerDown={onTlDown} onPointerMove={onTlMove} onPointerUp={onTlUp} onPointerLeave={() => setBladeX(null)}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => { const d = e.dataTransfer.getData('application/h3-source'); if (d) { try { addSource(JSON.parse(d) as SourceClip) } catch {} } }}>
              <div className="relative select-none" style={{ width: contentW, paddingLeft: 8 }}>
                <div className="sticky top-0 z-30 -mx-2 bg-[#10151f] px-2">
                  <div className="relative h-6 cursor-ew-resize border-b border-[#232c3d]" onPointerDown={onRulerDown} onPointerMove={onRulerMove} onPointerUp={onRulerUp} title="คลิก/ลากเพื่อเลื่อนเวลา">
                    {ticks.map((t) => (<div key={t} className="absolute top-0 h-full" style={{ left: t * zoom }}><div className="h-2 w-px bg-[#3a465c]" /><span className="font-mono text-[9px] text-[#8b96ab]">{t}s</span></div>))}
                  </div>
                </div>
                {rangeNorm && rangeNorm.e > rangeNorm.s && (
                  <div className="pointer-events-none absolute bottom-0 top-6 z-10 border-x border-dashed border-[#35e0ff] bg-[#35e0ff]/10" style={{ left: rangeNorm.s * zoom + 8, width: (rangeNorm.e - rangeNorm.s) * zoom }} />
                )}

                {/* V1 แทร็กหลัก */}
                <div className="relative mt-2 h-16" data-lane="v:0">
                  <span className={`${laneLabel} text-[#ffb020]`}>V1</span>
                  {clips.length === 0 && <div className="flex h-full items-center justify-center rounded-lg border border-dashed border-[#2a3548] text-[11px] text-[#8b96ab]">ลากคลิปจากคลังมาวางที่นี่</div>}
                  {clips.map((c, i) => {
                    const w = Math.max(segDur(c) * zoom, 24); const isSel = c.uid === selected
                    return (
                      <div key={c.uid} data-clip draggable={tool === 'select'} onDragStart={(e) => { if (trimRef.current) { e.preventDefault(); return } setDragUid(c.uid); e.dataTransfer.setData('text/h3-uid', c.uid) }} onDragOver={(e) => e.preventDefault()} onDrop={(e) => onClipDrop(e, c.uid)}
                        onClick={(e) => onClipClick(e, 'v', c.uid)}
                        className="absolute top-0 h-full cursor-grab overflow-hidden rounded-md border-2"
                        style={{ left: offsets[i] * zoom, width: w, borderColor: isSel ? C.amber : '#2a3548', boxShadow: isSel ? `0 0 0 1px ${C.amber}` : undefined, backgroundImage: c.thumb ? `linear-gradient(180deg,#10151fcc,#10151f99),url(${c.thumb})` : undefined, backgroundSize: 'auto 100%', backgroundRepeat: 'repeat-x', backgroundColor: '#151c2a', cursor: tool === 'blade' ? 'crosshair' : undefined }}>
                        <div className="pointer-events-none flex h-full flex-col justify-between p-1">
                          <span className="line-clamp-1 text-[9px] font-medium text-white drop-shadow">{c.name}</span>
                          <span className="font-mono text-[9px] text-[#35e0ff]">{segDur(c).toFixed(1)}s{c.speed !== 1 ? ` · ${c.speed}x` : ''}{!isFullCrop(c.crop) ? ' · crop' : ''}</span>
                        </div>
                        {c.fadeIn > 0 && <div className="pointer-events-none absolute left-0 top-0 h-full" style={{ width: c.fadeIn * zoom, background: 'linear-gradient(90deg,#000c,transparent)' }} />}
                        {c.fadeOut > 0 && <div className="pointer-events-none absolute right-0 top-0 h-full" style={{ width: c.fadeOut * zoom, background: 'linear-gradient(270deg,#000c,transparent)' }} />}
                        <div onPointerDown={(e) => startTrim(e, 'v', c.uid, 'in', c.in, c.out, c.sourceDuration)} onPointerMove={moveTrim} onPointerUp={endTrim} className="absolute left-0 top-0 z-10 flex h-full w-2.5 cursor-ew-resize items-center justify-center bg-[#ffb020]/80 hover:bg-[#ffb020]"><GripVertical className="h-3 w-3 text-[#1a1209]" /></div>
                        <div onPointerDown={(e) => startTrim(e, 'v', c.uid, 'out', c.in, c.out, c.sourceDuration)} onPointerMove={moveTrim} onPointerUp={endTrim} className="absolute right-0 top-0 z-10 flex h-full w-2.5 cursor-ew-resize items-center justify-center bg-[#ffb020]/80 hover:bg-[#ffb020]"><GripVertical className="h-3 w-3 text-[#1a1209]" /></div>
                      </div>
                    )
                  })}
                </div>

                {/* V2..Vn แทร็กแทรกซ้อนทับ */}
                {Array.from({ length: vTracks - 1 }, (_, i) => i + 1).map((tr) => (
                  <div key={`v${tr}`} data-lane={`o:${tr}`} className="relative mt-1 h-14 rounded border border-dashed border-[#232c3d]/60"
                    onDragOver={(e) => e.preventDefault()} onDrop={(e) => onOverlayLaneDrop(e, tr)}>
                    <span className={`${laneLabel} text-[#35e0ff]`}>V{tr + 1}</span>
                    {overlays.filter((o) => o.track === tr).length === 0 && (
                      <span className="pointer-events-none absolute inset-0 flex items-center justify-center text-[9px] text-[#8b96ab]/60">ลากคลิป/รูปจากคลังมาวางเพื่อแทรกซ้อนทับ</span>
                    )}
                    {overlays.filter((o) => o.track === tr).map((o) => {
                      const w = Math.max(oSeg(o) * zoom, 24); const isSel = o.uid === selectedOverlay
                      return (
                        <div key={o.uid} data-clip onPointerDown={(e) => startMoveOverlay(e, o)} onPointerMove={moveOverlay} onPointerUp={endMoveOverlay}
                          onClick={(e) => onClipClick(e, 'o', o.uid)}
                          className="absolute top-1 h-12 cursor-move overflow-hidden rounded-md border-2"
                          style={{ left: o.offset * zoom, width: w, borderColor: isSel ? C.cyan : '#35e0ff55', boxShadow: isSel ? `0 0 0 1px ${C.cyan}` : undefined, backgroundImage: o.thumb ? `linear-gradient(180deg,#10151fbb,#10151f88),url(${o.thumb})` : undefined, backgroundSize: 'auto 100%', backgroundRepeat: 'repeat-x', backgroundColor: '#12202c' }}>
                          <div className="pointer-events-none flex h-full flex-col justify-between p-1">
                            <span className="line-clamp-1 text-[9px] font-medium text-white drop-shadow">{o.name}</span>
                            <span className="font-mono text-[8px] text-[#35e0ff]">{oSeg(o).toFixed(1)}s · {Math.round(o.scale * 100)}%</span>
                          </div>
                          <div onPointerDown={(e) => startTrim(e, 'o', o.uid, 'in', o.in, o.out, o.sourceDuration, o.offset, o.speed)} onPointerMove={moveTrim} onPointerUp={endTrim} className="absolute left-0 top-0 z-10 flex h-full w-2 cursor-ew-resize items-center justify-center bg-[#35e0ff]/80 hover:bg-[#35e0ff]"><GripVertical className="h-3 w-3 text-[#062a30]" /></div>
                          <div onPointerDown={(e) => startTrim(e, 'o', o.uid, 'out', o.in, o.out, o.sourceDuration, o.offset, o.speed)} onPointerMove={moveTrim} onPointerUp={endTrim} className="absolute right-0 top-0 z-10 flex h-full w-2 cursor-ew-resize items-center justify-center bg-[#35e0ff]/80 hover:bg-[#35e0ff]"><GripVertical className="h-3 w-3 text-[#062a30]" /></div>
                        </div>
                      )
                    })}
                  </div>
                ))}

                {/* T1..Tn แทร็กข้อความ */}
                {Array.from({ length: tTracks }, (_, tr) => (
                  <div key={`t${tr}`} data-lane={`t:${tr}`} className="relative mt-1 h-7">
                    <span className={`${laneLabel} text-[#3ddc84]`}>T{tr + 1}</span>
                    {texts.filter((t) => t.track === tr).map((t) => {
                      const w = Math.max((t.out - t.in) * zoom, 24); const isSel = t.uid === selectedText
                      return (
                        <div key={t.uid} data-clip onPointerDown={(e) => startMoveText(e, t)} onPointerMove={moveText} onPointerUp={endMoveText}
                          onClick={(e) => { e.stopPropagation(); clearSel(); setSelectedText(t.uid) }}
                          className="absolute top-1 h-5 cursor-move overflow-hidden rounded border-2"
                          style={{ left: t.in * zoom, width: w, borderColor: isSel ? '#3ddc84' : '#3ddc8455', background: 'linear-gradient(180deg,#3ddc8433,#3ddc8414)' }}>
                          <span className="line-clamp-1 px-2.5 text-[8px] text-[#c8ffe0]">{t.text}</span>
                          {t.fadeIn > 0 && <div className="pointer-events-none absolute left-0 top-0 h-full" style={{ width: t.fadeIn * zoom, background: 'linear-gradient(90deg,#000a,transparent)' }} />}
                          {t.fadeOut > 0 && <div className="pointer-events-none absolute right-0 top-0 h-full" style={{ width: t.fadeOut * zoom, background: 'linear-gradient(270deg,#000a,transparent)' }} />}
                          <div onPointerDown={(e) => startTrim(e, 't', t.uid, 'in', t.in, t.out, totalRef.current)} onPointerMove={moveTrim} onPointerUp={endTrim}
                            title="ลากเพื่อปรับจุดเริ่มข้อความ"
                            className="absolute left-0 top-0 z-10 flex h-full w-2 cursor-ew-resize items-center justify-center bg-[#3ddc84]/80 hover:bg-[#3ddc84]">
                            <GripVertical className="h-3 w-3 text-[#0a2a18]" />
                          </div>
                          <div onPointerDown={(e) => startTrim(e, 't', t.uid, 'out', t.in, t.out, totalRef.current)} onPointerMove={moveTrim} onPointerUp={endTrim}
                            title="ลากเพื่อย่อ/ยืดความยาวข้อความ"
                            className="absolute right-0 top-0 z-10 flex h-full w-2 cursor-ew-resize items-center justify-center bg-[#3ddc84]/80 hover:bg-[#3ddc84]">
                            <GripVertical className="h-3 w-3 text-[#0a2a18]" />
                          </div>
                        </div>
                      )
                    })}
                  </div>
                ))}

                {/* A1..An แทร็กเสียง */}
                {Array.from({ length: aTracks }, (_, tr) => (
                  <div key={`a${tr}`} data-lane={`a:${tr}`} className="relative mt-1 h-10"
                    onDragOver={(e) => e.preventDefault()} onDrop={(e) => onAudioLaneDrop(e, tr)}>
                    <span className={`${laneLabel} text-[#ff5fa2]`}>A{tr + 1}</span>
                    {audio.filter((a) => a.track === tr).map((a) => {
                      const w = Math.max(aDur(a) * zoom, 24); const isSel = a.uid === selectedAudio
                      return (
                        <div key={a.uid} data-clip onPointerDown={(e) => startMoveAudio(e, a)} onPointerMove={moveAudio} onPointerUp={endMoveAudio}
                          onClick={(e) => onClipClick(e, 'a', a.uid)}
                          className="absolute top-2 h-8 cursor-move overflow-hidden rounded-md border-2"
                          style={{ left: a.offset * zoom, width: w, borderColor: isSel ? C.magenta : '#ff5fa255', boxShadow: isSel ? `0 0 0 1px ${C.magenta}` : undefined, background: 'linear-gradient(180deg,#ff5fa22e,#ff5fa214),repeating-linear-gradient(90deg,#ff5fa266 0 2px,transparent 2px 6px)', cursor: tool === 'blade' ? 'crosshair' : undefined }}>
                          <div className="pointer-events-none flex h-full items-center gap-1 px-2">
                            <Music className="h-3 w-3 shrink-0 text-[#ff5fa2]" />
                            <span className="line-clamp-1 text-[9px] font-medium text-[#ffd7e8]">{a.name}</span>
                            <span className="ml-auto font-mono text-[8px] text-[#ff5fa2]">{aDur(a).toFixed(1)}s</span>
                          </div>
                          {a.fadeIn > 0 && <div className="pointer-events-none absolute left-0 top-0 h-full" style={{ width: a.fadeIn * zoom, background: 'linear-gradient(90deg,#000a,transparent)' }} />}
                          {a.fadeOut > 0 && <div className="pointer-events-none absolute right-0 top-0 h-full" style={{ width: a.fadeOut * zoom, background: 'linear-gradient(270deg,#000a,transparent)' }} />}
                          <div onPointerDown={(e) => startTrim(e, 'a', a.uid, 'in', a.in, a.out, a.duration, a.offset, 1)} onPointerMove={moveTrim} onPointerUp={endTrim} className="absolute left-0 top-0 z-10 flex h-full w-2.5 cursor-ew-resize items-center justify-center bg-[#ff5fa2]/80 hover:bg-[#ff5fa2]"><GripVertical className="h-3 w-3 text-[#2a0d1a]" /></div>
                          <div onPointerDown={(e) => startTrim(e, 'a', a.uid, 'out', a.in, a.out, a.duration, a.offset, 1)} onPointerMove={moveTrim} onPointerUp={endTrim} className="absolute right-0 top-0 z-10 flex h-full w-2.5 cursor-ew-resize items-center justify-center bg-[#ff5fa2]/80 hover:bg-[#ff5fa2]"><GripVertical className="h-3 w-3 text-[#2a0d1a]" /></div>
                        </div>
                      )
                    })}
                  </div>
                ))}

                {tool === 'blade' && bladeX !== null && (
                  <div className="pointer-events-none absolute top-0 z-20 h-full" style={{ left: bladeX }}>
                    <div className="h-full w-px border-l border-dashed border-[#ffb020]" />
                    <Scissors className="absolute -left-1.5 top-6 h-3 w-3 text-[#ffb020]" />
                  </div>
                )}
                <div className="pointer-events-none absolute top-0 z-20 h-full" style={{ left: playhead * zoom + 8 }}>
                  <div className="h-full w-0.5 bg-[#35e0ff]" style={{ boxShadow: `0 0 8px ${C.cyan}` }} />
                  <div onPointerDown={onPhDown} onPointerMove={onPhMove} onPointerUp={onPhUp}
                    className="pointer-events-auto absolute -left-[8px] top-0 flex h-5 w-5 cursor-ew-resize items-center justify-center" title="ลากเพื่อเลื่อนเวลา">
                    <div className="h-0 w-0 border-l-[6px] border-r-[6px] border-t-[8px] border-l-transparent border-r-transparent border-t-[#35e0ff]" />
                  </div>
                </div>
              </div>
            </div>
          </div>
        </main>

        <aside className="ved-scroll grid min-w-0 max-h-[70vh] content-start gap-3 overflow-y-auto overflow-x-hidden rounded-xl border border-[#232c3d] bg-[#10151f] p-3 lg:max-h-[calc(100vh-120px)]">
          <div className="text-xs font-semibold text-[#ffb020]">Inspector</div>
          {selO ? (
            <>
              <p className="flex items-center gap-1.5 text-[11px] font-medium text-[#bfefff]"><Layers className="h-3 w-3 text-[#35e0ff]" />เลเยอร์แทรก V{selO.track + 1}</p>
              <p className="line-clamp-1 text-[10px] text-[#8b96ab]" title={selO.name}>{selO.name}</p>
              <div className="grid gap-1"><label className="flex justify-between text-[10px] text-[#8b96ab]"><span>เริ่มที่ (s)</span><span className="font-mono text-[#35e0ff]">{selO.offset.toFixed(1)}</span></label>
                <input type="range" min={0} max={Math.max(total, 1)} step={0.1} value={selO.offset} className={`${slider} cyan`} onChange={(e) => patchSelO({ offset: Number(e.target.value) }, false)} onPointerUp={() => pushUndo()} /></div>
              <div className="grid gap-1"><label className="flex justify-between text-[10px] text-[#8b96ab]"><span>ขนาดบนภาพ</span><span className="font-mono text-[#35e0ff]">{Math.round(selO.scale * 100)}%</span></label>
                <input type="range" min={0.05} max={1.5} step={0.05} value={selO.scale} className={`${slider} cyan`} onChange={(e) => patchSelO({ scale: Number(e.target.value) }, false)} onPointerUp={() => pushUndo()} /></div>
              <div className="grid gap-1"><label className="flex justify-between text-[10px] text-[#8b96ab]"><span>ความเร็ว</span><span className="font-mono text-[#35e0ff]">{selO.speed.toFixed(2)}x</span></label>
                <input type="range" min={0.5} max={2} step={0.05} value={selO.speed} className={`${slider} cyan`} onChange={(e) => patchSelO({ speed: Number(e.target.value) }, false)} onPointerUp={() => pushUndo()} /></div>
              <div className="grid gap-1"><label className="flex justify-between text-[10px] text-[#8b96ab]"><span>เสียงเลเยอร์</span><span className="font-mono">{Math.round(selO.volume * 100)}%</span></label>
                <input type="range" min={0} max={1} step={0.05} value={selO.volume} className={`${slider} cyan`} onChange={(e) => patchSelO({ volume: Number(e.target.value) }, false)} onPointerUp={() => pushUndo()} /></div>
              <div className="grid grid-cols-2 gap-2">
                <label className="grid gap-1 text-[10px] text-[#8b96ab]">Fade เข้า<input type="number" step={0.1} min={0} max={3} value={selO.fadeIn} onChange={(e) => patchSelO({ fadeIn: clamp(Number(e.target.value), 0, 3) })} className="h-8 rounded-md border border-[#232c3d] bg-[#0a0d13] px-2 font-mono text-xs outline-none focus:border-[#35e0ff]" /></label>
                <label className="grid gap-1 text-[10px] text-[#8b96ab]">Fade ออก<input type="number" step={0.1} min={0} max={3} value={selO.fadeOut} onChange={(e) => patchSelO({ fadeOut: clamp(Number(e.target.value), 0, 3) })} className="h-8 rounded-md border border-[#232c3d] bg-[#0a0d13] px-2 font-mono text-xs outline-none focus:border-[#35e0ff]" /></label>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <label className="grid gap-1 text-[10px] text-[#8b96ab]">In (s)<input type="number" step={0.1} min={0} value={Number(selO.in.toFixed(2))} onChange={(e) => patchSelO({ in: clamp(Number(e.target.value), 0, selO.out - 0.1) })} className="h-8 rounded-md border border-[#232c3d] bg-[#0a0d13] px-2 font-mono text-xs outline-none focus:border-[#35e0ff]" /></label>
                <label className="grid gap-1 text-[10px] text-[#8b96ab]">Out (s)<input type="number" step={0.1} min={0} value={Number(selO.out.toFixed(2))} onChange={(e) => patchSelO({ out: clamp(Number(e.target.value), selO.in + 0.1, selO.sourceDuration) })} className="h-8 rounded-md border border-[#232c3d] bg-[#0a0d13] px-2 font-mono text-xs outline-none focus:border-[#35e0ff]" /></label>
              </div>
              <div className="grid grid-cols-3 gap-2">
                <button className={ghost} onClick={() => patchSelO({ x: 0.5, y: 0.5 })}>กลางภาพ</button>
                <button className={ghost} onClick={duplicateSelected}><Copy className="h-3 w-3" />ซ้ำ</button>
                <button className={`${ghost} border-[#ff5470]/50 text-[#ff5470]`} onClick={removeSelected}><Trash2 className="h-3 w-3" />ลบ</button>
              </div>
              <p className="text-[9px] leading-relaxed text-[#8b96ab]">ลากเลเยอร์บนภาพเพื่อย้ายตำแหน่ง · ลากแถบในไทม์ไลน์ขึ้น/ลงเพื่อเปลี่ยนแทร็ก</p>
            </>
          ) : selT ? (
            <>
              <p className="flex items-center gap-1.5 text-[11px] font-medium text-[#c8ffe0]"><Type className="h-3 w-3 text-[#3ddc84]" />ข้อความ T{selT.track + 1}</p>
              <textarea value={selT.text} onChange={(e) => patchSelT({ text: e.target.value }, false)} onBlur={() => pushUndo()} rows={3}
                className="w-full min-h-[78px] resize-y rounded-md border border-[#232c3d] bg-[#0a0d13] p-2 text-xs leading-relaxed outline-none focus:border-[#3ddc84]" placeholder="พิมพ์ข้อความ..." />
              <div className="grid gap-1">
                <label className="text-[10px] text-[#8b96ab]">ฟอนต์</label>
                <select value={selT.font} onChange={(e) => patchSelT({ font: e.target.value })} className="h-8 rounded-md border border-[#232c3d] bg-[#151c2a] px-2 text-xs">
                  {fontFamilies.map((f) => <option key={f} value={f}>{f}</option>)}
                </select>
              </div>
              <div className="grid gap-1"><label className="flex justify-between text-[10px] text-[#8b96ab]"><span>ขนาด</span><span className="font-mono text-[#3ddc84]">{selT.size}px</span></label>
                <input type="range" min={16} max={200} step={2} value={selT.size} className={`${slider} green`} onChange={(e) => patchSelT({ size: Number(e.target.value) }, false)} onPointerUp={() => pushUndo()} /></div>
              <div className="grid grid-cols-2 gap-2">
                <label className="grid gap-1 text-[10px] text-[#8b96ab]">สีตัวอักษร
                  <input type="color" value={selT.color} onChange={(e) => patchSelT({ color: e.target.value })} className="h-8 w-full cursor-pointer rounded-md border border-[#232c3d] bg-[#0a0d13]" /></label>
                <label className="grid gap-1 text-[10px] text-[#8b96ab]">ความโปร่ง
                  <input type="range" min={0} max={255} step={5} value={selT.alpha} className={`${slider} green`} onChange={(e) => patchSelT({ alpha: Number(e.target.value) }, false)} onPointerUp={() => pushUndo()} /></label>
              </div>
              <div className="grid grid-cols-3 gap-1.5">
                <button className={`${ghost} ${selT.bold ? 'border-[#3ddc84] text-[#3ddc84]' : ''}`} onClick={() => patchSelT({ bold: !selT.bold })}><b>B</b></button>
                <button className={`${ghost} ${selT.italic ? 'border-[#3ddc84] text-[#3ddc84]' : ''}`} onClick={() => patchSelT({ italic: !selT.italic })}><i>I</i></button>
                <button className={`${ghost} ${selT.underline ? 'border-[#3ddc84] text-[#3ddc84]' : ''}`} onClick={() => patchSelT({ underline: !selT.underline })}><u>U</u></button>
              </div>
              <div className="grid gap-1"><label className="flex justify-between text-[10px] text-[#8b96ab]"><span>ความหนาขอบ</span><span className="font-mono">{selT.outlineW}</span></label>
                <input type="range" min={0} max={8} step={1} value={selT.outlineW} className={`${slider} green`} onChange={(e) => patchSelT({ outlineW: Number(e.target.value) }, false)} onPointerUp={() => pushUndo()} /></div>
              <div className="grid gap-1"><label className="flex justify-between text-[10px] text-[#8b96ab]"><span>เงา</span><span className="font-mono">{selT.shadow}</span></label>
                <input type="range" min={0} max={12} step={1} value={selT.shadow} className={`${slider} green`} onChange={(e) => patchSelT({ shadow: Number(e.target.value) }, false)} onPointerUp={() => pushUndo()} /></div>
              <div className="grid grid-cols-2 gap-2">
                <label className="grid gap-1 text-[10px] text-[#8b96ab]">เข้า (s)<input type="number" step={0.1} min={0} value={Number(selT.in.toFixed(2))} onChange={(e) => patchSelT({ in: clamp(Number(e.target.value), 0, selT.out - 0.1) })} className="h-8 rounded-md border border-[#232c3d] bg-[#0a0d13] px-2 font-mono text-xs outline-none focus:border-[#3ddc84]" /></label>
                <label className="grid gap-1 text-[10px] text-[#8b96ab]">ออก (s)<input type="number" step={0.1} min={0} value={Number(selT.out.toFixed(2))} onChange={(e) => patchSelT({ out: clamp(Number(e.target.value), selT.in + 0.1, Math.max(total, selT.in + 0.1)) })} className="h-8 rounded-md border border-[#232c3d] bg-[#0a0d13] px-2 font-mono text-xs outline-none focus:border-[#3ddc84]" /></label>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <label className="grid gap-1 text-[10px] text-[#8b96ab]">Fade เข้า<input type="number" step={0.1} min={0} max={5} value={selT.fadeIn} onChange={(e) => patchSelT({ fadeIn: clamp(Number(e.target.value), 0, 5) })} className="h-8 rounded-md border border-[#232c3d] bg-[#0a0d13] px-2 font-mono text-xs outline-none focus:border-[#3ddc84]" /></label>
                <label className="grid gap-1 text-[10px] text-[#8b96ab]">Fade ออก<input type="number" step={0.1} min={0} max={5} value={selT.fadeOut} onChange={(e) => patchSelT({ fadeOut: clamp(Number(e.target.value), 0, 5) })} className="h-8 rounded-md border border-[#232c3d] bg-[#0a0d13] px-2 font-mono text-xs outline-none focus:border-[#3ddc84]" /></label>
              </div>
              <div className="grid grid-cols-3 gap-2">
                <button className={ghost} onClick={() => patchSelT({ x: 0.5, y: 0.5 })}>วางกลาง</button>
                <button className={ghost} onClick={duplicateSelected}><Copy className="h-3 w-3" />ซ้ำ</button>
                <button className={`${ghost} border-[#ff5470]/50 text-[#ff5470]`} onClick={removeSelected}><Trash2 className="h-3 w-3" />ลบ</button>
              </div>
              <p className="text-[9px] leading-relaxed text-[#8b96ab]">ลากกล่องข้อความบนภาพเพื่อย้ายตำแหน่ง · ลากแถบขึ้น/ลงเพื่อเปลี่ยนแทร็ก</p>
            </>
          ) : selA ? (
            <>
              <p className="line-clamp-2 text-[11px] text-[#ffd7e8]"><Music className="mr-1 inline h-3 w-3 text-[#ff5fa2]" />{selA.name} · A{selA.track + 1}</p>
              <div className="grid gap-1"><label className="flex justify-between text-[10px] text-[#8b96ab]"><span>ตำแหน่งเริ่ม (s)</span><span className="font-mono text-[#ff5fa2]">{selA.offset.toFixed(1)}</span></label>
                <input type="range" min={0} max={Math.max(total, 1)} step={0.1} value={selA.offset} className={`${slider} magenta`} onChange={(e) => patchSelA({ offset: Number(e.target.value) }, false)} onPointerUp={() => pushUndo()} /></div>
              <div className="grid gap-1"><label className="flex justify-between text-[10px] text-[#8b96ab]"><span>เสียงเพลง</span><span className="font-mono text-[#ff5fa2]">{Math.round(selA.volume * 100)}%</span></label>
                <input type="range" min={0} max={1.5} step={0.05} value={selA.volume} className={`${slider} magenta`} onChange={(e) => patchSelA({ volume: Number(e.target.value) }, false)} onPointerUp={() => pushUndo()} /></div>
              <div className="grid gap-1"><label className="flex justify-between text-[10px] text-[#8b96ab]"><span>Fade เข้า</span><span className="font-mono">{selA.fadeIn.toFixed(1)}s</span></label>
                <input type="range" min={0} max={5} step={0.1} value={selA.fadeIn} className={`${slider} magenta`} onChange={(e) => patchSelA({ fadeIn: Number(e.target.value) }, false)} onPointerUp={() => pushUndo()} /></div>
              <div className="grid gap-1"><label className="flex justify-between text-[10px] text-[#8b96ab]"><span>Fade ออก</span><span className="font-mono">{selA.fadeOut.toFixed(1)}s</span></label>
                <input type="range" min={0} max={5} step={0.1} value={selA.fadeOut} className={`${slider} magenta`} onChange={(e) => patchSelA({ fadeOut: Number(e.target.value) }, false)} onPointerUp={() => pushUndo()} /></div>
              <div className="grid grid-cols-2 gap-2">
                <label className="grid gap-1 text-[10px] text-[#8b96ab]">Trim เข้า (s)<input type="number" step={0.1} min={0} value={Number(selA.in.toFixed(2))} onChange={(e) => patchSelA({ in: clamp(Number(e.target.value), 0, selA.out - 0.1) })} className="h-8 rounded-md border border-[#232c3d] bg-[#0a0d13] px-2 font-mono text-xs outline-none focus:border-[#ff5fa2]" /></label>
                <label className="grid gap-1 text-[10px] text-[#8b96ab]">Trim ออก (s)<input type="number" step={0.1} min={0} value={Number(selA.out.toFixed(2))} onChange={(e) => patchSelA({ out: clamp(Number(e.target.value), selA.in + 0.1, selA.duration) })} className="h-8 rounded-md border border-[#232c3d] bg-[#0a0d13] px-2 font-mono text-xs outline-none focus:border-[#ff5fa2]" /></label>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <button className={`${ghost} border-[#ff5fa2]/50 text-[#ff5fa2]`} onClick={fitMusic}>พอดีวิดีโอ</button>
                <button className={`${ghost} border-[#ff5fa2]/50 text-[#ff5fa2]`} onClick={loopMusic}>ลูปจนจบ</button>
                <button className={ghost} onClick={duplicateSelected}><Copy className="h-3 w-3" />ซ้ำ</button>
                <button className={`${ghost} border-[#ff5470]/50 text-[#ff5470]`} onClick={removeSelected}><Trash2 className="h-3 w-3" />ลบ</button>
              </div>
            </>
          ) : sel ? (
            <>
              <p className="line-clamp-2 text-[11px]">{sel.name}</p>
              <div className="grid gap-1"><label className="flex justify-between text-[10px] text-[#8b96ab]"><span>ความเร็ว</span><span className="font-mono text-[#35e0ff]">{sel.speed.toFixed(2)}x</span></label>
                <input type="range" min={0.5} max={2} step={0.05} value={sel.speed} className={slider} onChange={(e) => patchSel({ speed: Number(e.target.value) }, false)} onPointerUp={() => pushUndo()} /></div>
              <div className="grid gap-1"><label className="flex justify-between text-[10px] text-[#8b96ab]"><span>เสียงคลิป</span><span className="font-mono text-[#ff5fa2]">{Math.round(sel.volume * 100)}%</span></label>
                <input type="range" min={0} max={1} step={0.05} value={sel.volume} className={slider} onChange={(e) => patchSel({ volume: Number(e.target.value) }, false)} onPointerUp={() => pushUndo()} /></div>
              <div className="grid gap-1"><label className="flex justify-between text-[10px] text-[#8b96ab]"><span>Fade เข้า</span><span className="font-mono">{sel.fadeIn.toFixed(1)}s</span></label>
                <input type="range" min={0} max={2} step={0.1} value={sel.fadeIn} className={slider} onChange={(e) => patchSel({ fadeIn: Number(e.target.value) }, false)} onPointerUp={() => pushUndo()} /></div>
              <div className="grid gap-1"><label className="flex justify-between text-[10px] text-[#8b96ab]"><span>Fade ออก</span><span className="font-mono">{sel.fadeOut.toFixed(1)}s</span></label>
                <input type="range" min={0} max={2} step={0.1} value={sel.fadeOut} className={slider} onChange={(e) => patchSel({ fadeOut: Number(e.target.value) }, false)} onPointerUp={() => pushUndo()} /></div>
              <div className="grid grid-cols-2 gap-2">
                <label className="grid gap-1 text-[10px] text-[#8b96ab]">In (s)<input type="number" step={0.1} min={0} value={Number(sel.in.toFixed(2))} onChange={(e) => patchSel({ in: clamp(Number(e.target.value), 0, sel.out - 0.1) })} className="h-8 rounded-md border border-[#232c3d] bg-[#0a0d13] px-2 font-mono text-xs outline-none focus:border-[#ffb020]" /></label>
                <label className="grid gap-1 text-[10px] text-[#8b96ab]">Out (s)<input type="number" step={0.1} min={0} value={Number(sel.out.toFixed(2))} onChange={(e) => patchSel({ out: clamp(Number(e.target.value), sel.in + 0.1, sel.sourceDuration) })} className="h-8 rounded-md border border-[#232c3d] bg-[#0a0d13] px-2 font-mono text-xs outline-none focus:border-[#ffb020]" /></label>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <button className={ghost} onClick={() => moveVideo(sel.uid, -1)}>◀ ซ้าย</button>
                <button className={ghost} onClick={() => moveVideo(sel.uid, 1)}>ขวา ▶</button>
                <button className={ghost} onClick={duplicateSelected}><Copy className="h-3 w-3" />ซ้ำ</button>
                <button className={`${ghost} border-[#ff5470]/50 text-[#ff5470]`} onClick={removeSelected}><Trash2 className="h-3 w-3" />ลบ</button>
              </div>
              <div className="mt-1 border-t border-[#232c3d] pt-3 text-xs font-semibold text-[#35e0ff]">Crop / Framing</div>
              <div className="grid grid-cols-3 gap-1.5">
                <button className={ghost} onClick={() => applyPreset(16 / 9)}>16:9</button>
                <button className={ghost} onClick={() => applyPreset(9 / 16)}>9:16</button>
                <button className={ghost} onClick={() => applyPreset(1)}>1:1</button>
              </div>
              {(['x', 'y', 'w', 'h'] as const).map((k) => {
                const label = k === 'x' ? 'ซ้าย' : k === 'y' ? 'บน' : k === 'w' ? 'กว้าง' : 'สูง'
                const val = sel.crop[k]
                return (
                  <div key={k} className="grid gap-1">
                    <label className="flex justify-between text-[10px] text-[#8b96ab]"><span>{label}</span><span className="font-mono text-[#35e0ff]">{Math.round(val * 100)}%</span></label>
                    <input type="range" min={0} max={1} step={0.01} value={val} className={`${slider} cyan`}
                      onChange={(e) => {
                        const v = Number(e.target.value); const c = sel.crop
                        if (k === 'x') patchCrop({ x: clamp(v, 0, c.x + c.w - 0.1), w: c.x + c.w - clamp(v, 0, c.x + c.w - 0.1) })
                        else if (k === 'y') patchCrop({ y: clamp(v, 0, c.y + c.h - 0.1), h: c.y + c.h - clamp(v, 0, c.y + c.h - 0.1) })
                        else if (k === 'w') patchCrop({ w: clamp(v, 0.1, 1 - c.x) })
                        else patchCrop({ h: clamp(v, 0.1, 1 - c.y) })
                      }}
                      onPointerUp={() => pushUndo()} />
                  </div>
                )
              })}
              <div className="grid grid-cols-2 gap-2">
                <button className={ghost} onClick={() => { pushUndo(); patchCrop({ ...FULL_CROP }) }}>รีเซ็ตครอป</button>
                <button className={`${ghost} border-[#35e0ff]/50 text-[#35e0ff]`} onClick={() => setTool('crop')}><Crop className="h-3 w-3" />ลากกรอบบนภาพ</button>
              </div>
              <button className={`${ghost} w-full border-[#35e0ff]/50 text-[#35e0ff]`} onClick={() => void smoothSelectedClip()} disabled={smoothingUid === sel.uid} title="แทรกเฟรมให้คลิปนี้ลื่นขึ้น แล้วแทนที่คลิปเดิม">
                {smoothingUid === sel.uid ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <Waves className="mr-1.5 h-3.5 w-3.5" />}
                ลื่นไหล 2x คลิปนี้
              </button>
            </>
          ) : (
            <p className="text-[11px] leading-relaxed text-[#8b96ab]">เลือกคลิป เลเยอร์แทรก แถบเพลง หรือข้อความเพื่อปรับค่า · ปุ่ม +V/+A/+T เพิ่มแทร็ก · ลากแถบขึ้น/ลงเพื่อ ย้ายแทร็ก · ไทม์ไลน์เลื่อนบน-ล่างได้เมื่อแทร็กเยอะ</p>
          )}

          <div className="mt-1 border-t border-[#232c3d] pt-3 text-xs font-semibold text-[#ffb020]">Master / MV</div>
          <div className="grid gap-1"><label className="flex justify-between text-[10px] text-[#8b96ab]"><span>เสียงรวม</span><span className="font-mono">{Math.round(masterVol * 100)}%</span></label>
            <input type="range" min={0} max={1} step={0.05} value={masterVol} className={`${slider} cyan`} onChange={(e) => setMasterVol(Number(e.target.value))} /></div>
          <div className="grid gap-1"><label className="flex justify-between text-[10px] text-[#8b96ab]"><span>เสียงวิดีโอ (บทพูด)</span><span className="font-mono">{Math.round(videoVol * 100)}%</span></label>
            <input type="range" min={0} max={1} step={0.05} value={videoVol} className={`${slider} cyan`} onChange={(e) => setVideoVol(Number(e.target.value))} /></div>
          <label className="flex items-center justify-between rounded-lg border border-[#232c3d] bg-[#0a0d13] px-2 py-1.5 text-[10px] text-[#8b96ab]">
            Duck: ลดเสียงวิดีโอเมื่อมีเพลง
            <input type="checkbox" checked={duck} onChange={(e) => setDuck(e.target.checked)} className="accent-[#ff5fa2]" />
          </label>
          <div className="grid gap-1"><label className="flex justify-between text-[10px] text-[#8b96ab]"><span>ซูมไทม์ไลน์</span><span className="font-mono">{zoom}px/s</span></label>
            <input type="range" min={20} max={160} value={zoom} className={`${slider} cyan`} onChange={(e) => setZoom(Number(e.target.value))} /></div>
          <div className="rounded-lg border border-[#232c3d] bg-[#0a0d13] p-2 text-[10px] leading-relaxed text-[#8b96ab]">
            Export รวมทุกแทร็ก: V1 ลำดับหลัก + เลเยอร์แทรกซ้อนทับ + เพลงหลายแทร็ก + ข้อความ (ASS) แล้วบันทึกเข้าคลังอัตโนมัติ
          </div>
        </aside>
      </div>
    </div>
  )
}