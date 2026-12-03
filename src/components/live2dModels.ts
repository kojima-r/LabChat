// Live2D モデル定義レジストリ。
//
// このファイルは Cubism SDK に一切依存しないので、App.tsx から静的 import しても
// 安全（Live2DCanvas.tsx は Cubism Core がブラウザ専用グローバルのため動的 import）。
// モデルごとの差異（モーションの並び、表情の実現方法、パラメータ体系、配置）はすべて
// ここの ModelConfig に閉じ込め、Live2DCanvas.tsx 側はモデル非依存に保つ。

import type { ViewTransform } from "../cubism/CubismLive2DModel";
import type { MouthPoint } from "../cubism/vowelMouth";

// ---- LLM / UI から指定できる動作・表情の語彙 ----

export type AvatarMotion =
  | "neutral"
  | "happy"
  | "sad"
  | "surprised"
  | "thinking"
  | "explaining"
  | "greeting"
  | "nod";

export type AvatarExpression =
  | "neutral"
  | "joy"
  | "anger"
  | "sorrow"
  | "fun"
  | "surprised"
  | "shy"
  | "troubled";

export type LabeledKey<T extends string> = { key: T; ja: string; en: string };

export const AVATAR_MOTIONS: LabeledKey<AvatarMotion>[] = [
  { key: "neutral", ja: "通常", en: "neutral" },
  { key: "happy", ja: "喜ぶ", en: "happy" },
  { key: "sad", ja: "悲しむ", en: "sad" },
  { key: "surprised", ja: "驚く", en: "surprised" },
  { key: "thinking", ja: "考える", en: "thinking" },
  { key: "explaining", ja: "説明する", en: "explaining" },
  { key: "greeting", ja: "あいさつ", en: "greeting" },
  { key: "nod", ja: "うなずく", en: "nod" },
];

export const AVATAR_EXPRESSIONS: LabeledKey<AvatarExpression>[] = [
  { key: "neutral", ja: "通常", en: "neutral" },
  { key: "joy", ja: "喜", en: "joy" },
  { key: "anger", ja: "怒", en: "anger" },
  { key: "sorrow", ja: "哀", en: "sorrow" },
  { key: "fun", ja: "楽", en: "fun" },
  { key: "surprised", ja: "驚き", en: "surprised" },
  { key: "shy", ja: "照れ", en: "shy" },
  { key: "troubled", ja: "困り", en: "troubled" },
];

// ---- モデル定義 ----

/**
 * model3.json の Motions グループ名 + その中のインデックス。
 *
 * `layer` と `loop` は「ベンダーがそのモーションをどう作ったか」を表す。
 * riken-live2d-controller 0.1.1 の isOneShotAction / isLoopingPose に対応:
 *   - action   … 素のポーズ→動作→素のポーズ の往復。重ねて再生し、終わったら落とす
 *   - foreground … 最終フレームで止まる保持ポーズ（loop:true のものだけ回し続ける）
 */
export type FileMotionEntry = {
  group: string;
  index: number;
  speed?: number;
  layer?: "foreground" | "action";
  loop?: boolean;
};

/** 形態（riken モデルの 通常/五感）。形態を持たないモデルでは undefined。 */
export type AvatarFormDef = { key: string; ja: string; en: string };

