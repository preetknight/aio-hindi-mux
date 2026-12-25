import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ParsedStream } from '../db/schemas.js';
import type { StreamMergePreset } from '../db/schemas.js';
import {
  PLAYBACK_FALLBACK_PLACEHOLDER,
  PLAYBACK_PATH_PREFIX,
  parsePlaybackUrl,
} from '../debrid/utils.js';
import { decodeFileInfo } from '../main/failover.js';
import { toUrlSafeBase64 } from '../utils/general.js';
import { createLogger } from '../utils/index.js';
import { muxHlsCacheDir } from './env.js';
import type {
  MuxAudioTrackDetails,
  MuxAudioTranscode,
  MuxPair,
  MuxSecondaryAudio,
} from './index.js';

const logger = createLogger('mux');

const MAX_SAVED_PAIRS = 500;
const SAVED_PAIR_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 days
const CACHE_FILENAME = 'confirmed-pairs.json';

export function persistPairsEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const raw = env.MUX_PERSIST_PAIRS?.trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

export interface SavedConfirmedPair {
  key: string;
  savedAt: number;
  lastUsedAt: number;
  video: ParsedStream;
  audio: ParsedStream;
  /** Permanent relative /api/v1/debrid/playback/... path for video. */
  videoPath: string;
  /** Permanent relative /api/v1/debrid/playback/... path for audio. */
  audioPath: string;
  audioTrackIndex: number;
  audioLanguage: string;
  label: string;
  presetId: string;
  presetName: string;
  presetIndex: number;
  videoHeight?: number;
  videoDurationSec?: number;
  audioDurationSec?: number;
  videoFilename?: string;
  audioFilename?: string;
  audioTrack?: MuxAudioTrackDetails;
  requireSyncConfirm?: boolean;
  audioTranscode?: MuxAudioTranscode;
  secondaryAudio?: MuxSecondaryAudio;
}

let loadedMap: Map<string, SavedConfirmedPair> | null = null;
let loadedFilePath: string | null = null;
let writeQueue: Promise<void> = Promise.resolve();

function cacheFilePath(): string {
  return path.join(muxHlsCacheDir(), CACHE_FILENAME);
}

async function ensureLoaded(): Promise<Map<string, SavedConfirmedPair>> {
  const filePath = cacheFilePath();
  if (loadedMap && loadedFilePath === filePath) return loadedMap;
  const map = new Map<string, SavedConfirmedPair>();
  try {
    const raw = await readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    const now = Date.now();
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (
          item &&
          typeof item.key === 'string' &&
          typeof item.videoPath === 'string' &&
          typeof item.audioPath === 'string' &&
          typeof item.savedAt === 'number' &&
          now - item.savedAt <= SAVED_PAIR_TTL_MS
        ) {
          map.set(item.key, item as SavedConfirmedPair);
        }
      }
    }
  } catch {
    // Missing or unreadable file starts empty.
  }
  loadedMap = map;
  loadedFilePath = filePath;
  return map;
}

function schedulePersist(map: Map<string, SavedConfirmedPair>): void {
  const filePath = cacheFilePath();
  const snapshot = [...map.values()]
    .sort((a, b) => b.lastUsedAt - a.lastUsedAt)
    .slice(0, MAX_SAVED_PAIRS);
  writeQueue = writeQueue
    .then(async () => {
      await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
      const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(tmp, JSON.stringify(snapshot), { mode: 0o600 });
      await rename(tmp, filePath);
    })
    .catch((err) => {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'failed to persist confirmed-pairs.json'
      );
    });
}

