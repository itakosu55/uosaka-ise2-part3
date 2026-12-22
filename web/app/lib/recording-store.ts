import type { RecorderRole, RecordingSummary } from "./field";
import { createWavHeader } from "./wav";

/**
 * 録音を、端末のブラウザーの中 (IndexedDB) に少しずつ保存する。
 * 途中でページが閉じても、それまでの分は残る。
 */

export interface StoredRecording {
  readonly id: string;
  readonly fileName: string;
  readonly role: RecorderRole;
  readonly createdAtMs: number;
  readonly sampleRate: number;
  readonly channels: number;
  readonly frames: number;
  readonly complete: boolean;
  readonly exported: boolean;
  readonly summary: RecordingSummary | null;
}

const RECORDINGS = "recordings";
const CHUNKS = "chunks";
let opened: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  opened ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("field-recordings", 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(RECORDINGS, { keyPath: "id" });
      request.result.createObjectStore(CHUNKS);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }).catch((error: unknown) => {
    opened = null;
    throw error;
  });
  return opened;
}

async function run<T>(
  mode: IDBTransactionMode,
  work: (recordings: IDBObjectStore, chunks: IDBObjectStore) => IDBRequest<T> | void,
): Promise<T | undefined> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([RECORDINGS, CHUNKS], mode);
    const request = work(tx.objectStore(RECORDINGS), tx.objectStore(CHUNKS));
    tx.oncomplete = () => resolve(request ? request.result : undefined);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

function chunkRange(id: string): IDBKeyRange {
  return IDBKeyRange.bound([id, 0], [id, Infinity]);
}

/** 録音の情報と、続きの音声をまとめて書き込む */
export async function saveRecording(
  recording: StoredRecording,
  chunk?: { readonly index: number; readonly data: Int16Array<ArrayBuffer> },
): Promise<void> {
  await run("readwrite", (recordings, chunks) => {
    recordings.put(recording);
    if (chunk) chunks.put(chunk.data.buffer, [recording.id, chunk.index]);
  });
}

export async function listRecordings(): Promise<StoredRecording[]> {
  const all = await run<StoredRecording[]>("readonly", (recordings) => recordings.getAll());
  return (all ?? []).sort((a, b) => b.createdAtMs - a.createdAtMs);
}

export async function deleteRecording(id: string): Promise<void> {
  await run("readwrite", (recordings, chunks) => {
    recordings.delete(id);
    chunks.delete(chunkRange(id));
  });
}

async function readChunks(id: string): Promise<ArrayBuffer[]> {
  const chunks = await run<ArrayBuffer[]>("readonly", (_, store) => store.getAll(chunkRange(id)));
  return chunks ?? [];
}

export async function readFirstChannel(recording: StoredRecording): Promise<Int16Array> {
  const out = new Int16Array(recording.frames);
  let at = 0;
  for (const buffer of await readChunks(recording.id)) {
    const data = new Int16Array(buffer);
    for (let i = 0; i < data.length && at < out.length; i += recording.channels) {
      out[at++] = data[i]!;
    }
  }
  return out;
}

export async function createWavFile(recording: StoredRecording): Promise<File> {
  const chunks = await readChunks(recording.id);
  const bytes = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const frames = bytes / 2 / recording.channels;
  const header = createWavHeader(recording.sampleRate, recording.channels, frames);
  return new File([header, ...chunks], recording.fileName, { type: "audio/wav" });
}