export type ModelConfig = {
  id: string;
  ja: string;
  en: string;
  /** model3.json の URL（public/ 配下の絶対パス） */
  settingsUrl: string;
  /**
   * model3.json をそのまま Framework に渡せないモデル用のインメモリ補正。
   * ベンダー提供ファイルには手を入れず、読み込み時にだけ直す。
   */
  patchSettings?: (json: Record<string, unknown>) => Record<string, unknown>;
  /** 画面への収め方。scale は「キャンバスに収まる大きさ」を 1 とした倍率、offset は NDC。 */
  view: ViewTransform;
  /**
   * 論文などの画像ウィンドウを出している間の収め方。
   * 画像が画面右側を占めるので、アバターを小さくしたり左へ寄せたりしたいときに使う。
   * 省略すると view と同じ（＝画像の有無で変えない）。
   */
  viewWithImage?: ViewTransform;
  /** 形態を持つモデルのみ */
  forms?: AvatarFormDef[];
  /**
   * 既定の形態。起動時・モデル切り替え時に加え、画像を閉じたときや
   * avatar_category を持たない画像を出したときの戻り先でもある。
   */
  defaultForm?: string;
  /** まばたきを自前で駆動するか（ベンダーがまばたきを用意していないモデル向け） */
  manualBlink: boolean;
  /** マウス追従で視線と体を動かすか（ParamAngleX 等の標準パラメータを持つモデルのみ） */
  mouseTracking: boolean;
  /**
   * 母音リップシンクの「休み」の口。省略すると vowelMouth.ts の REST（Form -1 の「－」）。
   * ParamMouthForm が「への字〜笑顔」の軸になっているモデルでは Form -1 が不機嫌な口に
   * なるので、そういうモデルはここで上書きする。
   */
  lipSyncRest?: MouthPoint;
  /**
   * 背景で回し続ける待機ループ。持たないモデルは undefined。
   *
   * ベンダーは 通常用 / 五感用 の2本を用意している。0.1.1 からは切り替えではなく
   * **両方を常時・同位相で回し、overlay の重みだけを動かす**方式になった
   * （止めて張り替えると位相が跳ぶため）。`mixForForm` がその重みを決める。
   */
  idle?: {
    base: FileMotionEntry;
    overlay: FileMotionEntry;
    mixForForm: (formKey: string) => number;
  };
  /**
   * 形態の切り替えに使う遷移モーション（0.1.1 のモデルで追加された `<from>_To_<to>`）。
   * 無ければ行き先の形態モーションを直接再生する。
   */
  resolveFormTransition?: (fromKey: string, toKey: string) => FileMotionEntry | null;
  /** 最後まで再生しきるまで次を受け付けないモーション名（ベンダーのワンアクション） */
  lockedActions?: readonly string[];
  /** AvatarMotion → 単発アクションとして再生するモーション。無ければ null */
  resolveMotion: (motion: AvatarMotion, formKey: string) => FileMotionEntry | null;
  /** AvatarExpression → .exp3.json の Name。exp3 を持たないモデルは undefined */
  resolveExpression?: (expression: AvatarExpression) => string | null;
  /** exp3 を持たないモデル向け: AvatarExpression → 前景の保持ポーズとなるモーション */
  resolveExpressionMotion?: (expression: AvatarExpression, formKey: string) => FileMotionEntry | null;
};

// ---------- Haru（Cubism 公式サンプルモデル） ----------

// model3.json の Avatar グループ配列順。m01=0, m02=1, … m26=25。
// speed: 1.0 = 等速, 0.5 = 半分の速さ, 2.0 = 2倍速
const HARU_MOTION_MAP: Partial<Record<AvatarMotion, FileMotionEntry>> = {
  happy:      { group: "Avatar", index: 7,  speed: 1.5 },  // m08: 深くれい (4.6s)
  sad:        { group: "Avatar", index: 2,  speed: 1.2 },  // m03: 腕を組んで不服そう (4.6s)
  surprised:  { group: "Avatar", index: 9,  speed: 1.8 },  // m10: 大きくのけぞる (5.5s)
  thinking:   { group: "Avatar", index: 19, speed: 1.5 },  // m20: 考えるポーズ (6.0s)
  explaining: { group: "Avatar", index: 5,  speed: 1.5 },  // m06:
  greeting:   { group: "Avatar", index: 13, speed: 1.5 },  // m14: お辞儀してから顔を上げる (3.0s)
  nod:        { group: "Avatar", index: 0,  speed: 1.5 },  // m01: 短くうなずく (2.9s)
};

// Haru の .exp3.json（F01〜F08）を意味のある名前に割り当てたもの。
// 中身は expressions/*.exp3.json を確認して決めた:
//   F01 口角を少し上げる / F02 眉を下げて口を開く（叫び） / F03 眉をひそめて口をへの字
//   F04 目を細めて眉を下げる / F05 目を閉じた笑顔 / F06 目を見開いて眉を上げる
//   F07 ParamTere（照れ） / F08 軽く困った顔
// F02 は今の語彙に対応するものが無いため未使用。
const HARU_EXPRESSION_MAP: Partial<Record<AvatarExpression, string>> = {
  joy: "F05",
  anger: "F03",
  sorrow: "F04",
  fun: "F01",
  surprised: "F06",
  shy: "F07",
  troubled: "F08",
};