export function buildConfirmedPairKey(params: {
  userScope?: string;
  type: string;
  id: string;
  preset: StreamMergePreset;
  selfAudioDelivery?: string;
}): string {
  const configSig = createHash('sha256')
    .update(
      JSON.stringify({
        language: params.preset.language,
        minResolution: params.preset.minResolution,
        maxResolution: params.preset.maxResolution,
        videoAddons: params.preset.videoAddons,
        audioAddons: params.preset.audioAddons,
        streamTypes: params.preset.streamTypes,
        filters: params.preset.filters,
        includeOriginalAudio: params.preset.includeOriginalAudio ?? false,
        selfAudioDelivery: params.selfAudioDelivery ?? 'hls',
        require4k: process.env.MUX_REQUIRE_4K ?? '',
        skipNative4k: process.env.MUX_SKIP_NATIVE_4K ?? '',
      })
    )
    .digest('hex')
    .slice(0, 12);
  return `${params.userScope ?? 'default'}|${params.type}|${params.id}|${params.preset.id}|${configSig}`;
}

/**
 * Converts an owned /api/v1/debrid/playback/... URL into a self-contained,
 * stateless, host-independent relative path whose FileInfo is always inline
 * base64 (never expires from fileInfoStore and survives LAN IP changes).
 */
async function toPermanentPlaybackPath(
  url: string | undefined
): Promise<string | undefined> {
  if (!url || !url.includes(PLAYBACK_PATH_PREFIX)) return undefined;
  const target = parsePlaybackUrl(url);
  if (!target) return undefined;
  const decoded = await decodeFileInfo(target.fileInfoRaw);
  if (!decoded) return undefined;

  // Strip tracker URLs on torrents so FileInfo stays compact and permanently inline.
  const compact =
    decoded.type === 'torrent' ? { ...decoded, sources: [] } : decoded;
  const inlineFileInfo = toUrlSafeBase64(JSON.stringify(compact));
  return `${PLAYBACK_PATH_PREFIX}${target.encryptedStoreAuth}/${PLAYBACK_FALLBACK_PLACEHOLDER}/${inlineFileInfo}/${target.metadataId}/${encodeURIComponent(target.filename)}`;
}

function findPlaybackUrl(urls: Array<string | undefined>): string | undefined {
  return urls.find(
    (u): u is string => typeof u === 'string' && u.includes(PLAYBACK_PATH_PREFIX)
  );
}

export async function saveConfirmedPair(params: {
  key: string;
  pair: MuxPair;
  label: string;
  presetId: string;
  presetName: string;
  presetIndex: number;
}): Promise<boolean> {
  if (!persistPairsEnabled()) return false;
  const { pair } = params;
  const videoPlaybackUrl = findPlaybackUrl([
    pair.video.url,
    ...(pair.backupVideos ?? []).map((b) => b.url),
  ]);
  const audioPlaybackUrl = findPlaybackUrl([
    pair.audio.url,
    ...(pair.backupAudios ?? []).map((b) => b.url),
  ]);
  const [videoPath, audioPath] = await Promise.all([
    toPermanentPlaybackPath(videoPlaybackUrl),
    toPermanentPlaybackPath(audioPlaybackUrl),
  ]);
  if (!videoPath || !audioPath) return false;

  const map = await ensureLoaded();
  const now = Date.now();
  const entry: SavedConfirmedPair = {
    key: params.key,
    savedAt: now,
    lastUsedAt: now,
    video: { ...pair.video, url: videoPath },
    audio: { ...pair.audio, url: audioPath },
    videoPath,
    audioPath,
    audioTrackIndex: pair.audioTrackIndex,
    audioLanguage: pair.audioLanguage,
    label: params.label,
    presetId: params.presetId,
    presetName: params.presetName,
    presetIndex: params.presetIndex,
    ...(pair.videoHeight !== undefined ? { videoHeight: pair.videoHeight } : {}),
    ...(pair.videoDurationSec !== undefined
      ? { videoDurationSec: pair.videoDurationSec }
      : {}),
    ...(pair.audioDurationSec !== undefined
      ? { audioDurationSec: pair.audioDurationSec }
      : {}),
    ...(pair.videoFilename ? { videoFilename: pair.videoFilename } : {}),
    ...(pair.audioFilename ? { audioFilename: pair.audioFilename } : {}),
    ...(pair.audioTrack ? { audioTrack: pair.audioTrack } : {}),
    ...(pair.requireSyncConfirm ? { requireSyncConfirm: true } : {}),
    ...(pair.audioTranscode ? { audioTranscode: pair.audioTranscode } : {}),
    ...(pair.secondaryAudio ? { secondaryAudio: pair.secondaryAudio } : {}),
  };

  map.set(params.key, entry);
  if (map.size > MAX_SAVED_PAIRS) {
    const oldest = [...map.entries()].sort(
      (a, b) => a[1].lastUsedAt - b[1].lastUsedAt
    );
    while (map.size > MAX_SAVED_PAIRS && oldest.length > 0) {
      const drop = oldest.shift();
      if (drop) map.delete(drop[0]);
    }
  }
  schedulePersist(map);
  logger.info(
    {
      key: params.key,
      videoFilename: entry.video.filename,
      audioFilename: entry.audio.filename,
      savedPairsCount: map.size,
    },
    'saved confirmed Stream Merge pair to persistent cache'
  );
  return true;
}

