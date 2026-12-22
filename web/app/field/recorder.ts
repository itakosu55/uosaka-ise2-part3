import {
  getRecordingFileName,
  isRunActive,
  type RecorderInfo,
  type RecorderRole,
  type RecordingSummary,
  type Run,
} from "~/lib/field";
import { checkHearing } from "~/lib/hearing";
import type { ClientMessage } from "~/lib/protocol";
import { deleteRecording, readFirstChannel, saveRecording, type StoredRecording } from "~/lib/recording-store";
import { getPositioningSignals } from "~/lib/sounds";
import { TimelineWatch } from "~/lib/timeline";
import type { ClassroomClient } from "./client";
import type { Mic, MicChunk } from "./mic";

// 最後の音の残響まで録る
const TAIL_MS = 1500;
// 約 2 秒ごとに端末へ書き込む
const CHUNKS_PER_WRITE = 24;

interface Session {
  run: Run;
  recording: StoredRecording;
  pending: Int16Array<ArrayBuffer>[];
  writes: number;
  /** 最初のサンプルの、サーバーの時計での時刻 */
  firstSampleServerMs: number | null;
  peak: number;
  clipped: number;
  timeline: TimelineWatch | null;
  finishing: boolean;
}

export interface RecorderSnapshot {
  readonly info: RecorderInfo;
  readonly levelDb: number;
  readonly channels: number;
  readonly sampleRate: number;
  readonly lastSummary: RecordingSummary | null;
}

function toDb(amplitude: number): number {
  return Math.round(20 * Math.log10(Math.max(amplitude, 1e-5)));
}

/** 進行役の指示に合わせて録音し、終わったら結果をサーバーに知らせる */
export class FieldRecorder {
  private snapshot: RecorderSnapshot;
  private readonly listeners = new Set<() => void>();
  private session: Session | null = null;
  private handledRunId: string | null = null;
  private latestRun: Run | null = null;
  private writing: Promise<void> = Promise.resolve();

