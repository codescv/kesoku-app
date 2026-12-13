import type { RawData } from 'ws';
import type { SttLocation } from '../config';

export type SttMode = 'SMART' | 'VERBATIM';
export type SttSampleRate = 16000 | 8000;

const ALLOWED_LOCATIONS = new Set<SttLocation>(['us', 'eu']);

/**
 * Multi-Regional Endpoint (MREP) WebSocket URL for Vertex AI `v1beta1` LlmBidiService.
 * Strictly allowlists `us` and `eu` (never accepts client-supplied hostnames or locations).
 */
export function vertexBidiUrl(location: SttLocation): string {
  if (!ALLOWED_LOCATIONS.has(location)) {
    throw new Error(`Unsupported Vertex STT location: ${String(location)}`);
  }
  return `wss://aiplatform.${location}.rep.googleapis.com/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent`;
}

export function vertexModelResource(project: string, location: SttLocation, model: string): string {
  if (!ALLOWED_LOCATIONS.has(location)) {
    throw new Error(`Unsupported Vertex STT location: ${String(location)}`);
  }
  return `projects/${project}/locations/${location}/publishers/google/models/${model}`;
}

export interface VertexSetupOptions {
  project: string;
  location: SttLocation;
  model: string;
  mode: SttMode;
  languageCodes: string[];
  customVocabulary: string[];
}

/**
 * First JSON frame (`BidiGenerateContentSetup`) for `gemini-transcribe-live-1`.
 * Explicitly sets `mode` (`SMART` or `VERBATIM`) and never includes unsupported or abusive fields
 * (`sourceText`, `wordTimestamp`, `diarization`).
 */
export function buildVertexSetupFrame(opts: VertexSetupOptions): string {
  const inputAudioTranscription: {
    mode: SttMode;
    languageCodes?: string[];
    customVocabulary?: string[];
  } = {
    mode: opts.mode,
    languageCodes: opts.languageCodes,
  };
  if (opts.customVocabulary.length > 0) {
    inputAudioTranscription.customVocabulary = opts.customVocabulary;
  }
  return JSON.stringify({
    setup: {
      model: vertexModelResource(opts.project, opts.location, opts.model),
      generationConfig: {
        responseModalities: ['TEXT'],
      },
      inputAudioTranscription,
    },
  });
}

/**
 * Streaming PCM audio frame (`BidiGenerateContentRealtimeInput.audio`).
 * Only ONE field of `realtimeInput` is set per proto requirement.
 */
export function buildVertexAudioFrame(sampleRate: SttSampleRate, pcm: Buffer): string {
  return JSON.stringify({
    realtimeInput: {
      audio: {
        mimeType: `audio/pcm;rate=${sampleRate}`,
        data: pcm.toString('base64'),
      },
    },
  });
}

/** End-of-stream flush frame (`BidiGenerateContentRealtimeInput.audioStreamEnd`). */
export function buildVertexAudioStreamEndFrame(): string {
  return JSON.stringify({
    realtimeInput: {
      audioStreamEnd: true,
    },
  });
}

export type VertexServerEvent =
  | { kind: 'setup_complete'; sessionId?: string }
  | { kind: 'activity_start' }
  | { kind: 'activity_end' }
  | { kind: 'interim'; text: string; language?: string }
  | { kind: 'final'; text: string; language?: string }
  | { kind: 'go_away'; timeLeft?: string };

function decodeRawUtf8(data: RawData | string): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data as ArrayBuffer).toString('utf8');
}

/**
 * Parse a `BidiGenerateContentServerMessage` from Vertex AI.
 * Decodes UTF-8 regardless of WebSocket `isBinary` flag because Vertex emits JSON in binary frames.
 */
export function parseVertexServerMessage(raw: RawData | string): VertexServerEvent[] {
  let msg: Record<string, unknown>;
  try {
    const parsed = JSON.parse(decodeRawUtf8(raw));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
    msg = parsed as Record<string, unknown>;
  } catch {
    return [];
  }

  const events: VertexServerEvent[] = [];

  if (msg.setupComplete && typeof msg.setupComplete === 'object') {
    const sc = msg.setupComplete as Record<string, unknown>;
    events.push({
      kind: 'setup_complete',
      ...(typeof sc.sessionId === 'string' ? { sessionId: sc.sessionId } : {}),
    });
  }

  if (msg.voiceActivity && typeof msg.voiceActivity === 'object') {
    const va = msg.voiceActivity as Record<string, unknown>;
    if (va.type === 'ACTIVITY_START') events.push({ kind: 'activity_start' });
    else if (va.type === 'ACTIVITY_END') events.push({ kind: 'activity_end' });
  }

  if (msg.serverContent && typeof msg.serverContent === 'object') {
    const sc = msg.serverContent as Record<string, unknown>;
    if (sc.interimInputTranscription && typeof sc.interimInputTranscription === 'object') {
      const t = sc.interimInputTranscription as Record<string, unknown>;
      events.push({
        kind: 'interim',
        text: typeof t.text === 'string' ? t.text : '',
        ...(typeof t.languageCode === 'string' ? { language: t.languageCode } : {}),
      });
    }
    if (sc.inputTranscription && typeof sc.inputTranscription === 'object') {
      const t = sc.inputTranscription as Record<string, unknown>;
      // Unset/null `text` in SMART mode means the finalized transcript was cleared -> treat as "".
      events.push({
        kind: 'final',
        text: typeof t.text === 'string' ? t.text : '',
        ...(typeof t.languageCode === 'string' ? { language: t.languageCode } : {}),
      });
    }
  }

  if (msg.goAway && typeof msg.goAway === 'object') {
    const ga = msg.goAway as Record<string, unknown>;
    events.push({
      kind: 'go_away',
      ...(typeof ga.timeLeft === 'string' ? { timeLeft: ga.timeLeft } : {}),
    });
  }

  return events;
}