export async function getConfirmedPair(
  key: string
): Promise<SavedConfirmedPair | null> {
  if (!persistPairsEnabled()) return null;
  const map = await ensureLoaded();
  const entry = map.get(key);
  if (!entry) return null;
  if (Date.now() - entry.savedAt > SAVED_PAIR_TTL_MS) {
    map.delete(key);
    schedulePersist(map);
    return null;
  }
  entry.lastUsedAt = Date.now();
  return entry;
}

export async function deleteConfirmedPair(key: string): Promise<boolean> {
  const map = await ensureLoaded();
  if (!map.delete(key)) return false;
  schedulePersist(map);
  logger.info(
    { key },
    'evicted stale confirmed Stream Merge pair from persistent cache'
  );
  return true;
}

export function hydrateSavedPair(
  saved: SavedConfirmedPair,
  baseUrl: string
): MuxPair {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const videoUrl = `${cleanBase}${saved.videoPath}`;
  const audioUrl = `${cleanBase}${saved.audioPath}`;
  const rawVTags = saved.video.parsedFile?.visualTags ?? [];
  const hasSeparateDvOrHdr = rawVTags.some(
    (t) => t === 'DV' || t === 'HDR10' || t === 'HDR10+'
  );
  const cleanVTags = [
    ...new Set(
      hasSeparateDvOrHdr ? rawVTags.filter((t) => t !== 'HDR+DV') : rawVTags
    ),
  ];
  const cleanVideo: ParsedStream = {
    ...saved.video,
    url: videoUrl,
    ...(saved.video.parsedFile
      ? { parsedFile: { ...saved.video.parsedFile, visualTags: cleanVTags } }
      : {}),
  };
  return {
    video: cleanVideo,
    audio: { ...saved.audio, url: audioUrl },
    audioTrackIndex: saved.audioTrackIndex,
    audioLanguage: saved.audioLanguage,
    ...(saved.videoHeight !== undefined
      ? { videoHeight: saved.videoHeight }
      : {}),
    ...(saved.videoDurationSec !== undefined
      ? { videoDurationSec: saved.videoDurationSec }
      : {}),
    ...(saved.audioDurationSec !== undefined
      ? { audioDurationSec: saved.audioDurationSec }
      : {}),
    ...(saved.videoFilename ? { videoFilename: saved.videoFilename } : {}),
    ...(saved.audioFilename ? { audioFilename: saved.audioFilename } : {}),
    ...(saved.audioTrack ? { audioTrack: saved.audioTrack } : {}),
    ...(saved.requireSyncConfirm ? { requireSyncConfirm: true } : {}),
    ...(saved.audioTranscode ? { audioTranscode: saved.audioTranscode } : {}),
    ...(saved.secondaryAudio ? { secondaryAudio: saved.secondaryAudio } : {}),
  };
}
