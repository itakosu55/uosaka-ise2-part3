import {
  getPlacesDurationSec,
  type FieldLayout,
  type RunRequest,
  type SoundKind,
} from "~/lib/field";
import type { SpeakerId } from "~/lib/signals";
import { SWEEP } from "~/lib/sounds";

export interface Step {
  readonly id: string;
  readonly title: string;
  readonly sound: SoundKind;
  readonly instructions: readonly string[];
  /** 終わった後に見るところ */
  readonly check: string;
  /** 移動端末を、配置図の場所へ順に動かす */
  readonly usesPlaces?: boolean;
  readonly durationSec?: number;
  /** 試験音の条件。スピーカーを 1 台ずつ選んで鳴らす */
  readonly conditions?: readonly string[];
}

export const STEPS: readonly Step[] = [
  {
    id: "silence",
    title: "静かな状態を録る",
    sound: "silence",
    durationSec: 10,
    instructions: [
      "スピーカー 4 台と基準端末を、配置図の位置に置きます。",
      "話すのをやめて、端末にさわらずに待ちます。音は鳴りません。",
    ],
    check: "すべての録音端末に「録音できました」と出れば完了です。",
  },
  {
    id: "reach",
    title: "4 台の音が届くか確かめる",
    sound: "chirp",
    durationSec: 30,
    instructions: [
      "スピーカーの音量を、端末の側も画面の側も最大にします。",
      "移動端末を、スピーカーからいちばん遠い席に置きます。",
    ],
    check:
      "どの録音端末でも 4 台すべてに ○ が付けば、次へ進みます。× があれば、音量とスピーカーの向きを直してもう一度試します。それでもだめなら、部屋の前半分だけを使う配置に変えます。",
  },
  {
    id: "seats",
    title: "席ごとの誤差を測る",
    sound: "chirp",
    usesPlaces: true,
    instructions: [
      "置く場所の横・縦・高さを先に測り、配置図に入力しておきます。",
      "移動端末を場所 1 に置いてから始めます。その後は、画面の合図で次の場所へ移します。",
      "基準端末とスピーカーは動かしません。",
    ],
    check: "移動端末が全部の場所に置けたことと、4 台の ○ を確認します。",
  },
  {
    id: "people",
    title: "人がいる状態で測る",
    sound: "chirp",
    usesPlaces: true,
    instructions: [
      "できるだけ多くの人が席に座り、普段どおりに話します。",
      "移動端末は、前の測定とまったく同じ場所に、同じ順で置きます。",
    ],
    check: "静かなときと比べて、× が増えないかを見ます。",
  },
  {
    id: "sweep",
    title: "何 kHz まで届くか調べる",
    sound: "sweep",
    durationSec: SWEEP.periodSec * 2,
    conditions: ["1 m", "10 m", "5 m", "20 m", "10 m 横向き", "10 m 間に人"],
    instructions: [
      "鳴らすスピーカーと条件を選び、移動端末をその距離に置いて始めます。",
      "時間が足りなければ、全スピーカーの 1 m と 10 m を先に録ります。",
      "聞こえなくても大きな音が出ていることがあります。スピーカーに耳を近づけないでください。",
    ],
    check: "使える高さは、録音を持ち帰ってから調べます。",
  },
  {
    id: "high",
    title: "高い音で位置を測る（時間があれば）",
    sound: "chirp-high",
    usesPlaces: true,
    instructions: [
      "17〜20 kHz の音で、「席ごとの誤差を測る」と同じことをします。",
      "不快に感じる人がいたら、すぐに中止してください。",
    ],
    check: "○ が 3 台以上なら、位置を計算できる可能性があります。",
  },
];

export function createRunRequest(
  step: Step,
  layout: FieldLayout,
  selection: { readonly speakerId: SpeakerId; readonly condition: string; readonly memo: string },
): RunRequest {
  const placeCount = step.usesPlaces ? layout.places.length : 0;
  const isSweep = step.sound === "sweep";
  const label = [
    step.title.replace(/（.*）/, ""),
    isSweep ? `スピーカー${selection.speakerId} ${selection.condition}` : "",
    selection.memo.trim(),
  ]
    .filter((v) => v.length > 0)
    .join(" ")
    .slice(0, 80);
  return {
    step: step.id,
    label,
    sound: step.sound,
    speakerId: isSweep ? selection.speakerId : null,
    durationSec: step.usesPlaces ? getPlacesDurationSec(placeCount) : (step.durationSec ?? 30),
    placeCount,
  };
}