const haruConfig: ModelConfig = {
  id: "haru",
  ja: "Haru（公式サンプル）",
  en: "Haru (official sample)",
  settingsUrl: "/assets/models/Haru/Haru.model3.json",
  view: { scale: 0.9, offsetX: 0, offsetY: 0 },
  // 画像表示中の値。まずは通常時と同じにしてあるので、デバッグパネルで詰めてここに書き戻す
  viewWithImage: { scale: 0.9, offsetX: 0, offsetY: 0 },
  // まばたきは自前（Framework の CubismEyeBlink は使わず、デモと同じカーブで駆動する）。
  // 前景モーション再生中は抑止するので、目を動かす Avatar モーションとは喧嘩しない。
  manualBlink: true,
  // Haru は ParamAngle* / ParamEyeBall* / ParamBodyAngle* を持つのでマウス追従できる
  mouseTracking: true,
  // Haru の ParamMouthForm は「への字(-1)〜笑顔(+1)」なので、休みは中立(0)にする
  lipSyncRest: { form: 0, open: 0 },
  // Idle グループは空にしてある（memo.txt 参照）ので背景ループは無し
  resolveMotion: (motion) => HARU_MOTION_MAP[motion] ?? null,
  resolveExpression: (expression) => HARU_EXPRESSION_MAP[expression] ?? null,
};

// ---------- Live2D（理研向けベンダーモデル / 20261009 納品） ----------
//
// riken-live2d-controller 0.1.1 が対象にしているビルド。旧 Live2D_0730 からの違い:
//   - `<from>_To_<to>` の **形態間遷移モーション30本**が追加された（6形態の順序対すべて）
//   - 嗅覚(kyuukaku) にも surprise が入った（0730 には無く、ここで場合分けしていた）
//   - model3.json から **Motions が丸ごと消えた**。モーションはファイル名で引く前提になり、
//     ディレクトリも motions/ → motion/ に変わった
//   - moc3 はバージョン5（0730 はバージョン6）。Core 6 はどちらも読める
//
// 0730 から引き継いでいるベンダーの癖:
//   - .exp3.json を持たない。喜/怒/哀/楽は「形態ごとの全身モーション」
//   - あいさつ/驚き/説明/考える の4ポーズは五感5形態にだけ存在し、通常(default)には無い
//   - 喜怒哀楽の命名だけ非対称: 五感は `<form>_<emotion>`、通常は `default_face_<emotion>`
//   - EyeBlink / LipSync グループが空 → まばたきとリップシンクはフロント側で駆動する

const RIKEN_MOTION_DIR = "motion";

const RIKEN_FORMS: AvatarFormDef[] = [
  { key: "default", ja: "通常", en: "normal" },
  { key: "syokkaku", ja: "触覚", en: "touch" },
  { key: "shikaku", ja: "視覚", en: "sight" },
  { key: "mikaku", ja: "味覚", en: "taste" },
  { key: "kyuukaku", ja: "嗅覚", en: "smell" },
  { key: "tyoukaku", ja: "聴覚", en: "hearing" },
];

const RIKEN_FORM_KEYS = new Set(RIKEN_FORMS.map((f) => f.key));
const RIKEN_IDLE_DEFAULT = "default_idle";
const RIKEN_IDLE_SENSES = "senses_idle";

const RIKEN_EMOTIONS = ["ki", "do", "ai", "raku"] as const;
const RIKEN_POSES = ["greeting", "surprise", "teach", "think"] as const;

type RikenEmotion = (typeof RIKEN_EMOTIONS)[number];
type RikenPose = (typeof RIKEN_POSES)[number];

/** 喜怒哀楽のモーション名。通常形態だけ `_face_` が挟まるベンダーの非対称に対応。 */
function rikenEmotionKey(formKey: string, emotion: RikenEmotion): string {
  return formKey === "default" ? `default_face_${emotion}` : `${formKey}_${emotion}`;
}

