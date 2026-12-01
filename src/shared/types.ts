export type ClipId = string
export type SourceId = string

export interface Source {
  id: SourceId
  label: string
  title: string
  era: number
  kind: 'tv' | 'film' | 'radio' | 'archive'
}
export interface Clip {
  id: ClipId
  phrase: string
  dur: number
  sourceId: SourceId
  quality: number
  phones?: string
  tags?: string[]
  origin?: 'radio' | 'archive'
}
export type Segment =
  | {
      kind: 'clip'
      text: string
      clip: Clip
      dur: number
      audioStart?: number
      audioClipEnd?: number
      audioEnd?: number
    }
  | { kind: 'unmatched'; text: string; dur: number; audioStart?: number; audioClipEnd?: number; audioEnd?: number }
export interface Utterance {
  id: string
  input: string
  reply: string
  fragments: ClipId[]
  seed: number
  model: string
  createdAt: string
}
export interface CorpusStats {
  clipCount: number
  phraseCount: number
  sourceCount: number
  hours: number
}
export interface IngestProgress {
  jobId: string
  stage: 'scan' | 'subtitles' | 'audio' | 'separate' | 'align' | 'segment' | 'cut' | 'embed' | 'done' | 'error'
  file: string
  fileIndex: number
  fileTotal: number
  pct: number
  message: string
}
export interface MachineInfo {
  chip: string
  ramGB: number
  cores: number
  hasFfmpeg: boolean
  hasWhisper: boolean
  hasOllama: boolean
  ollamaModels: string[]
  whisperModels: string[]
  recommendedWhisper: string
  recommendedChat: string
  recommendedChatSizeGB: number
  embedModel: string
  recommendedContext: number
  vocalModel: { name: string; sizeMB: number; installed: boolean; runtime: boolean }
}
export interface Settings {
  mediaFolders: string[]
  saveTranscripts: boolean
  autoSaveAudio: boolean
  exportFolder: string
  exportFormat: 'wav' | 'mp3' | 'm4a'
  exportSrt: boolean
  filenamePattern: string
  historyRetention: 'all' | '500' | '100'
  whisperModel: string
  chatModel: string
  replyMode: 'llm' | 'local'
  contextLength: number
  keepAlive: number
  persona: boolean
  maxFragments: number
  replySpeed: 'balanced' | 'fast'
  phraseCap: number
  rememberConversation: boolean
  talkShortcut: boolean
  cleanDialogue: boolean
  radioEnabled: boolean
  radioArchive: boolean
  radioStations: RadioStation[]
  radioDailyMinutes: number
  radioMaxGB: number
}
export interface ReplyResult {
  reply: string
  fragments: ClipId[]
  seed: number
  model: string
}
export interface RadioStation {
  id: string
  name: string
  url: string
  country?: string
  tags?: string
}
export interface RadioStatus {
  enabled: boolean
  todayMinutes: number
  budgetMinutes: number
  storageMB: number
  capMB: number
  sources: number
  clips: number
  busy?: string
  lastRecorded?: string
  lastError?: string
}
