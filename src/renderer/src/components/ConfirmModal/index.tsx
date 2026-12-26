import { useState, useEffect, useMemo, useCallback, useRef, JSX } from 'react'
import {
  X,
  Film,
  Music2,
  Clock,
  Search,
  Folder,
  FolderOpen,
  ListVideo,
  AlertTriangle,
  Loader2,
  RotateCcw
} from 'lucide-react'
import { useTranslation } from 'react-i18next'
import {
  expandBatchSubtitleLangs,
  formatDurationClock,
  joinSaveSubfolder,
  parseIndexRangeExpression,
  type BatchAudioFormat,
  type BatchQualityPreset,
  type BatchSubtitleLangPreset,
  type BatchVideoContainer,
  type PlaylistData,
  type PlaylistItem
} from '../../../../shared/playlist-types'
import './index.css'

interface Format {
  format_id: string
  ext: string
  resolution: string
  filesize: string
  vcodec: string
  acodec: string
  abr?: number
  tbr: number
}

interface SubtitleTrack {
  lang: string
  name?: string
  type: 'manual' | 'auto'
  formats: string[]
}

export interface SubtitleOptions {
  mode: 'none' | 'subtitle-only' | 'with-media'
  languages: string[]
  format: 'srt' | 'vtt'
  includeAuto: boolean
  includeManual: boolean
}

export interface VideoData {
  title: string
  rawTitle?: string
  titleOverridden?: boolean
  thumbnail: string
  duration: string
  formats: Format[]
  subtitles?: SubtitleTrack[]
  resolvedUrl?: string
  collections?: PlaylistData[]
  playlistHintUrl?: string
}

export interface ConfirmSinglePayload {
  mediaMode: 'video' | 'audio'
  formatId: string | null
  videoContainer: BatchVideoContainer
  audioFormat?: BatchAudioFormat
  subtitleOptions: SubtitleOptions
  title: string
  titleEdited: boolean
  savePath: string
}

export interface ConfirmBatchPayload {
  playlist: PlaylistData
  items: PlaylistItem[]
  mediaMode: 'video' | 'audio'
  qualityPreset: BatchQualityPreset
  videoContainer: BatchVideoContainer
  audioFormat: BatchAudioFormat
  subtitleOptions: SubtitleOptions
  folderName: string
  createSubfolder: boolean
  prefixIndex: boolean
  savePath: string
}

interface ConfirmModalProps {
  isOpen: boolean
  onClose: () => void
  onConfirmSingle: (payload: ConfirmSinglePayload) => void
  onConfirmBatch: (payload: ConfirmBatchPayload) => void
  videoData: VideoData | null
  playlistData: PlaylistData | null
  collections?: PlaylistData[]
  playlistHintUrl?: string
  isLoadingPlaylist?: boolean
  onLoadPlaylistHint?: (url: string) => void
  mode: 'video' | 'audio'
  savePath: string
}

const PREFERRED_LANGS = ['zh-Hans', 'zh-CN', 'zh', 'zh-Hant', 'en']
const QUALITY_OPTIONS: BatchQualityPreset[] = ['best', '2160', '1080', '720', '480']
const VIDEO_CONTAINERS: BatchVideoContainer[] = ['mp4', 'mkv']
const AUDIO_FORMATS: BatchAudioFormat[] = ['mp3', 'm4a', 'flac', 'opus']
const BATCH_SUB_LANG_PRESETS: Array<{ id: BatchSubtitleLangPreset; labelKey: string }> = [
  { id: 'zh', labelKey: 'modals.confirmPlaylist.subLangZh' },
  { id: 'zh-hant', labelKey: 'modals.confirmPlaylist.subLangZhHant' },
  { id: 'en', labelKey: 'modals.confirmPlaylist.subLangEn' },
  { id: 'ja', labelKey: 'modals.confirmPlaylist.subLangJa' },
  { id: 'all', labelKey: 'modals.confirmPlaylist.subLangAll' }
]