/** 五感形態にだけ存在するポーズ。通常形態では null（ベンダーが用意していない）。 */
function rikenPoseKey(formKey: string, pose: RikenPose): string | null {
  // 20261009 納品で嗅覚にも surprise が入ったので、ここでの例外は無くなった
  return formKey === "default" ? null : `${formKey}_${pose}`;
}

/** 未知の形態キーが来たら初期形態へ寄せる。 */
function normalizeRikenForm(formKey: string): string {
  return RIKEN_FORM_KEYS.has(formKey) ? formKey : "shikaku";
}

/**
 * このビルドが同梱するモーションファイル名を列挙する。
 *
 * 20261009 の model3.json は FileReferences.Motions を持たないので（Moc / Textures /
 * DisplayInfo のみ）、ベンダーの命名規則から組み立ててインメモリで補う。
 * 生成結果が motion/ の実ファイル83件と一致することは確認済み。
 */
function rikenMotionKeys(): string[] {
  const keys = new Set<string>(["nod", RIKEN_IDLE_DEFAULT, RIKEN_IDLE_SENSES]);
  for (const form of RIKEN_FORMS) {
    keys.add(form.key); // その形態の素の立ち姿
    for (const emotion of RIKEN_EMOTIONS) keys.add(rikenEmotionKey(form.key, emotion));
    for (const pose of RIKEN_POSES) {
      const key = rikenPoseKey(form.key, pose);
      if (key) keys.add(key);
    }
    // 形態間遷移（行き先ごとに1本）
    for (const to of RIKEN_FORMS) if (to.key !== form.key) keys.add(`${form.key}_To_${to.key}`);
  }
  return [...keys];
}

/** model3.json に Motions が無いので、ファイル名ひとつを1グループとして流し込む。 */
function rikenMotionGroups(): Record<string, { File: string }[]> {
  const groups: Record<string, { File: string }[]> = {};
  for (const key of rikenMotionKeys()) {
    groups[key] = [{ File: `${RIKEN_MOTION_DIR}/${key}.motion3.json` }];
  }
  return groups;
}

/** あいさつ／驚きは最後まで再生しきる（ベンダーのワンアクション）。うなずきは割り込み可。 */
const RIKEN_LOCKED_ACTIONS: string[] = RIKEN_FORMS.filter((f) => f.key !== "default").flatMap((f) => [
  `${f.key}_greeting`,
  `${f.key}_surprise`,
]);