  constructor(
    private readonly mic: Mic,
    identity: { deviceId: string; name: string; role: RecorderRole },
    private readonly getClient: () => ClassroomClient,
  ) {
    this.snapshot = {
      info: { ...identity, state: "ready", runId: null, detail: null },
      levelDb: -100,
      channels: 0,
      sampleRate: 0,
      lastSummary: null,
    };
    mic.onChunk = (chunk) => this.receive(chunk);
    mic.onLost = () => this.fail("マイクが使えなくなりました。参加し直してください");
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = (): RecorderSnapshot => this.snapshot;

  /** 今の状態を知らせるメッセージ。つなぎ直したときにも送る */
  createMessage(): ClientMessage {
    const { info, lastSummary } = this.snapshot;
    return {
      type: "recorder",
      recorder: info,
      summary: info.state === "saved" ? lastSummary : null,
    };
  }

  /** サーバーから届いた最新の測定に合わせる */
  follow(run: Run | null): void {
    this.latestRun = run;
    const session = this.session;
    if (session) {
      if (run?.id === session.run.id) session.run = run;
      // 音を出す前に次の測定へ移ったなら、待っても終わらない。音を出した後なら、最後まで録る
      const abandoned =
        run !== null && run.id !== session.run.id && session.run.startAtServerMs === null;
      if (session.run.cancelled || abandoned) void this.finish(session);
      return;
    }
    const now = this.getClient().serverNow();
    if (!run || run.id === this.handledRunId || now === null) return;
    if (!isRunActive(run, now) || !run.expected.includes(this.snapshot.info.deviceId)) return;
    this.begin(run);
  }

  dispose(): void {
    if (this.session) void this.finish(this.session);
    this.mic.close();
  }

  private begin(run: Run): void {
    const { name, role } = this.snapshot.info;
    this.handledRunId = run.id;
    this.session = {
      run,
      recording: {
        // 途中でページを開き直したときに、前の録音へ上書きしない
        id: `${run.id}:${Date.now()}`,
        fileName: getRecordingFileName(run, role, name),
        role,
        createdAtMs: Date.now(),
        sampleRate: 0,
        channels: 0,
        frames: 0,
        complete: false,
        exported: false,
        summary: null,
      },
      pending: [],
      writes: 0,
      firstSampleServerMs: null,
      peak: 0,
      clipped: 0,
      timeline: null,
      finishing: false,
    };
  }

  private receive(chunk: MicChunk): void {
    const { channels, sampleRate } = chunk;
    this.update({ levelDb: toDb(chunk.peak), channels, sampleRate });
    const session = this.session;
    if (!session || session.finishing) return;

    const frames = chunk.data.length / channels;
    const now = this.getClient().serverNow();
    if (session.firstSampleServerMs === null) {
      session.firstSampleServerMs =
        now === null ? null : now - (frames / sampleRate) * 1000;
      this.report("recording");
    }
    session.timeline ??= new TimelineWatch(sampleRate);
    session.timeline.add(frames, chunk.endMs);
    session.recording = {
      ...session.recording,
      channels,
      sampleRate,
      frames: session.recording.frames + frames,
    };
    session.peak = Math.max(session.peak, chunk.peak);
    session.clipped += chunk.clipped;
    session.pending.push(chunk.data);
    if (session.pending.length >= CHUNKS_PER_WRITE) this.write(session);

    const { stopAtServerMs } = session.run;
    if (now !== null && stopAtServerMs !== null && now >= stopAtServerMs + TAIL_MS) {
      void this.finish(session);
    }
  }

  private write(session: Session): void {
    const total = session.pending.reduce((sum, d) => sum + d.length, 0);
    const data = new Int16Array(total);
    let at = 0;
    for (const part of session.pending) {
      data.set(part, at);
      at += part.length;
    }
    session.pending = [];
    const { recording } = session;
    const index = session.writes++;
    this.writing = this.writing
      .then(() => saveRecording(recording, { index, data }))
      .catch(() => {
        if (this.session === session) {
          this.fail("端末に保存できません。空き容量を確認してください");
        }
      });
  }

  private async finish(session: Session): Promise<void> {
    if (session.finishing) return;
    session.finishing = true;
    await this.store(session);
    // 保存している間に、次の測定が始まっていることがある
    this.follow(this.latestRun);
  }

  private async store(session: Session): Promise<void> {
    const { run, recording } = session;
    if (run.startAtServerMs === null) {
      // 音を出す前に中止した
      await this.writing;
      await deleteRecording(recording.id).catch(() => undefined);
      this.session = null;
      this.report("ready", null);
      return;
    }

    this.report("saving");
    if (session.pending.length > 0) this.write(session);
    await this.writing;
    if (this.session !== session) return;
    try {
      const summary = await this.summarize(session);
      await saveRecording({ ...recording, complete: !run.cancelled, summary });
      this.session = null;
      this.update({ lastSummary: summary });
      this.report("saved");
    } catch {
      this.fail("録音の保存に失敗しました");
    }
  }

  private async summarize(session: Session): Promise<RecordingSummary> {
    const { run, recording, firstSampleServerMs } = session;
    const { sampleRate, channels, frames } = recording;
    let hearing: RecordingSummary["hearing"] = null;
    if (
      (run.sound === "chirp" || run.sound === "chirp-high") &&
      firstSampleServerMs !== null &&
      run.startAtServerMs !== null
    ) {
      hearing = checkHearing(
        await readFirstChannel(recording),
        sampleRate,
        (run.startAtServerMs - firstSampleServerMs) / 1000,
        run.durationSec,
        getPositioningSignals(run.sound),
      );
    }
    return {
      durationSec: Math.round((frames / sampleRate) * 10) / 10,
      sampleRate,
      channels,
      peakDb: toDb(session.peak),
      clippedSamples: session.clipped,
      gaps: session.timeline?.jumps ?? 0,
      hearing,
    };
  }

  private fail(detail: string): void {
    this.session = null;
    this.update({ info: { ...this.snapshot.info, state: "error", detail } });
    this.getClient().send(this.createMessage());
  }

  private report(state: RecorderInfo["state"], runId = this.handledRunId): void {
    this.update({ info: { ...this.snapshot.info, state, runId, detail: null } });
    this.getClient().send(this.createMessage());
  }

  private update(change: Partial<RecorderSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...change };
    for (const listener of this.listeners) listener();
  }
}