export function ConfirmModal({
  isOpen,
  onClose,
  onConfirmSingle,
  onConfirmBatch,
  videoData,
  playlistData,
  collections,
  playlistHintUrl,
  isLoadingPlaylist = false,
  onLoadPlaylistHint,
  mode,
  savePath
}: ConfirmModalProps): JSX.Element | null {
  const { t } = useTranslation()

  const availableCollections = useMemo(() => {
    if (playlistData) return [playlistData]
    return Array.isArray(collections) ? collections : []
  }, [playlistData, collections])

  const hasBatch = availableCollections.length > 0
  const hasSingle = Boolean(videoData)

  // Shared modal state
  const [activeScope, setActiveScope] = useState<'single' | 'batch'>('single')
  const [activeCollectionIdx, setActiveCollectionIdx] = useState(0)
  const [mediaMode, setMediaMode] = useState<'video' | 'audio'>(mode)

  // Single-video state
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [singleVideoContainer, setSingleVideoContainer] = useState<BatchVideoContainer>('mp4')
  const [singleAudioFormat, setSingleAudioFormat] = useState<'original' | BatchAudioFormat>(
    'original'
  )
  const [singleSubMode, setSingleSubMode] = useState<SubtitleOptions['mode']>('none')
  const [singleSubFormat, setSingleSubFormat] = useState<SubtitleOptions['format']>('srt')
  const [singleIncludeManual, setSingleIncludeManual] = useState(true)
  const [singleIncludeAuto, setSingleIncludeAuto] = useState(true)
  const [singleSelectedLangs, setSingleSelectedLangs] = useState<string[]>([])
  const [showAllLangs, setShowAllLangs] = useState(false)
  const [editedTitle, setEditedTitle] = useState('')
  const [singleSavePath, setSingleSavePath] = useState(savePath)

  // Batch / Collection state
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [folderName, setFolderName] = useState('')
  const [createSubfolder, setCreateSubfolder] = useState(true)
  const [prefixIndex, setPrefixIndex] = useState(true)
  const [batchQuality, setBatchQuality] = useState<BatchQualityPreset>('best')
  const [batchVideoContainer, setBatchVideoContainer] = useState<BatchVideoContainer>('mp4')
  const [batchAudioFormat, setBatchAudioFormat] = useState<BatchAudioFormat>('mp3')
  const [batchSubMode, setBatchSubMode] = useState<SubtitleOptions['mode']>('none')
  const [batchSubFormat, setBatchSubFormat] = useState<SubtitleOptions['format']>('srt')
  const [batchIncludeManual, setBatchIncludeManual] = useState(true)
  const [batchIncludeAuto, setBatchIncludeAuto] = useState(true)
  const [batchSubLangs, setBatchSubLangs] = useState<BatchSubtitleLangPreset[]>(['zh', 'en'])
  const [batchSavePath, setBatchSavePath] = useState(savePath)
  const [searchQuery, setSearchQuery] = useState('')
  const [rangeInput, setRangeInput] = useState('')
  const [rangeError, setRangeError] = useState('')
  const lastClickedIndexRef = useRef<number | null>(null)

  const subtitleTracks = useMemo(() => videoData?.subtitles || [], [videoData])
  const subtitleLangs = useMemo(() => {
    const langs = Array.from(new Set(subtitleTracks.map((item) => item.lang).filter(Boolean)))
    return langs.sort((a, b) => {
      const ai = PREFERRED_LANGS.indexOf(a)
      const bi = PREFERRED_LANGS.indexOf(b)
      if (ai >= 0 || bi >= 0) return (ai >= 0 ? ai : 999) - (bi >= 0 ? bi : 999)
      return a.localeCompare(b)
    })
  }, [subtitleTracks])
  const hasSubtitleTracks = subtitleLangs.length > 0
  const langsKey = subtitleLangs.join(',')

  const [prevInitState, setPrevInitState] = useState<{
    isOpen: boolean
    videoData: VideoData | null
    playlistData: PlaylistData | null
    collections: PlaylistData[] | undefined
    langsKey: string
    mode: 'video' | 'audio'
    savePath: string
  }>({
    isOpen: false,
    videoData: null,
    playlistData: null,
    collections: undefined,
    langsKey: '',
    mode,
    savePath
  })

  if (
    prevInitState.isOpen !== isOpen ||
    prevInitState.videoData !== videoData ||
    prevInitState.playlistData !== playlistData ||
    prevInitState.collections !== collections ||
    prevInitState.langsKey !== langsKey
  ) {
    const openedNow = isOpen && !prevInitState.isOpen
    const videoChanged = prevInitState.videoData !== videoData
    const playlistChanged =
      prevInitState.playlistData !== playlistData || prevInitState.collections !== collections

    setPrevInitState({
      isOpen,
      videoData,
      playlistData,
      collections,
      langsKey,
      mode,
      savePath
    })

    if (isOpen) {
      if (openedNow) {
        setMediaMode(mode)
        setSingleSavePath(savePath)
        setBatchSavePath(savePath)
        setSingleVideoContainer('mp4')
        setSingleAudioFormat('original')
        setBatchQuality('best')
        setBatchVideoContainer('mp4')
        setBatchAudioFormat('mp3')
        setBatchSubMode('none')
        setBatchSubFormat('srt')
        setBatchIncludeManual(true)
        setBatchIncludeAuto(true)
        setBatchSubLangs(['zh', 'en'])
        setCreateSubfolder(true)
        setPrefixIndex(true)
      }

      if (openedNow || videoChanged || playlistChanged) {
        const nextCollections = playlistData
          ? [playlistData]
          : Array.isArray(collections)
            ? collections
            : []
        if (nextCollections.length > 0) {
          setActiveScope('batch')
          setActiveCollectionIdx(0)
          const first = nextCollections[0]
          setSelectedIds(first.items.map((item) => item.id))
          setFolderName(first.title || '')
          setSearchQuery('')
          setRangeInput('')
          setRangeError('')
        } else {
          setActiveScope('single')
          setActiveCollectionIdx(0)
          setSelectedIds([])
          setFolderName('')
          setSearchQuery('')
          setRangeInput('')
          setRangeError('')
        }
      }

      if (openedNow || videoChanged) {
        setEditedTitle(videoData?.title || '')
        setSelectedId(null)
      }

      if (openedNow || prevInitState.langsKey !== langsKey) {
        setSingleSubMode('none')
        setSingleSubFormat('srt')
        setSingleIncludeManual(true)
        setSingleIncludeAuto(true)
        setShowAllLangs(false)
        const defaults = PREFERRED_LANGS.filter((lang) => subtitleLangs.includes(lang))
        setSingleSelectedLangs(defaults.length ? defaults.slice(0, 2) : subtitleLangs.slice(0, 2))
      }
    }
  }

  const effectiveScope: 'single' | 'batch' =
    activeScope === 'batch' && hasBatch
      ? 'batch'
      : activeScope === 'single' && hasSingle
        ? 'single'
        : hasBatch
          ? 'batch'
          : 'single'

  const safeCollectionIdx =
    availableCollections.length > 0
      ? Math.min(activeCollectionIdx, availableCollections.length - 1)
      : 0
  const activeCollection = availableCollections[safeCollectionIdx] || null

  useEffect(() => {
    lastClickedIndexRef.current = null
  }, [isOpen, activeCollection?.id, effectiveScope])

  // Single-video computed formats
  const formatsToShow = useMemo(() => {
    if (!videoData?.formats) return []
    return videoData.formats.filter((f) => {
      if (mediaMode === 'audio') {
        return f.vcodec === 'none' && f.acodec && f.acodec !== 'none'
      }
      return f.vcodec !== 'none'
    })
  }, [videoData, mediaMode])

  const effectiveSelectedId = useMemo(() => {
    if (!isOpen || formatsToShow.length === 0) return null
    if (selectedId && formatsToShow.some((f) => f.format_id === selectedId)) {
      return selectedId
    }
    return formatsToShow[0].format_id
  }, [isOpen, formatsToShow, selectedId])

  const selectedFormat = useMemo(
    () =>
      formatsToShow.find((f) => f.format_id === effectiveSelectedId) || formatsToShow[0] || null,
    [formatsToShow, effectiveSelectedId]
  )

  // Batch computed items
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds])

  const filteredItems = useMemo(() => {
    if (!activeCollection) return []
    const q = searchQuery.trim().toLowerCase()
    if (!q) return activeCollection.items
    return activeCollection.items.filter((item) => {
      const hay = `${item.index} ${item.title} ${item.sectionTitle || ''} ${item.bvid || ''}`.toLowerCase()
      return hay.includes(q)
    })
  }, [activeCollection, searchQuery])

  const selectedItems = useMemo(() => {
    if (!activeCollection) return []
    return activeCollection.items.filter((item) => selectedSet.has(item.id))
  }, [activeCollection, selectedSet])

  const totalSelectedDurationSec = useMemo(
    () => selectedItems.reduce((sum, item) => sum + (item.durationSec || 0), 0),
    [selectedItems]
  )

  const effectiveBatchBasePath = batchSavePath || savePath
  const effectiveSingleSavePath = singleSavePath || savePath

  const batchOutputPreview = useMemo(() => {
    if (!createSubfolder) return effectiveBatchBasePath
    return joinSaveSubfolder(
      effectiveBatchBasePath,
      folderName.trim() || activeCollection?.title || 'collection'
    )
  }, [createSubfolder, effectiveBatchBasePath, folderName, activeCollection?.title])

  const handleConfirm = useCallback(() => {
    if (effectiveScope === 'batch') {
      if (!activeCollection || selectedItems.length === 0) return
      const shouldIncludeManual = batchIncludeManual || !batchIncludeAuto
      onConfirmBatch({
        playlist: activeCollection,
        items: selectedItems,
        mediaMode,
        qualityPreset: batchQuality,
        videoContainer: batchVideoContainer,
        audioFormat: batchAudioFormat,
        subtitleOptions: {
          mode: batchSubMode,
          languages: expandBatchSubtitleLangs(batchSubLangs),
          format: batchSubFormat,
          includeAuto: batchIncludeAuto,
          includeManual: shouldIncludeManual
        },
        folderName: folderName.trim() || activeCollection.title || 'collection',
        createSubfolder,
        prefixIndex,
        savePath: effectiveBatchBasePath
      })
      return
    }

    if (!videoData) return
    const languages = singleSelectedLangs.length ? singleSelectedLangs : PREFERRED_LANGS
    const shouldIncludeManual = singleIncludeManual || !singleIncludeAuto
    const safeSubMode = hasSubtitleTracks ? singleSubMode : 'none'
    const finalTitle = editedTitle.trim() || videoData.title
    const titleEdited =
      finalTitle !== (videoData.rawTitle ?? videoData.title) || Boolean(videoData.titleOverridden)

    onConfirmSingle({
      mediaMode,
      formatId: formatsToShow.length > 0 ? effectiveSelectedId : null,
      videoContainer: singleVideoContainer,
      audioFormat:
        mediaMode === 'audio' && singleAudioFormat !== 'original' ? singleAudioFormat : undefined,
      subtitleOptions: {
        mode: safeSubMode,
        languages,
        format: singleSubFormat,
        includeAuto: singleIncludeAuto,
        includeManual: shouldIncludeManual
      },
      title: finalTitle,
      titleEdited,
      savePath: effectiveSingleSavePath
    })
  }, [
    effectiveScope,
    activeCollection,
    selectedItems,
    mediaMode,
    batchQuality,
    batchVideoContainer,
    batchAudioFormat,
    batchSubMode,
    batchSubLangs,
    batchSubFormat,
    batchIncludeAuto,
    batchIncludeManual,
    folderName,
    createSubfolder,
    prefixIndex,
    effectiveBatchBasePath,
    onConfirmBatch,
    videoData,
    singleSelectedLangs,
    singleIncludeManual,
    singleIncludeAuto,
    hasSubtitleTracks,
    singleSubMode,
    editedTitle,
    formatsToShow.length,
    effectiveSelectedId,
    singleVideoContainer,
    singleAudioFormat,
    singleSubFormat,
    effectiveSingleSavePath,
    onConfirmSingle
  ])

  useEffect(() => {
    if (!isOpen) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      } else if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.altKey) {
        if (e.isComposing || e.keyCode === 229) return
        const activeTag = document.activeElement?.tagName
        if (activeTag === 'INPUT' || activeTag === 'TEXTAREA') return
        e.preventDefault()
        handleConfirm()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isOpen, onClose, handleConfirm])

  if (!isOpen || (!hasSingle && !hasBatch)) return null

  const handlePickFolderOnce = async (target: 'single' | 'batch') => {
    const current = target === 'batch' ? effectiveBatchBasePath : effectiveSingleSavePath
    const picked = await window.electron.selectDownloadFolderOnce?.(current)
    if (!picked) return
    if (target === 'batch') setBatchSavePath(picked)
    else setSingleSavePath(picked)
  }

  const handleSwitchCollection = (idx: number) => {
    const target = availableCollections[idx]
    if (!target) return
    setActiveScope('batch')
    setActiveCollectionIdx(idx)
    setSelectedIds(target.items.map((item) => item.id))
    setFolderName(target.title || '')
    setSearchQuery('')
    setRangeInput('')
    setRangeError('')
  }

  const toggleSingleLang = (lang: string) => {
    setSingleSelectedLangs((prev) =>
      prev.includes(lang) ? prev.filter((item) => item !== lang) : [...prev, lang]
    )
  }

  const toggleBatchSubLang = (preset: BatchSubtitleLangPreset) => {
    setBatchSubLangs((prev) => {
      if (preset === 'all') return ['all']
      const withoutAll = prev.filter((x) => x !== 'all')
      if (withoutAll.includes(preset)) {
        const next = withoutAll.filter((x) => x !== preset)
        return next.length > 0 ? next : [preset]
      }
      return [...withoutAll, preset]
    })
  }

  const toggleAllBatch = () => {
    if (!activeCollection) return
    const allSel = selectedItems.length === activeCollection.items.length
    setSelectedIds(allSel ? [] : activeCollection.items.map((item) => item.id))
  }

  const invertBatchSelection = () => {
    if (!activeCollection) return
    setSelectedIds(
      activeCollection.items.filter((item) => !selectedSet.has(item.id)).map((item) => item.id)
    )
  }

  const selectFilteredOnly = () => {
    setSelectedIds(filteredItems.map((item) => item.id))
  }

  const applyRangeSelection = () => {
    if (!activeCollection) return
    const indices = parseIndexRangeExpression(rangeInput, activeCollection.items.length)
    if (indices.length === 0) {
      setRangeError(t('modals.confirmPlaylist.rangeInvalid'))
      return
    }
    setRangeError('')
    const idxSet = new Set(indices)
    setSelectedIds(
      activeCollection.items.filter((item) => idxSet.has(item.index)).map((item) => item.id)
    )
  }

  const handleToggleItem = (item: PlaylistItem, listPos: number, shiftKey: boolean) => {
    if (
      shiftKey &&
      lastClickedIndexRef.current !== null &&
      lastClickedIndexRef.current !== listPos
    ) {
      const start = Math.min(lastClickedIndexRef.current, listPos)
      const end = Math.max(lastClickedIndexRef.current, listPos)
      const sliceIds = filteredItems.slice(start, end + 1).map((x) => x.id)
      const targetChecked = !selectedSet.has(item.id)
      setSelectedIds((prev) => {
        const set = new Set(prev)
        for (const id of sliceIds) {
          if (targetChecked) set.add(id)
          else set.delete(id)
        }
        return Array.from(set)
      })
    } else {
      setSelectedIds((prev) =>
        prev.includes(item.id) ? prev.filter((id) => id !== item.id) : [...prev, item.id]
      )
    }
    lastClickedIndexRef.current = listPos
  }

  const isBatchView = effectiveScope === 'batch' && Boolean(activeCollection)
  const showScopeBar =
    (hasBatch && hasSingle) ||
    availableCollections.length > 1 ||
    (!hasBatch && Boolean(playlistHintUrl && onLoadPlaylistHint))

  const codecBadge = selectedFormat
    ? `${selectedFormat.resolution} // ${(
        (mediaMode === 'audio' ? selectedFormat.acodec : selectedFormat.vcodec) ||
        selectedFormat.ext ||
        ''
      )
        .split('.')[0]
        .toUpperCase()}`
    : mediaMode === 'audio'
      ? `AUDIO // ${singleAudioFormat === 'original' ? 'BEST' : singleAudioFormat.toUpperCase()}`
      : `VIDEO // ${singleVideoContainer.toUpperCase()}`

  const totalWidth = Math.max(2, String(activeCollection?.items.length || 1).length)
  const allBatchSelected =
    Boolean(activeCollection) &&
    activeCollection!.items.length > 0 &&
    selectedItems.length === activeCollection!.items.length

  const isSinglePathCustom = Boolean(singleSavePath && savePath && singleSavePath !== savePath)
  const isBatchPathCustom = Boolean(batchSavePath && savePath && batchSavePath !== savePath)

  const headerTitle = isBatchView
    ? t('modals.confirmPlaylist.title')
    : mediaMode === 'video'
      ? t('modals.confirmDownload.videoTitle')
      : t('modals.confirmDownload.audioTitle')

  const headerCode = isBatchView
    ? 'SYS.DL // COLLECTION_BATCH_INGEST'
    : 'SYS.DL // INGEST_CONFIRMATION'

  const getSourceKindLabel = (col: PlaylistData) =>
    t(`modals.confirmPlaylist.sourceKinds.${col.sourceKind}`, {
      defaultValue: col.sourceKind.toUpperCase()
    })

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        className={`modal-content modal-ingest ${isBatchView ? 'is-batch' : 'is-single'}`}
        onClick={(e) => e.stopPropagation()}
      >
        {/* 4 Inner Corner L-Reticles */}
        <span className="m-reticle tl" aria-hidden="true" />
        <span className="m-reticle tr" aria-hidden="true" />
        <span className="m-reticle bl" aria-hidden="true" />
        <span className="m-reticle br" aria-hidden="true" />

        {/* === Top Header === */}
        <div className="ingest-header">
          <div className="ingest-header-left">
            <span className="modal-code">{headerCode}</span>
            <h3 className="ingest-title">{headerTitle}</h3>
          </div>

          <div className="ingest-header-right">
            {/* Independent Video / Audio Mode Switcher */}
            <div className="ingest-media-switch" role="group">
              <button
                type="button"
                className={`ingest-media-pill ${mediaMode === 'video' ? 'active' : ''}`}
                onClick={() => setMediaMode('video')}
              >
                <Film size={11} />
                <span>{t('modals.confirmDownload.mediaVideo')}</span>
              </button>
              <button
                type="button"
                className={`ingest-media-pill ${mediaMode === 'audio' ? 'active' : ''}`}
                onClick={() => setMediaMode('audio')}
              >
                <Music2 size={11} />
                <span>{t('modals.confirmDownload.mediaAudio')}</span>
              </button>
            </div>

            {!isBatchView && videoData && (
              <div className="ingest-size-block">
                <span className="ingest-size-val">{selectedFormat?.filesize || 'AUTO'}</span>
                <span className="ingest-dur-val">{videoData.duration || '--:--'}</span>
              </div>
            )}

            <button
              type="button"
              className="close-btn"
              onClick={onClose}
              title={t('common.closeEsc')}
              aria-label="Close"
            >
              <X size={15} />
            </button>
          </div>
        </div>

        {/* === Scope Switcher Bar (Collection(s) / Single / Load Playlist Hint) === */}
        {showScopeBar && (
          <div className="ingest-scope-bar">
            <div className="ingest-scope-tabs">
              {availableCollections.map((col, idx) => {
                const isTabActive = isBatchView && safeCollectionIdx === idx
                return (
                  <button
                    key={col.id}
                    type="button"
                    className={`ingest-scope-tab ${isTabActive ? 'active' : ''}`}
                    onClick={() => handleSwitchCollection(idx)}
                  >
                    <ListVideo size={12} />
                    <span>
                      {t('modals.confirmDownload.scopeBatchLabel', {
                        kind: getSourceKindLabel(col),
                        count: col.items.length
                      })}
                    </span>
                  </button>
                )
              })}

              {hasSingle && (
                <button
                  type="button"
                  className={`ingest-scope-tab ${!isBatchView ? 'active' : ''}`}
                  onClick={() => setActiveScope('single')}
                >
                  <Film size={12} />
                  <span>{t('modals.confirmDownload.scopeSingle')}</span>
                </button>
              )}
            </div>

            {!hasBatch && playlistHintUrl && onLoadPlaylistHint && (
              <button
                type="button"
                className="ingest-hint-load-btn"
                disabled={isLoadingPlaylist}
                onClick={() => onLoadPlaylistHint(playlistHintUrl)}
              >
                {isLoadingPlaylist ? (
                  <>
                    <Loader2 size={12} className="spin" />
                    <span>{t('modals.confirmDownload.loadingPlaylistBtn')}</span>
                  </>
                ) : (
                  <>
                    <ListVideo size={12} />
                    <span>{t('modals.confirmDownload.loadPlaylistBtn')}</span>
                  </>
                )}
              </button>
            )}
          </div>
        )}

        {/* === VIEW A: BATCH / COLLECTION MODE === */}
        {isBatchView && activeCollection ? (
          <div className="batch-body">
            {/* Left Column: Summary + Toolbar + Scrollable Episode Picker */}
            <div className="batch-episodes-col">
              <div className="pl-source-compact">
                {activeCollection.thumbnail ? (
                  <img
                    src={activeCollection.thumbnail}
                    alt={activeCollection.title}
                    className="pl-thumb-sm"
                    referrerPolicy="no-referrer"
                  />
                ) : (
                  <div className="pl-thumb-sm pl-thumb-empty">
                    <ListVideo size={18} />
                  </div>
                )}
                <div className="pl-source-info">
                  <div className="pl-source-title" title={activeCollection.title}>
                    {activeCollection.title}
                  </div>
                  <div className="pl-source-meta">
                    <span className="pl-kind-badge">{getSourceKindLabel(activeCollection)}</span>
                    {activeCollection.uploader && (
                      <span className="pl-meta-text">{activeCollection.uploader}</span>
                    )}
                    <span className="pl-meta-inline">
                      <Film size={11} />
                      {t('modals.confirmPlaylist.itemCount', {
                        count: activeCollection.items.length
                      })}
                    </span>
                    {totalSelectedDurationSec > 0 && (
                      <span className="pl-meta-inline">
                        <Clock size={11} />
                        {formatDurationClock(totalSelectedDurationSec)}
                      </span>
                    )}
                    {activeCollection.truncated && (
                      <span className="pl-warn-badge">
                        <AlertTriangle size={10} />
                        {t('modals.confirmPlaylist.truncatedNotice', {
                          count: activeCollection.items.length
                        })}
                      </span>
                    )}
                  </div>
                </div>
              </div>

              <div className="pl-toolbar">
                <div className="pl-toolbar-left">
                  <button type="button" className="pl-text-btn" onClick={toggleAllBatch}>
                    [
                    {allBatchSelected
                      ? t('modals.confirmPlaylist.unselectAll')
                      : t('modals.confirmPlaylist.selectAll')}
                    ]
                  </button>
                  <button type="button" className="pl-text-btn" onClick={invertBatchSelection}>
                    [{t('modals.confirmPlaylist.invertSelection')}]
                  </button>

                  <div className="pl-range-box">
                    <input
                      type="text"
                      className="pl-range-input"
                      value={rangeInput}
                      onChange={(e) => {
                        setRangeInput(e.target.value)
                        if (rangeError) setRangeError('')
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          e.stopPropagation()
                          applyRangeSelection()
                        }
                      }}
                      placeholder={t('modals.confirmPlaylist.rangePlaceholder')}
                    />
                    <button
                      type="button"
                      className="pl-range-apply"
                      onClick={applyRangeSelection}
                    >
                      {t('modals.confirmPlaylist.applyRange')}
                    </button>
                  </div>
                </div>

                <div className="pl-toolbar-right">
                  <div className="pl-search-box">
                    <Search size={11} className="pl-search-icon" />
                    <input
                      type="text"
                      className="pl-search-input"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder={t('modals.confirmPlaylist.searchPlaceholder')}
                    />
                  </div>
                  {searchQuery.trim() && filteredItems.length > 0 && (
                    <button
                      type="button"
                      className="pl-text-btn accent"
                      onClick={selectFilteredOnly}
                    >
                      [
                      {t('modals.confirmPlaylist.selectFiltered', {
                        count: filteredItems.length
                      })}
                      ]
                    </button>
                  )}
                  <span className="pl-counter">
                    {selectedItems.length} / {activeCollection.items.length}
                  </span>
                </div>
              </div>
              {rangeError && <div className="pl-range-error">{rangeError}</div>}

              <div className="pl-list">
                {filteredItems.length === 0 ? (
                  <div className="pl-empty">{t('modals.confirmPlaylist.noMatch')}</div>
                ) : (
                  filteredItems.map((item, pos) => {
                    const isSelected = selectedSet.has(item.id)
                    const isCurrent = Boolean(
                      activeCollection.currentItemId && item.id === activeCollection.currentItemId
                    )
                    return (
                      <div
                        key={item.id}
                        role="checkbox"
                        aria-checked={isSelected}
                        tabIndex={0}
                        className={`pl-item ${isSelected ? 'selected' : ''} ${isCurrent ? 'current' : ''}`}
                        onClick={(e) => handleToggleItem(item, pos, e.shiftKey)}
                        onKeyDown={(e) => {
                          if (e.key === ' ') {
                            e.preventDefault()
                            handleToggleItem(item, pos, e.shiftKey)
                          }
                        }}
                      >
                        <span className="pl-check-box" aria-hidden="true">
                          {isSelected ? '■' : ''}
                        </span>
                        <span className="pl-item-index">
                          #{String(item.index).padStart(totalWidth, '0')}
                        </span>
                        <div className="pl-item-main">
                          <span className="pl-item-title" title={item.title}>
                            {item.title}
                          </span>
                          <div className="pl-item-badges">
                            {isCurrent && (
                              <span className="pl-badge-current">
                                {t('modals.confirmPlaylist.currentBadge')}
                              </span>
                            )}
                            {item.sectionTitle && (
                              <span className="pl-badge-section" title={item.sectionTitle}>
                                {item.sectionTitle}
                              </span>
                            )}
                          </div>
                        </div>
                        <span className="pl-item-dur">{item.duration || '--:--'}</span>
                      </div>
                    )
                  })
                )}
              </div>
            </div>

            {/* Right Column: Independent Batch Format / Subtitles / Folder Config */}
            <div className="batch-config-col">
              {/* 1) Format */}
              {batchSubMode !== 'subtitle-only' && (
                <div className="ingest-card-section">
                  <div className="format-section-title">
                    {mediaMode === 'video'
                      ? t('modals.confirmPlaylist.qualityLabel')
                      : t('modals.confirmDownload.audioFormatLabel')}
                  </div>

                  {mediaMode === 'video' ? (
                    <>
                      <div className="pill-row">
                        {QUALITY_OPTIONS.map((preset) => {
                          const label =
                            preset === 'best'
                              ? t('modals.confirmPlaylist.qualityBest')
                              : preset === '2160'
                                ? '4K'
                                : `${preset}P`
                          return (
                            <button
                              key={preset}
                              type="button"
                              className={`cfg-pill ${batchQuality === preset ? 'selected' : ''}`}
                              onClick={() => setBatchQuality(preset)}
                            >
                              {label}
                            </button>
                          )
                        })}
                      </div>
                      <div className="cfg-inline-row">
                        <span className="cfg-sub-label">
                          {t('modals.confirmDownload.containerLabel')}
                        </span>
                        <div className="pill-row">
                          {VIDEO_CONTAINERS.map((ext) => (
                            <button
                              key={ext}
                              type="button"
                              className={`cfg-pill ${batchVideoContainer === ext ? 'selected' : ''}`}
                              onClick={() => setBatchVideoContainer(ext)}
                            >
                              {ext.toUpperCase()}
                            </button>
                          ))}
                        </div>
                      </div>
                    </>
                  ) : (
                    <div className="pill-row">
                      {AUDIO_FORMATS.map((fmt) => (
                        <button
                          key={fmt}
                          type="button"
                          className={`cfg-pill ${batchAudioFormat === fmt ? 'selected' : ''}`}
                          onClick={() => setBatchAudioFormat(fmt)}
                        >
                          {fmt.toUpperCase()}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* 2) Subtitles (Independent Batch Section) */}
              <div className="ingest-card-section">
                <div className="subtitle-header-row">
                  <span className="format-section-title">
                    {t('modals.confirmDownload.subtitlesTitle')}
                  </span>
                  <div className="subtitle-mode-inline">
                    {[
                      { value: 'none', label: t('modals.confirmDownload.modeNone') },
                      { value: 'with-media', label: t('modals.confirmDownload.modeWithMedia') },
                      { value: 'subtitle-only', label: t('modals.confirmDownload.modeSubOnly') }
                    ].map((item) => (
                      <button
                        key={item.value}
                        type="button"
                        className={`sub-mode-pill ${batchSubMode === item.value ? 'selected' : ''}`}
                        onClick={() => setBatchSubMode(item.value as SubtitleOptions['mode'])}
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                </div>

                {batchSubMode !== 'none' ? (
                  <>
                    <div className="pill-row">
                      {BATCH_SUB_LANG_PRESETS.map((preset) => {
                        const active = batchSubLangs.includes(preset.id)
                        return (
                          <button
                            key={preset.id}
                            type="button"
                            className={`subtitle-lang ${active ? 'selected' : ''}`}
                            onClick={() => toggleBatchSubLang(preset.id)}
                          >
                            {t(preset.labelKey)}
                          </button>
                        )
                      })}
                    </div>
                    <div className="subtitle-extra-row">
                      <label>
                        <input
                          type="checkbox"
                          checked={batchIncludeManual}
                          onChange={(e) => setBatchIncludeManual(e.target.checked)}
                        />
                        {t('modals.confirmDownload.officialSub')}
                      </label>
                      <label>
                        <input
                          type="checkbox"
                          checked={batchIncludeAuto}
                          onChange={(e) => setBatchIncludeAuto(e.target.checked)}
                        />
                        {t('modals.confirmDownload.autoSub')}
                      </label>
                      <span className="sub-sep">|</span>
                      <label>
                        <input
                          type="radio"
                          name="batch-subtitle-format"
                          checked={batchSubFormat === 'srt'}
                          onChange={() => setBatchSubFormat('srt')}
                        />
                        SRT
                      </label>
                      <label>
                        <input
                          type="radio"
                          name="batch-subtitle-format"
                          checked={batchSubFormat === 'vtt'}
                          onChange={() => setBatchSubFormat('vtt')}
                        />
                        VTT
                      </label>
                    </div>
                  </>
                ) : (
                  <div className="subtitle-empty">{t('modals.confirmPlaylist.subDisabledHint')}</div>
                )}
              </div>

              {/* 3) Output Location & Folder Options */}
              <div className="ingest-card-section">
                <div className="path-header-row">
                  <span className="format-section-title">
                    {t('modals.confirmDownload.outputLocation')}
                  </span>
                  <span className="path-once-tag">
                    {t('modals.confirmDownload.oneTimeFolderHint')}
                  </span>
                </div>

                <div className="path-picker-row">
                  <div className="ingest-path-box" title={effectiveBatchBasePath}>
                    {effectiveBatchBasePath}
                  </div>
                  <button
                    type="button"
                    className="path-action-btn"
                    onClick={() => handlePickFolderOnce('batch')}
                  >
                    <FolderOpen size={12} />
                    <span>{t('modals.confirmDownload.changeFolderBtn')}</span>
                  </button>
                  {isBatchPathCustom && (
                    <button
                      type="button"
                      className="path-action-btn muted"
                      onClick={() => setBatchSavePath(savePath)}
                      title={t('modals.confirmDownload.resetFolderBtn')}
                    >
                      <RotateCcw size={11} />
                    </button>
                  )}
                </div>

                <div className="pl-checks-col">
                  <label className="pl-check-item">
                    <input
                      type="checkbox"
                      checked={createSubfolder}
                      onChange={(e) => setCreateSubfolder(e.target.checked)}
                    />
                    <span>{t('modals.confirmPlaylist.createSubfolder')}</span>
                  </label>
                  {createSubfolder && (
                    <input
                      type="text"
                      className="pl-subfolder-input"
                      value={folderName}
                      onChange={(e) => setFolderName(e.target.value)}
                      placeholder={t('modals.confirmPlaylist.folderTitlePlaceholder')}
                      title={folderName || activeCollection.title}
                    />
                  )}
                  <label className="pl-check-item">
                    <input
                      type="checkbox"
                      checked={prefixIndex}
                      onChange={(e) => setPrefixIndex(e.target.checked)}
                    />
                    <span>{t('modals.confirmPlaylist.prefixIndex')}</span>
                  </label>
                </div>

                <div className="pl-path-preview" title={batchOutputPreview}>
                  <Folder size={11} className="pl-path-icon" />
                  <span className="pl-path-val">{batchOutputPreview}</span>
                </div>
              </div>
            </div>
          </div>
        ) : videoData ? (
          /* === VIEW B: SINGLE VIDEO / AUDIO MODE === */
          <div className="ingest-body">
            {/* Left: 16:9 Thumbnail + Filename Input */}
            <div className="ingest-preview-col">
              <div className="ingest-thumb-frame">
                <img
                  src={videoData.thumbnail}
                  alt={videoData.title}
                  className="ingest-thumb-img"
                  referrerPolicy="no-referrer"
                />
                {videoData.duration && <span className="thumb-hud tl">{videoData.duration}</span>}
                <span className="thumb-hud bl">[{codecBadge}]</span>
                <span className="thumb-hud br">{mediaMode === 'audio' ? 'AUDIO' : '16:9'}</span>
              </div>

              <label className="ingest-target-edit">
                <span className="ingest-target-label">
                  {t('modals.confirmDownload.titleLabel')}
                </span>
                <input
                  type="text"
                  className="ingest-target-input"
                  value={editedTitle}
                  onChange={(e) => setEditedTitle(e.target.value)}
                  placeholder={t('modals.confirmDownload.titlePlaceholder')}
                  title={editedTitle || videoData.title}
                />
              </label>
            </div>

            {/* Right: Independent Format / Subtitles / Folder Config */}
            <div className="ingest-config-col">
              {singleSubMode !== 'subtitle-only' && (
                <div className="ingest-section">
                  <div className="format-section-title">
                    {t('modals.confirmDownload.formatTitle')}
                  </div>
                  <div className="format-list">
                    {formatsToShow.length > 0 ? (
                      formatsToShow.map((format) => {
                        const isSelected = effectiveSelectedId === format.format_id
                        const codecShort = (
                          (mediaMode === 'audio' ? format.acodec : format.vcodec) || ''
                        )
                          .split('.')[0]
                          .toUpperCase()
                        return (
                          <label
                            key={format.format_id}
                            className={`format-item ${isSelected ? 'selected' : ''}`}
                          >
                            <input
                              type="radio"
                              name="format"
                              checked={isSelected}
                              onChange={() => setSelectedId(format.format_id)}
                            />
                            <span className="format-radio-box" aria-hidden="true">
                              {isSelected ? '■' : ''}
                            </span>
                            <div className="format-details">
                              <span className="format-resolution">
                                {format.resolution} — {format.ext.toUpperCase()}
                                {codecShort && codecShort !== 'NONE' ? ` (${codecShort})` : ''}
                              </span>
                              <span className="format-size">~ {format.filesize || 'AUTO'}</span>
                            </div>
                          </label>
                        )
                      })
                    ) : (
                      <div className="format-empty">{t('modals.confirmDownload.noFormatEmpty')}</div>
                    )}
                  </div>

                  {mediaMode === 'video' ? (
                    <div className="cfg-inline-row">
                      <span className="cfg-sub-label">
                        {t('modals.confirmDownload.containerLabel')}
                      </span>
                      <div className="pill-row">
                        {VIDEO_CONTAINERS.map((ext) => (
                          <button
                            key={ext}
                            type="button"
                            className={`cfg-pill ${singleVideoContainer === ext ? 'selected' : ''}`}
                            onClick={() => setSingleVideoContainer(ext)}
                          >
                            {ext.toUpperCase()}
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : (
                    <div className="cfg-inline-row">
                      <span className="cfg-sub-label">
                        {t('modals.confirmDownload.audioFormatLabel')}
                      </span>
                      <div className="pill-row">
                        <button
                          type="button"
                          className={`cfg-pill ${singleAudioFormat === 'original' ? 'selected' : ''}`}
                          onClick={() => setSingleAudioFormat('original')}
                        >
                          {t('modals.confirmDownload.audioFormatOriginal')}
                        </button>
                        {AUDIO_FORMATS.map((fmt) => (
                          <button
                            key={fmt}
                            type="button"
                            className={`cfg-pill ${singleAudioFormat === fmt ? 'selected' : ''}`}
                            onClick={() => setSingleAudioFormat(fmt)}
                          >
                            {fmt.toUpperCase()}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}

              <div className="ingest-section">
                <div className="subtitle-header-row">
                  <span className="format-section-title">
                    {t('modals.confirmDownload.subtitlesTitle')}
                  </span>
                  <div className="subtitle-mode-inline">
                    {[
                      { value: 'none', label: t('modals.confirmDownload.modeNone') },
                      { value: 'with-media', label: t('modals.confirmDownload.modeWithMedia') },
                      { value: 'subtitle-only', label: t('modals.confirmDownload.modeSubOnly') }
                    ].map((item) => (
                      <button
                        key={item.value}
                        type="button"
                        className={`sub-mode-pill ${singleSubMode === item.value ? 'selected' : ''}`}
                        disabled={!hasSubtitleTracks && item.value !== 'none'}
                        onClick={() => setSingleSubMode(item.value as SubtitleOptions['mode'])}
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                </div>

                {hasSubtitleTracks ? (
                  <div className={`subtitle-lang-list ${showAllLangs ? 'expanded' : ''}`}>
                    {(showAllLangs ? subtitleLangs : subtitleLangs.slice(0, 10)).map((lang) => {
                      const active = singleSubMode !== 'none' && singleSelectedLangs.includes(lang)
                      return (
                        <button
                          key={lang}
                          type="button"
                          className={`subtitle-lang ${active ? 'selected' : ''}`}
                          onClick={() => {
                            if (singleSubMode === 'none') setSingleSubMode('with-media')
                            toggleSingleLang(lang)
                          }}
                        >
                          [{lang.toUpperCase()}]
                        </button>
                      )
                    })}
                    {subtitleLangs.length > 10 && (
                      <button
                        type="button"
                        className="subtitle-lang more-toggle"
                        onClick={() => setShowAllLangs((v) => !v)}
                      >
                        {showAllLangs
                          ? t('modals.confirmDownload.collapse')
                          : t('modals.confirmDownload.moreCount', {
                              count: subtitleLangs.length - 10
                            })}
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="subtitle-empty">{t('modals.confirmDownload.noSubtitles')}</div>
                )}

                {singleSubMode !== 'none' && hasSubtitleTracks && (
                  <div className="subtitle-extra-row">
                    <label>
                      <input
                        type="checkbox"
                        checked={singleIncludeManual}
                        onChange={(e) => setSingleIncludeManual(e.target.checked)}
                      />
                      {t('modals.confirmDownload.officialSub')}
                    </label>
                    <label>
                      <input
                        type="checkbox"
                        checked={singleIncludeAuto}
                        onChange={(e) => setSingleIncludeAuto(e.target.checked)}
                      />
                      {t('modals.confirmDownload.autoSub')}
                    </label>
                    <span className="sub-sep">|</span>
                    <label>
                      <input
                        type="radio"
                        name="single-subtitle-format"
                        checked={singleSubFormat === 'srt'}
                        onChange={() => setSingleSubFormat('srt')}
                      />
                      SRT
                    </label>
                    <label>
                      <input
                        type="radio"
                        name="single-subtitle-format"
                        checked={singleSubFormat === 'vtt'}
                        onChange={() => setSingleSubFormat('vtt')}
                      />
                      VTT
                    </label>
                  </div>
                )}
              </div>

              <div className="ingest-section">
                <div className="path-header-row">
                  <span className="format-section-title">
                    {t('modals.confirmDownload.outputLocation')}
                  </span>
                  <span className="path-once-tag">
                    {t('modals.confirmDownload.oneTimeFolderHint')}
                  </span>
                </div>
                <div className="path-picker-row">
                  <div className="ingest-path-box" title={effectiveSingleSavePath}>
                    {effectiveSingleSavePath}
                  </div>
                  <button
                    type="button"
                    className="path-action-btn"
                    onClick={() => handlePickFolderOnce('single')}
                  >
                    <FolderOpen size={12} />
                    <span>{t('modals.confirmDownload.changeFolderBtn')}</span>
                  </button>
                  {isSinglePathCustom && (
                    <button
                      type="button"
                      className="path-action-btn muted"
                      onClick={() => setSingleSavePath(savePath)}
                      title={t('modals.confirmDownload.resetFolderBtn')}
                    >
                      <RotateCcw size={11} />
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>
        ) : null}

        {/* === Footer Actions === */}
        <div className="modal-actions">
          <button
            type="button"
            className="modal-btn confirm"
            onClick={handleConfirm}
            disabled={isBatchView && selectedItems.length === 0}
          >
            {isBatchView
              ? selectedItems.length > 1
                ? t('modals.confirmPlaylist.startMultiBtn', { count: selectedItems.length })
                : t('modals.confirmPlaylist.startSingleBtn')
              : t('modals.confirmDownload.startBtn')}
          </button>
          <button type="button" className="modal-btn cancel" onClick={onClose}>
            {t('modals.confirmDownload.cancelBtn')}
          </button>
        </div>
      </div>
    </div>
  )
}