const rikenConfig: ModelConfig = {
  id: "riken",
  ja: "Live2D（理研モデル 20261009）",
  en: "Live2D (RIKEN model, 20261009)",
  settingsUrl: "/assets/models/Live2D/Live2D.model3.json",
  patchSettings: (json) => ({
    ...json,
    FileReferences: {
      ...(json.FileReferences as Record<string, unknown>),
      Motions: rikenMotionGroups(),
    },
  }),
  view: { scale: 0.9, offsetX: 0, offsetY: 0 },
  // 画像表示中の値。まずは通常時と同じにしてあるので、デバッグパネルで詰めてここに書き戻す
  viewWithImage: { scale: 0.9, offsetX: 0, offsetY: 0 },
  forms: RIKEN_FORMS,
  // 何も提示していないときの立ち姿は 通常。画像（manifest の avatar_category）が
  // 五感形態を要求したときだけそちらへ移り、閉じたら 通常 へ戻る。
  // 注意: ベンダーは 通常 に あいさつ/驚き/説明/考える を用意していないので、
  // この形態でいる間その4モーションは無効になる（喜怒哀楽・うなずきは効く）。
  defaultForm: "default",
  // EyeBlink グループが空でベンダーもまばたきを付けていないため自前で駆動する
  manualBlink: true,
  // Haru 系のパラメータ名（ParamAngle*/ParamEyeBall*）を持たないので視線追従はしない
  mouseTracking: false,
  lockedActions: RIKEN_LOCKED_ACTIONS,
  // 待機ループ2本を常時回し、五感形態では senses 側の重みを1へ寄せる
  idle: {
    base: { group: RIKEN_IDLE_DEFAULT, index: 0 },
    overlay: { group: RIKEN_IDLE_SENSES, index: 0 },
    mixForForm: (formKey) => (normalizeRikenForm(formKey) === "default" ? 0 : 1),
  },
  resolveFormTransition: (fromKey, toKey) => {
    const from = normalizeRikenForm(fromKey);
    const to = normalizeRikenForm(toKey);
    if (from === to) return null;
    return { group: `${from}_To_${to}`, index: 0, layer: "foreground" };
  },
  resolveMotion: (motion, formKey) => {
    const form = normalizeRikenForm(formKey);
    const pose = (p: RikenPose, entry: Omit<FileMotionEntry, "group" | "index">) => {
      const key = rikenPoseKey(form, p);
      return key ? { group: key, index: 0, ...entry } : null;
    };
    switch (motion) {
      // 形態遷移モーション = その形態の素の立ち姿に戻る
      case "neutral": return { group: form, index: 0, layer: "foreground" };
      case "happy": return { group: rikenEmotionKey(form, "ki"), index: 0, layer: "foreground" };
      case "sad": return { group: rikenEmotionKey(form, "ai"), index: 0, layer: "foreground" };
      // あいさつ／驚き／うなずき はベンダーがワンアクションとして作っている
      case "surprised": return pose("surprise", { layer: "action" });
      case "greeting": return pose("greeting", { layer: "action" });
      case "nod": return { group: "nod", index: 0, layer: "action" };
      // 説明は1回再生して最終フレームで止める。0.1.1 で「ループさせると
      // 指差しの 0→1 ランプが 0.63 秒ごとに戻ってカクつく」ためループをやめた。
      case "explaining": return pose("teach", { layer: "foreground", loop: false });
      // 考える は差し替えられるまで回し続ける保持ポーズ
      case "thinking": return pose("think", { layer: "foreground", loop: true });
      default: return null;
    }
  },
  resolveExpressionMotion: (expression, formKey) => {
    const form = normalizeRikenForm(formKey);
    switch (expression) {
      // 表情なし = その形態の素の立ち姿。背景の待機ループは別レイヤーで回り続ける。
      case "neutral": return { group: form, index: 0, layer: "foreground" };
      case "joy": return { group: rikenEmotionKey(form, "ki"), index: 0, layer: "foreground" };
      case "anger": return { group: rikenEmotionKey(form, "do"), index: 0, layer: "foreground" };
      case "sorrow": return { group: rikenEmotionKey(form, "ai"), index: 0, layer: "foreground" };
      case "fun": return { group: rikenEmotionKey(form, "raku"), index: 0, layer: "foreground" };
      // 照れ / 困り / 驚き はベンダーが「保持できる表情」として用意していない
      default: return null;
    }
  },
};

// ---------- レジストリ ----------

export const AVATAR_MODELS: ModelConfig[] = [haruConfig, rikenConfig];

export const DEFAULT_MODEL_ID = haruConfig.id;

export function getModelConfig(id: string | null | undefined): ModelConfig {
  return AVATAR_MODELS.find((m) => m.id === id) ?? haruConfig;
}

/** 画像の有無に応じた表示パラメータの初期値。viewWithImage が無ければ view と同じ。 */
export function viewsOf(config: ModelConfig): { normal: ViewTransform; withImage: ViewTransform } {
  return { normal: config.view, withImage: config.viewWithImage ?? config.view };
}

/** そのモデルの既定形態（起動時の形態であり、画像を閉じたときの戻り先）。形態を持たないモデルは空文字。 */
export function defaultFormOf(config: ModelConfig): string {
  return config.defaultForm ?? config.forms?.[0]?.key ?? "";
}

/**
 * manifest.json の `avatar_category` を、そのモデルの形態キーに解決する。
 *
 * 形態を持たないモデル（Haru）や、綴りの合わない値は null を返して無視する
 * ― manifest は人手で編集するファイルなので、不正な値でも落とさない。
 * キーのほか日本語名（「視覚」）・英語名（"sight"）でも引けるようにしてあるのは
 * 同じ理由で、"shikaku" という内部表記だけを強制しないため。
 */
export function resolveFormKey(
  config: ModelConfig,
  value: string | null | undefined,
): string | null {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (raw === "") return null;
  const lower = raw.toLowerCase();
  const hit = config.forms?.find(
    (f) => f.key.toLowerCase() === lower || f.ja === raw || f.en.toLowerCase() === lower,
  );
  return hit ? hit.key : null;
}
