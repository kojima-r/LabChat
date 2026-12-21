import { useEffect, useRef, useState, type CSSProperties } from "react";
import "./App.css";
import TodoPanel from "./components/TodoPanel";
import ConnectionsPanel from "./components/ConnectionsPanel";
import { decodeVowelTimelineHeader } from "./cubism/vowelMouth";
import { sameViewTransform } from "./cubism/viewTween";
import {
  connectArrayX,
  describeArrayXMeta,
  type ArrayXConnection,
  type ArrayXUtteranceMeta,
} from "./arrayx";
import type { LipSyncTimeline } from "./components/Live2DCanvas";
import {
  AVATAR_EXPRESSIONS,
  AVATAR_MODELS,
  AVATAR_MOTIONS,
  DEFAULT_MODEL_ID,
  defaultFormOf,
  getModelConfig,
  resolveFormKey,
  viewsOf,
  type AvatarExpression,
  type AvatarMotion,
} from "./components/live2dModels";
//import reactLogo from "./assets/react.svg";
//import viteLogo from "/vite.svg";

const disableLive2D=false

/** 字幕オーバーレイの基本カラー。AI は薄いグレー地にこの色、ユーザーはこの色地に白文字。 */
const SUBTITLE_COLOR = "#ED8F26";

/** AI 側の地色。壁紙(bg01)がほぼ白なので、白だと沈む。薄いグレーで浮かせる。 */
const SUBTITLE_BG = "#ececec";

/**
 * 背景と枠の不透明度。文字には掛けない（読みやすさを落とさないため）。
 *
 * 色を個別に rgba にするのではなく、背景・枠・しっぽを描いた1枚のレイヤーに
 * まとめて opacity を掛けている。個別に半透明にすると、しっぽと吹き出し本体が
 * 重なった部分だけ濃くなり、さらに「しっぽの塗りで下辺の枠線を隠す」細工が
 * 効かなくなって付け根を線が横切ってしまう。
 */
const SUBTITLE_OPACITY = 0.8;

/** 枠線の太さ。AI 側だけ太くして、薄い壁紙の上でも輪郭が立つようにする。 */
const SUBTITLE_BORDER_WIDTH = { assistant: 4, user: 2 };

/** 吹き出しの内側の余白（枠の内から文字まで）。 */
const SUBTITLE_PADDING = { y: 10, x: 18 };

/**
 * 画像ウィンドウの表示パラメータの既定値。
 * scale は基準サイズ（横 45vw / 縦 80vh）に対する倍率、offset は画面サイズに対する割合で
 * 1.0 = 画面の半分ぶん動く。offsetY は上が正（アバターの上下と向きを揃える）。
 */
/**
 * アバターの大きさ・左右・上下（通常時 / 画像表示時）の保存先。
 *
 * この2組はデバッグパネルで実際の見え方を見ながら決めるしかない値なので、
 * 決めたものがリロードで消えると毎回やり直しになる。モデルごとに持つ
 * （モデルが変われば適切な収まりも変わるため）。
 */
const AVATAR_VIEWS_STORAGE_PREFIX = "labchat.avatarViews.";
/** 形態遷移の長さ（秒）。avatarViews と同じく、詰めた値がリロードで消えないように保存する */
const FORM_TRANSITION_STORAGE_PREFIX = "labchat.formTransitionSeconds.";
/** スライダーの範囲（秒）。ベンダー実長は 7.47 秒なので、その上下を取れるようにしてある */
const FORM_TRANSITION_MIN = 0.5;
const FORM_TRANSITION_MAX = 15;
/**
 * ベンダー実長を1度も測れていないときにスライダーが置かれる位置（秒）。
 * この納品物の 30 本はすべて 7.47 秒。実測が届いたらそちらを表示する。
 */
const DEFAULT_FORM_TRANSITION_SECONDS = 7.47;

type AvatarViews = ReturnType<typeof viewsOf>;
type ModelConfigLike = ReturnType<typeof getModelConfig>;

/** 保存値は人手で書き換えられるので、読むたびに形を確かめる。 */
function isViewTransform(v: unknown): v is AvatarViews["normal"] {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return (["scale", "offsetX", "offsetY"] as const).every(
    (k) => typeof o[k] === "number" && Number.isFinite(o[k]),
  );
}

function sameAvatarViews(a: AvatarViews, b: AvatarViews): boolean {
  return sameViewTransform(a.normal, b.normal) && sameViewTransform(a.withImage, b.withImage);
}

/** 保存値があればそれを、無ければレジストリの既定値を返す。壊れていたら既定値。 */
function loadAvatarViews(config: ModelConfigLike): AvatarViews {
  const fallback = viewsOf(config);
  try {
    const raw = localStorage.getItem(AVATAR_VIEWS_STORAGE_PREFIX + config.id);
    if (!raw) return fallback;
    const parsed: unknown = JSON.parse(raw);
    const o = parsed as Record<string, unknown> | null;
    if (!o || !isViewTransform(o.normal) || !isViewTransform(o.withImage)) return fallback;
    return { normal: o.normal, withImage: o.withImage };
  } catch {
    // プライベートモード等で読めないことがある。保存は補助機能なので黙って既定値へ
    return fallback;
  }
}

/** 保存した形態遷移の長さ。null は「ベンダー実長のまま」 */
function loadFormTransitionSeconds(modelId: string): number | null {
  try {
    const raw = localStorage.getItem(FORM_TRANSITION_STORAGE_PREFIX + modelId);
    if (!raw) return null;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < FORM_TRANSITION_MIN || n > FORM_TRANSITION_MAX) return null;
    return n;
  } catch {
    // プライベートモード等で読めないことがある。保存は補助機能なので黙って既定へ
    return null;
  }
}

function saveFormTransitionSeconds(modelId: string, seconds: number | null): void {
  try {
    const key = FORM_TRANSITION_STORAGE_PREFIX + modelId;
    // 既定（ベンダー実長）に戻したら消す。残すと、あとでベンダーの納品物が
    // 差し替わっても古い秒数が勝ってしまう。
    if (seconds === null) localStorage.removeItem(key);
    else localStorage.setItem(key, String(seconds));
  } catch {
    // 書けなくても動作は変えない（その回だけ保存されない）
  }
}

function saveAvatarViews(config: ModelConfigLike, views: AvatarViews): void {
  try {
    const key = AVATAR_VIEWS_STORAGE_PREFIX + config.id;
    // 既定値に戻したときは消す。残しておくと、あとで live2dModels.ts の既定値を
    // 直しても古い保存値が勝ってしまい、変えたつもりが変わらない。
    if (sameAvatarViews(viewsOf(config), views)) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(views));
  } catch {
    // 書けなくても動作は変えない（その回だけ保存されない）
  }
}

const DEFAULT_IMAGE_VIEW = { scale: 1, offsetX: 0, offsetY: 0 };

/**
 * 画像を出しっぱなしにする上限ターン数（安全網）。
 *
 * 閉じるかどうかの判断そのものはモデルの hide_image に任せているが、
 * gpt-5-nano がそれを呼び忘れても画像が永遠に残らないようにする。
 * 1枚の図について何ターンも話し込むことはあるので、やや長めに取ってある。
 */
const IMAGE_MAX_TURNS = 8;

/**
 * バックグラウンドの文献検索が終わっていないか見に行く間隔(ms)。
 *
 * 検索自体が数秒〜十数秒かかるので、これより細かく刻んでも早く届かない。
 * 見に行くのは検索を受け付けてから結果を受け取るまでのあいだだけ。
 */
const PENDING_SEARCH_POLL_MS = 2500;

/** 画像キャプションのタイトル文字サイズ(rem)の既定値。従来の 14px 相当。 */
const DEFAULT_CAPTION_FONT_SIZE = 0.875;

/**
 * キャプション内の文字サイズの比率。スライダーの rem 値にこれを掛ける。
 * 従来の px（タイトル14 / 掲載先・年12 / URL11）の比をそのまま保っている。
 */
const CAPTION_SCALE = { title: 1, ref: 12 / 14, url: 11 / 14 };

/**
 * 画面下部に縦積みするものの位置。下から パネルボタン → ロゴ → ユーザー字幕 の順。
 * 重ならないよう「下のものの高さ + 隙間12px」を積み上げて決めている。
 *   パネルボタン: 高さ約36px（文字14px + 上下padding6px + 枠1px）。中央寄せ
 *   ロゴ: 左下・幅520px。原寸 2085x359 なので高さ約90px
 * ロゴとパネルボタンは横方向に重なりうる（ロゴが画面幅の半分近くを占める）ので、
 * 縦に逃がす必要がある。open はパネルを開いたとき（パネルが画面下半分を占める）。
 * ロゴの幅を変えたら高さが変わるので、この値も計算し直すこと。
 */
const BOTTOM_STACK = {
  panelButton: { open: "52vh", closed: 12 },
  logo: { open: "calc(52vh + 48px)", closed: 60 },
  userSubtitle: { open: "calc(52vh + 150px)", closed: 162 },
};

/** 字幕の最大行数。これを超えた分は末尾を省略する。 */
const SUBTITLE_MAX_LINES = 5;

/**
 * AI 側の吹き出しの上端位置(px)。通常時 / 画像表示時 の2組を持つ。
 *
 * 2組あるのはアバターの表示位置プリセットと同じ理由で、図が出ると画面の右半分が
 * 埋まり、アバターも別の収まりへ動くので、吹き出しの落ち着く高さも変わるため。
 * どちらが効くかの判定（`avatarViewKey`）はアバター側と同じ式を使う。2つの基準が
 * ずれると、図が出た瞬間に片方だけ動くことになる。
 *
 * 単位は vh ではなく px。この値はデバッグパネルで実際の見え方を見ながら決めるもので、
 * 保存先の localStorage はそもそも端末ごとなので、詰めた端末の画面に対する px で
 * 持つほうが素直（vh にすると、合わせた端末では同じ値なのに数字だけ分かりにくくなる）。
 */
const SUBTITLE_TOP_STORAGE_KEY = "labchat.subtitleTops";
const SUBTITLE_TOP_MIN = 0;
const SUBTITLE_TOP_MAX = 600;
const DEFAULT_SUBTITLE_TOPS = { normal: 24, withImage: 24 };
type SubtitleTops = typeof DEFAULT_SUBTITLE_TOPS;

/** 保存値は人手で書き換えられるので、読むたびに形と範囲を確かめる。 */
function isSubtitleTop(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v)
    && v >= SUBTITLE_TOP_MIN && v <= SUBTITLE_TOP_MAX;
}

function loadSubtitleTops(): SubtitleTops {
  try {
    const raw = localStorage.getItem(SUBTITLE_TOP_STORAGE_KEY);
    if (!raw) return DEFAULT_SUBTITLE_TOPS;
    const o: unknown = JSON.parse(raw);
    const r = o as Record<string, unknown> | null;
    if (!r || !isSubtitleTop(r.normal) || !isSubtitleTop(r.withImage)) return DEFAULT_SUBTITLE_TOPS;
    return { normal: r.normal, withImage: r.withImage };
  } catch {
    // プライベートモード等で読めないことがある。保存は補助機能なので黙って既定へ
    return DEFAULT_SUBTITLE_TOPS;
  }
}

function saveSubtitleTops(tops: SubtitleTops): void {
  try {
    // 既定に戻したら消す。残すと、あとで既定値を直しても古い保存値が勝ってしまう
    // （アバターの表示位置プリセットと同じ扱い）。
    if (tops.normal === DEFAULT_SUBTITLE_TOPS.normal
      && tops.withImage === DEFAULT_SUBTITLE_TOPS.withImage) {
      localStorage.removeItem(SUBTITLE_TOP_STORAGE_KEY);
    } else {
      localStorage.setItem(SUBTITLE_TOP_STORAGE_KEY, JSON.stringify(tops));
    }
  } catch {
    // 書けなくても動作は変えない（その回だけ保存されない）
  }
}

/** 字幕1段ぶんの置き場所。上下どちらに出すかは top / bottom を足して決める。 */
const subtitleLayerStyle: CSSProperties = {
  position: "fixed",
  left: "50%",
  transform: "translateX(-50%)",
  zIndex: 30,
  width: "min(90vw, 1000px)",
  pointerEvents: "none",
  textAlign: "center",
};

/**
 * 字幕の吹き出し。文字だけをここで持ち、背景・枠・しっぽは下の skin レイヤーが描く。
 * padding は枠の太さぶん足して、枠の内から文字までの余白を話者間で揃える。
 */
const subtitleBlockStyle = (borderWidth: number): CSSProperties => ({
  position: "relative", // skin（absolute）と しっぽ の基準
  padding: `${SUBTITLE_PADDING.y + borderWidth}px ${SUBTITLE_PADDING.x + borderWidth}px`,
  fontWeight: 600,
  lineHeight: 1.4,
  whiteSpace: "pre-wrap",
});

/**
 * 背景・枠・しっぽを描くレイヤー。文字より下に敷き、これ全体を半透明にする。
 * 配色と枠の太さは話者ごとに上書きする。
 */
const subtitleSkinStyle: CSSProperties = {
  position: "absolute",
  inset: 0,
  borderRadius: 16,
  opacity: SUBTITLE_OPACITY,
  pointerEvents: "none",
};

// AI 側の吹き出しのしっぽ。中央より左の付け根から下へ降り、中央へ向かって曲がる。
// 座標系は <svg> の viewBox（0 0 44 28）で、x=40 の先端が吹き出しの中央に来る。
// しっぽは吹き出しの下辺に 3px 食い込ませて置く（SVG の y=3 が吹き出しの外周）。

/** 塗り。y=0 まで伸ばして、付け根のところだけ吹き出しの下辺の線を隠す。 */
const SUBTITLE_TAIL_FILL = "M2,0 C2,10 6,18 40,25 C22,16 20,8 20,0";

/**
 * 枠線。塗りと同じ曲線を y=5（= 枠の太さ 4px + 食い込み 1px。吹き出しの外周）で切った形。
 * 枠の太さを変えたらこの切り位置も変わるので、de Casteljau で取り直すこと。
 * 同じパスを clip-path で切る手もあるが、切った形をそのまま持つほうが確実。
 * 値は塗りのベジェを de Casteljau で分割して求めたもの。
 */
/**
 * しっぽの位置。吹き出しの**左端**からの距離(px)。
 * アバターが画面左下にいるので、中央基準ではなく左端基準にして、
 * 吹き出しの幅（min(90vw, 1000px)）が変わっても左寄りのままにする。
 * 角丸(16px)とパディングを避けつつ先端がアバターに重なる値。
 */
const SUBTITLE_TAIL_LEFT = 56;

const SUBTITLE_TAIL_STROKE =
  "M2.49,5.00 C4.27,12.73 11.86,19.21 40.00,25.00 C25.74,17.87 21.52,11.37 20.39,5.00";

/**
 * 字幕の本文。行数の上限はここで掛ける。
 * 吹き出し本体に overflow:hidden を付けると、はみ出して置いているしっぽ(<svg>)まで
 * 切り落とされてしまうので、必ずこの内側の要素に閉じ込める。
 */
const subtitleTextStyle: CSSProperties = {
  position: "relative", // 絶対配置の skin より上に出す
  display: "-webkit-box",
  WebkitBoxOrient: "vertical",
  WebkitLineClamp: SUBTITLE_MAX_LINES,
  overflow: "hidden",
};

/** 話者ラベル（AI / You）。 */
const subtitleTagStyle: CSSProperties = {
  opacity: 0.75,
  fontSize: "0.85rem",
  marginRight: 8,
};

// 起動の内訳を測るためのログ。時刻の起点は performance.now() の原点（ページ読み込み開始）で、
// Live2DCanvas の [Live2D +Ns] と同じ物差しなので前後がそのまま繋がる。
function boot(msg: string) {
  console.log(`[Boot +${(performance.now() / 1000).toFixed(2)}s] ${msg}`);
}
boot("App.tsx 評価");

type ImageInfo = {
  id: string;
  filename: string;
  title: string;
  description: string;
  /**
   * この画像を出すときにアバターを変える形態（manifest.json の avatar_category 由来）。
   * 形態キー（"shikaku"）・日本語名（「視覚」）・英語名（"sight"）のいずれでもよい。
   * 形態を持たないモデルや、解決できない値のときは何もしない。
   */
  avatar_category?: string;
  /** 掲載先のジャーナル名・会議名（manifest.json 由来。title とは別に持つ） */
  ref?: string;
  /** その掲載年 */
  year?: number;
  /** 論文など、掲載先がある画像のリンク（manifest.json 由来） */
  url?: string;
  /** その URL の QR コード画像のファイル名（グラフィカルアブストラクトにも焼き込んである） */
  qr?: string;
};

/**
 * /api/chat と /api/chat/pending が返すもの。形は同じで、違うのは届くタイミングだけ
 * （pending はバックグラウンドの文献検索が終わってから届く）。
 *
 * **舞台指示は入っていない。** サーバは返答を返した時点で T を走らせたままにし、
 * こちらは reply をすぐ TTS に流してから stageId で受け取りに行く（StageResult）。
 */
type ChatResult = {
  reply: string;
  /** 舞台指示の引換券。/api/stage/{stageId} で受け取る */
  stageId?: string;
  /** まだ走っている文献検索の件数。> 0 のあいだフロントは結果を拾いに行く */
  pendingSearch?: number;
};

/** /api/stage/{id} が返す舞台指示。発話が始まったあとに届く。 */
type StageResult = {
  image?: ImageInfo;
  hideImage?: boolean;
  motion?: AvatarMotion;
  expression?: AvatarExpression;
};

type ChatMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
  image?: ImageInfo;
  meta?: {
    sttMs?: number;
    chatMs?: number;
    ttsMs?: number;
    /** MicArrayX から来た発話なら、その音源の情報 */
    arrayx?: ArrayXUtteranceMeta;
  };
};

function getMediaStreamFromAudioElement(audio: HTMLAudioElement): MediaStream {
  // Chrome / Edge / Firefox 対応
  const stream =
    (audio as any).captureStream?.() ??
    (audio as any).mozCaptureStream?.();

  if (!stream) {
    throw new Error("captureStream() is not supported in this browser");
  }

  return stream;
}

function App() {
  //
  const [todoRefreshKey, setTodoRefreshKey] = useState(0);
  //
  const [isMicOn, setIsMicOn] = useState(false);
  const [partial, setPartial] = useState("");
  const [finals, setFinals] = useState<string[]>([]);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const messagesRef = useRef<ChatMessage[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [textInput, setTextInput] = useState("");

  const wsRef = useRef<WebSocket | null>(null);
  // MicArrayX の SSE 接続。isMicOn は「音声入力が生きている」の意味で両方の入力に共通、
  // どちらの入力かは inputSource で区別する（停止はどちらも stopMic）。
  const arrayxRef = useRef<ArrayXConnection | null>(null);
  const [inputSource, setInputSource] = useState<"mic" | "arrayx" | null>(null);
  const [arrayxStatus, setArrayxStatus] = useState<string>("");
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const sourceNodeRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);

  const playingRef = useRef(false);
  const audioQueueRef = useRef<string[]>([]);

  const [remoteStream, setRemoteStream] = useState<MediaStream|null>(null);
  // VOICEVOX が返した母音タイムライン（口の形をこれで作る）。英語 TTS では null のまま。
  const [lipSyncTimeline, setLipSyncTimeline] = useState<LipSyncTimeline | null>(null);
  const [displayedImage, setDisplayedImage] = useState<ImageInfo | null>(null);
  // 読み込みに失敗した画像のファイル名。
  // 以前は onError で DOM の style.display を直接書き換えていたが、React は同じ
  // <img> 要素を使い回すため、一度失敗すると display:none が残って2枚目以降が
  // 永久に表示されなくなっていた。React が管理する state で持つ。
  const [failedImages, setFailedImages] = useState<ReadonlySet<string>>(new Set());
  // failedImages の鏡。showImage は非同期のターン処理から呼ばれ、そこでは
  // 登録された当時のレンダーの値しか見えない（messagesRef と同じ理由）。
  // 「読み込みに失敗したから出し直したい」を取りこぼさないために ref で読む。
  const failedImagesRef = useRef<ReadonlySet<string>>(failedImages);
  // 「閉じてから開く」の待ち行列。displayedImage が null になった次のコミットで表示する。
  const [pendingImage, setPendingImage] = useState<ImageInfo | null>(null);
  // displayedImage の鏡。非同期のターン処理の中から同期的に読む必要がある
  // （messagesRef と同じ理由）。用途は2つ: /api/chat に「いま何を出しているか」を
  // 伝えること、そして下の imageTurnsRef と組にして出しっぱなしを検出すること。
  const displayedImageRef = useRef<ImageInfo | null>(null);
  // いまの画像が何ターン画面に残っているか。showImage / hideImage で 0 に戻す。
  const imageTurnsRef = useRef(0);
  const [avatarMotion, setAvatarMotion] = useState<AvatarMotion | null>(null);
  const [avatarExpression, setAvatarExpression] = useState<AvatarExpression | null>(null);
  const [motionPhase, setMotionPhase] = useState("none");
  const [expressionPhase, setExpressionPhase] = useState("none");
  // アバターモデルと形態（デバッグパネルから切り替える。LLM は制御しない）
  const [avatarModelId, setAvatarModelId] = useState<string>(DEFAULT_MODEL_ID);
  const avatarModelConfig = getModelConfig(avatarModelId);
  const [avatarForm, setAvatarForm] = useState<string>(defaultFormOf(avatarModelConfig));
  // avatarForm の鏡。applyForm は非同期のターン処理から呼ばれ、そこから見える
  // avatarForm は**マイクを入れた瞬間のレンダーの値**で固定されている
  // （ws.onmessage は startMic の中で1回だけ張られる）。state を直接読むと
  // 「いまの形態」を誤認して変化を握り潰す（messagesRef / displayedImageRef と同じ理由）。
  const avatarFormRef = useRef(avatarForm);
  // 画面への収め方（Cubism の投影行列に渡す）。モデルごとの既定値をパネルから微調整できる。
  // 表示パラメータは「通常時」と「論文などの画像ウィンドウ表示時」で別に持つ。
  // 画像は画面右側を占めるので、アバターの大きさ・左右・上下を出し分けたい。
  const [avatarViews, setAvatarViews] = useState(() => loadAvatarViews(avatarModelConfig));
  // 形態遷移（ベンダーの <from>_To_<to>）にかける秒数。null はベンダー実長のまま。
  const [formTransitionSeconds, setFormTransitionSeconds] = useState<number | null>(() =>
    loadFormTransitionSeconds(avatarModelId),
  );
  // ベンダー実長。既定で1度流したときに Live2DCanvas が測って知らせてくる。
  const [authoredTransitionSeconds, setAuthoredTransitionSeconds] = useState<number | null>(null);
  // 画像ウィンドウの有無で参照する組を切り替える。
  // デバッグパネルのスライダーも「いま効いている側」を直接いじるので、
  // 画像表示時の値を詰めたいときは実際に画像を出した状態で動かす。
  const avatarViewKey: keyof typeof avatarViews = displayedImage ? "withImage" : "normal";
  const avatarView = avatarViews[avatarViewKey];
  // 画像ウィンドウ自身の大きさ・左右・上下
  const [imageView, setImageView] = useState(DEFAULT_IMAGE_VIEW);
  // キャプション（タイトル・掲載先・URL）の文字サイズ。rem 指定で、内訳は CAPTION_SCALE 比
  const [captionFontSize, setCaptionFontSize] = useState(DEFAULT_CAPTION_FONT_SIZE);
  const [panelVisible, setPanelVisible] = useState(true);
  const [ClientLive2D, setClientLive2D] = useState<any>(null);
  useEffect(() => {
    // ✅ クライアントでだけサブコンポーネントを読み込む
    boot("App マウント");
    if (disableLive2D) return;
    const t0 = performance.now();
    boot("Live2DCanvas の動的 import 開始");
    import("./components/Live2DCanvas.tsx").then((m) => {
      boot(`Live2DCanvas の動的 import 完了 (${Math.round(performance.now() - t0)}ms)`);
      setClientLive2D(() => m.default);
    });
  }, []);

  // barge-in ON/OFF
  const [bargeInEnabled, setBargeInEnabled] = useState(true);
  // 現在再生中の Audio を保持
  const currentAudioRef = useRef<HTMLAudioElement | null>(null);
  // いまの utterance が始まった時刻（delta を最初に受けた瞬間）
  const utteranceStartMsRef = useRef<number | null>(null);
  // 短い相づち判定のしきい値
  const MIN_UTTERANCE_MS = 10;

  type AiPhase =
    | "idle"            // 何もしていない
    | "listening"       // 音声認識中（STT streaming）
    | "thinking"        // Chat 応答生成中
    | "speaking";       // TTS 再生中

  const [aiPhase, setAiPhase] = useState<AiPhase>("idle");
  // aiPhase の鏡。ポーリングの中から「いま喋っているか」を同期的に見るため。
  const aiPhaseRef = useRef<AiPhase>(aiPhase);
  // バックグラウンドで走っている文献検索の件数。> 0 のあいだだけ結果を拾いに行く。
  const [pendingSearchCount, setPendingSearchCount] = useState(0);
  // 最新ターンID（古い非同期処理が state を上書きしないため）
  const turnIdRef = useRef(0);
  // chat/tts の中断用（barge-in でも使える）
  const chatAbortRef = useRef<AbortController | null>(null);
  const ttsAbortRef = useRef<AbortController | null>(null);
  // 舞台指示の取得中断用。発話の裏で走っているので barge-in で止める相手が1つ増える。
  const stageAbortRef = useRef<AbortController | null>(null);
  // ターンごとの「この発話に添える図」。舞台指示と会話ログへの追記はどちらが先に
  // なるか決まっていない（バッチ再生では TTS を取り終えてから追記する）ので、
  // 両方からここを見て取りこぼさないようにする。
  const stageImageByTurnRef = useRef<Map<number, ImageInfo>>(new Map());

  // turnId ごとの計測結果を保持
  type Latency = { sttMs?: number; chatMs?: number; ttsMs?: number; arrayx?: ArrayXUtteranceMeta };
  const latencyByTurnRef = useRef<Map<number, Latency>>(new Map());

  // TTS ストリーミング再生 ON/OFF
  const [ttsStreamingEnabled, setTtsStreamingEnabled] = useState(true);
  // Conversation language toggle
  const [isEnglishConversation, setIsEnglishConversation] = useState(false);
  // 字幕表示 ON/OFF
  const [subtitleEnabled, setSubtitleEnabled] = useState(true);
  // 字幕フォントサイズ（rem）
  const [subtitleFontSize, setSubtitleFontSize] = useState(1.4);
  // AI 側の吹き出しの上端位置(px)。通常時 / 画像表示時 の2組
  const [subtitleTops, setSubtitleTops] = useState<SubtitleTops>(() => loadSubtitleTops());
  // turnId -> TTS streaming の create 時刻
  const ttsStreamStartMsRef = useRef<Map<number, number>>(new Map());

  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  useEffect(() => {
    aiPhaseRef.current = aiPhase;
  }, [aiPhase]);

  // ArrayX 入力中に English conversation を切り替えたら、MicArrayX 側の書き起こし言語も
  // 追従させる。開始時の言語は startArrayX が渡す。effect は最新の render で走るので、
  // ターン処理のように開始時の値に固定されない。
  useEffect(() => {
    arrayxRef.current?.setLanguage(isEnglishConversation ? "en" : "ja");
  }, [isEnglishConversation]);

  useEffect(() => {
    failedImagesRef.current = failedImages;
  }, [failedImages]);

  useEffect(() => {
    avatarFormRef.current = avatarForm;
  }, [avatarForm]);

  /**
   * アバターの表示パラメータを更新して、同時にブラウザへ保存する。
   * パネルからの変更は必ずここを通す（保存を effect でやると、モデル切り替えの
   * コミットで「新しいモデルの id に古い値」を書いてしまう）。
   */
  const updateAvatarViews = (updater: (v: AvatarViews) => AvatarViews) => {
    const next = updater(avatarViews);
    setAvatarViews(next);
    saveAvatarViews(avatarModelConfig, next);
  };

  /** AI 字幕の位置も同じ扱い（更新と保存を1か所にまとめる）。 */
  const updateSubtitleTops = (updater: (t: SubtitleTops) => SubtitleTops) => {
    const next = updater(subtitleTops);
    setSubtitleTops(next);
    saveSubtitleTops(next);
  };

  /** 形態を変える（変化があるときだけ。理由をログに残す） */
  const applyForm = (next: string, why: string) => {
    const current = avatarFormRef.current;
    if (!next || next === current) return;
    console.log(`[Avatar] form "${current}" -> "${next}" (${why})`);
    // 鏡をここで同期的に進める。1ターンの中で showImage と hideImage が続けて
    // 走ることがあり、effect による更新を待っていると2回目が古い値を見る。
    avatarFormRef.current = next;
    setAvatarForm(next);
  };

  /**
   * 画像を表示する。既に何か出ている場合はいったん閉じてから開く。
   * こうすると <img> が必ず作り直され、前の画像の読み込み状態を持ち越さない。
   *
   * 実際の差し替えは下の effect が担う。タイマーで遅延させると
   * React のスケジューラ（MessageChannel）との前後関係がブラウザ依存になるので、
   * 「null がコミットされた次のレンダー」という React 自身のサイクルに乗せる。
   */
  const showImage = (next: ImageInfo) => {
    // すでに同じ画像が出ているなら、張り替えずに何もしない。
    // gpt-5-nano は説明を続けている間にも同じ画像で show_image を呼び直すことがあり、
    // そのたびに「閉じてから開く」が走って <img> が作り直されるので一瞬ちらつく。
    // 読み込みに失敗している場合だけは例外で、出し直して再挑戦させる。
    // 形態は変えない（同じ画像なので変わりようがない）が、出しっぱなしの
    // ターン数は数え直す。まだこの画像の話題が続いているということなので。
    const current = displayedImageRef.current;
    if (
      current &&
      current.id === next.id &&
      current.filename === next.filename &&
      !failedImagesRef.current.has(next.filename)
    ) {
      imageTurnsRef.current = 0;
      return;
    }

    // 明示的に表示し直すときは、過去の失敗は忘れて再挑戦させる
    setFailedImages((prev) => {
      if (!prev.has(next.filename)) return prev;
      const s = new Set(prev);
      s.delete(next.filename);
      return s;
    });
    setDisplayedImage(null); // まず閉じる
    setPendingImage(next); // 閉じ終わったら開く
    displayedImageRef.current = next;
    imageTurnsRef.current = 0;

    // 画像を出して説明を始めるタイミングで、その画像に割り当てられた形態へ切り替える。
    // 形態の切り替えは Live2DCanvas 側でベンダーの <from>_To_<to> 遷移モーションになり、
    // 背景アイドルのブレンドもその尺に合わせて動く（CLAUDE.md の Live2D 節を参照）。
    //
    // avatar_category が無い／解決できない画像では既定形態に戻す。こうすると
    // 「いまの形態 = いま出している画像」が常に成り立ち、前の論文の形態が residue として
    // 残らない（デバッグパネルで選んだ形態も、画像を出した時点で上書きされる）。
    const form = resolveFormKey(avatarModelConfig, next.avatar_category);
    if (!form && next.avatar_category) {
      // 黙って無視すると manifest の綴り間違いに気づけない
      console.warn(
        `[Avatar] manifest の avatar_category "${next.avatar_category}" は `
        + `モデル "${avatarModelConfig.id}" の形態に見つかりません（既定形態に戻します）`,
      );
    }
    applyForm(form ?? defaultFormOf(avatarModelConfig), `image "${next.id}"`);
  };

  /**
   * 画像を閉じる（待っている表示予約も破棄する）。
   * 手動（×ボタン）でも自動（話題が変わった・出しっぱなし）でも必ずここを通し、
   * アバターの形態を既定（riken では 通常）に戻す。形態が変われば
   * Live2DCanvas 側でベンダーの `<from>_To_default` 遷移モーションが流れる。
   */
  const hideImage = (reason = "手動") => {
    setPendingImage(null);
    setDisplayedImage(null);
    displayedImageRef.current = null;
    imageTurnsRef.current = 0;
    applyForm(defaultFormOf(avatarModelConfig), `画像を閉じた（${reason}）`);
  };

  // 閉じ終わった（displayedImage === null）タイミングで、待っている画像を表示する。
  // 意図的な 1 回のカスケードレンダー（閉じる→開く）なのでルールを抑止する。
  useEffect(() => {
    if (pendingImage && displayedImage === null) {
      /* eslint-disable react-hooks/set-state-in-effect */
      setDisplayedImage(pendingImage);
      setPendingImage(null);
      /* eslint-enable react-hooks/set-state-in-effect */
    }
  }, [pendingImage, displayedImage]);

  const markImageFailed = (filename: string) => {
    setFailedImages((prev) => (prev.has(filename) ? prev : new Set(prev).add(filename)));
  };

  // モデルを切り替えたら形態はそのモデルの初期形態に戻す
  useEffect(() => {
    const cfg = getModelConfig(avatarModelId);
    console.log(`[Avatar] model -> "${avatarModelId}" (${cfg.ja}) settings=${cfg.settingsUrl} form=${defaultFormOf(cfg) || "-"}`);
    setAvatarForm(defaultFormOf(cfg));
    setAvatarViews(loadAvatarViews(cfg));
    setFormTransitionSeconds(loadFormTransitionSeconds(avatarModelId));
    setAuthoredTransitionSeconds(null);
  }, [avatarModelId]);

  // ---- アバター デバッグ操作 ----
  // 同じ値を選び直しても再生し直せるよう、いったん null を通す
  const pickMotion = (key: AvatarMotion) => {
    console.log(`[Avatar] panel motion -> "${key}"`, avatarModelConfig.resolveMotion(key, avatarForm));
    if (avatarMotion === key) {
      setAvatarMotion(null);
      window.setTimeout(() => setAvatarMotion(key), 0);
    } else {
      setAvatarMotion(key);
    }
  };
  const pickExpression = (key: AvatarExpression) => {
    console.log(
      `[Avatar] panel expression -> "${key}"`,
      avatarModelConfig.resolveExpression?.(key) ??
        avatarModelConfig.resolveExpressionMotion?.(key, avatarForm),
    );
    if (avatarExpression === key) {
      setAvatarExpression(null);
      window.setTimeout(() => setAvatarExpression(key), 0);
    } else {
      setAvatarExpression(key);
    }
  };
  const resetAvatar = () => {
    console.log("[Avatar] panel reset");
    setAvatarMotion(null);
    setAvatarExpression(null);
  };
  /** そのモデル・形態でその表情が表現できるか（できないものはボタンを無効化する） */
  const isExpressionSupported = (key: AvatarExpression) => {
    if (key === "neutral") return true;
    if (avatarModelConfig.resolveExpression) {
      return avatarModelConfig.resolveExpression(key) !== null;
    }
    if (avatarModelConfig.resolveExpressionMotion) {
      return avatarModelConfig.resolveExpressionMotion(key, avatarForm) !== null;
    }
    return false;
  };
  /** 同様にモーション。ベンダーがそのモデル・形態に用意していないものは選べない */
  const isMotionSupported = (key: AvatarMotion) => {
    if (key === "neutral") return true;
    return avatarModelConfig.resolveMotion(key, avatarForm) !== null;
  };
  const avatarDebugButtonStyle = (active: boolean): React.CSSProperties => ({
    padding: "4px 10px",
    borderRadius: 14,
    border: active ? "1px solid #1565c0" : "1px solid #999",
    background: active ? "#1e88e5" : "#f5f5f5",
    color: active ? "#fff" : "#222",
    cursor: "pointer",
    fontSize: 13,
  });
  const setPhaseSafely = (turnId: number, phase: AiPhase) => {
    // 最新ターン以外は無視
    if (turnId !== turnIdRef.current) return;
    setAiPhase(phase);
  };


  /**
   * 鳴っている音を止めるだけ。**通信は切らない。**
   *
   * 新しい発話を再生する前の後始末にも使うので、ここで進行中の fetch を
   * abort してはいけない。barge-in（= このターン自体を捨てる）との違いがそれで、
   * 両者を1つの関数にしていたために、喋り出すたびに**そのターン自身の**
   * /api/stage の取得が中断され、図・形態・動作・表情が一度も届かなくなっていた。
   */
  const stopAudioPlayback = () => {
    // 非ストリーミング再生停止
    if (currentAudioRef.current) {
      try {
        currentAudioRef.current.pause();
        currentAudioRef.current.currentTime = 0;
      } catch {}
      currentAudioRef.current = null;
    }


    // ストリーミング Speech API streaming 停止
    streamingAbortRef.current?.abort();
    streamingAbortRef.current = null;

    if (streamingAudioRef.current) {
      try {
        streamingAudioRef.current.pause();
        streamingAudioRef.current.currentTime = 0;
      } catch {}
      streamingAudioRef.current = null;
    }
    ttsStreamStartMsRef.current.clear();
    // 口の形も音声と一緒に捨てる（残すと止まった口の形が固まる）
    setLipSyncTimeline(null);

    // キュー破棄
    audioQueueRef.current = [];
    playingRef.current = false;
  };

  // for burge-in（ターンごと捨てる。音を止めたうえで通信も切る）
  const stopTtsImmediately = () => {
    stopAudioPlayback();

    // 進行中の chat/tts/stage をキャンセル（古い処理が speaking/thinking を上書きしない）
    chatAbortRef.current?.abort();
    ttsAbortRef.current?.abort();
    stageAbortRef.current?.abort();

    // 状態は「listening」に（マイクON前提）
    setAiPhase(isMicOn ? "listening" : "idle");
  };

  useEffect(() => {
    return () => {
      stopMic().catch(() => {});
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const getEphemeralToken = async () => {
    const r = await fetch(`/api/realtime-token`);
    if (!r.ok) throw new Error(await r.text());
    const data = await r.json();
    if (!data?.token) throw new Error("token is missing");
    return data.token as string; // ek_...
  };

  

  // ---- 書き起こしの受け口（ブラウザのマイク / MicArrayX で共通） ----
  //
  // どちらも「途中経過 → 確定」の2段で届くので、そこから先（barge-in、partial 表示、
  // 短すぎる発話の除外、ターン開始）は1か所にまとめる。マイク側の ws.onmessage と
  // ArrayX 側の SSE ハンドラはどちらも開始時に1回だけ張られるので、ここで読む state は
  // 開始時点のレンダーの値で固定される（CLAUDE.md の frozen closure と同じ事情）。
  const onTranscriptPartial = (update: (prev: string) => string) => {
    // 「発話開始」を検知：最初の delta が来た瞬間を開始時刻にする
    if (utteranceStartMsRef.current === null) {
      utteranceStartMsRef.current = performance.now();
    }

    // barge-in ON なら、話し始めた瞬間に TTS 停止
    if (bargeInEnabled) {
      stopTtsImmediately();
    }

    setPartial((prev) => update(prev).slice(-2000));
  };

  const onTranscriptFinal = (text: string, sttMs: number | undefined, arrayx?: ArrayXUtteranceMeta) => {
    // utterance が終わったので partial はクリア
    setPartial("");

    if (!text) return;

    // 短い相づちは「(ignored)」として表示
    const ignored = sttMs != null && sttMs < MIN_UTTERANCE_MS;
    const label = arrayx ? `[#${arrayx.sourceId}${arrayx.azimuthDeg != null ? ` ${Math.round(arrayx.azimuthDeg)}°` : ""}] ${text}` : text;

    setFinals((prev) => [
      ignored ? `${label}  (ignored: ${Math.round(sttMs)}ms)` : label,
      ...prev,
    ].slice(0, 50));

    const myTurnId = ++turnIdRef.current;
    latencyByTurnRef.current.set(myTurnId, { sttMs, arrayx });

    // MIN_UTTERANCE_MS ms 未満は Chat/TTS に送らない
    if (ignored) return;

    setAiPhase("thinking");
    console.log("Final utterance:", text, "turnId:", myTurnId, arrayx ?? "");
    // 途切れたところで非同期に Chat -> TTS（STTストリーミングは継続）
    void handleUtteranceFinal(text, myTurnId);
  };

  // MicArrayX（マイクアレイ）の音源別書き起こしをマイクの代わりに使う。
  // 書き起こし自体は MicArrayX サーバーが OpenAI Realtime で行うので、ここは結果を受けるだけ。
  const startArrayX = () => {
    setError(null);
    if (isMicOn) return;
    setArrayxStatus("connecting…");
    arrayxRef.current = connectArrayX({
      onPartial: (text) => {
        // サーバーは累積テキストを送ってくるので、足さずに置き換える
        onTranscriptPartial(() => text);
      },
      onFinal: (text, meta) => {
        utteranceStartMsRef.current = null;
        onTranscriptFinal(text.trim(), meta.durationMs, meta);
      },
      onStatus: (m) => setArrayxStatus(m),
      onError: (m) => {
        setArrayxStatus("error");
        setError(m);
      },
    }, undefined, { language: isEnglishConversation ? "en" : "ja" });
    setInputSource("arrayx");
    setIsMicOn(true);
    setAiPhase("listening");
  };

  const connectRealtimeTranscription = async () => {
    const token = await getEphemeralToken();
    console.log("Got ephemeral token:", token);
    // ブラウザWebSocketはAuthorizationヘッダを付けづらいので subprotocol を使う（短命 token なので安全性が上がる）
    // client secret は ek_... の短命トークン
    const ws = new WebSocket(
      "wss://api.openai.com/v1/realtime?intent=transcription",
      ["realtime", "openai-insecure-api-key." + token]
    );

    ws.onopen = () => {
      // transcription session 設定（server_vad で途切れ検知）
      ws.send(
        JSON.stringify({
          type: "session.update",
          session: {
            type: "transcription",
            audio: {
              input: {
                format: { type: "audio/pcm", rate: 24000 },
                noise_reduction: { type: "near_field" },
                transcription: {
                  model: "gpt-4o-mini-transcribe",
                  language: isEnglishConversation ? "en" : "ja",
                },
                turn_detection: {
                  type: "server_vad",
                  threshold: 0.5,
                  prefix_padding_ms: 300,
                  silence_duration_ms: 600,
                },
              },
            },
          },
        })
      );
    };

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data as string);
        console.log("WS message:", msg);
        if (msg.type === "conversation.item.input_audio_transcription.delta") {
          onTranscriptPartial((prev) => prev + (msg.delta ?? ""));
          return;
        }

        if (msg.type === "conversation.item.input_audio_transcription.completed") {
          // 発話時間計測
          const startedAt = utteranceStartMsRef.current;
          utteranceStartMsRef.current = null;
          const sttMs = startedAt ? Math.round(performance.now() - startedAt) : undefined;
          onTranscriptFinal((msg.transcript ?? "").trim(), sttMs);
          return;
        }

        if (msg.type === "error") {
          setError(msg?.error?.message ?? "Realtime error");
        }
      } catch (e) {
        console.error("WS parse error:", e);
      }
    };

    ws.onerror = () => setError("A WebSocket error occurred.");
    wsRef.current = ws;
  };

  const startMic = async () => {
    setError(null);
    if (isMicOn) return;

    await connectRealtimeTranscription();

    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    streamRef.current = stream;

    const audioCtx = new AudioContext();
    audioCtxRef.current = audioCtx;

    const source = audioCtx.createMediaStreamSource(stream);
    sourceNodeRef.current = source;

    const processor = audioCtx.createScriptProcessor(4096, 1, 1);
    processorRef.current = processor;

    processor.onaudioprocess = (event) => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;

      const input = event.inputBuffer.getChannelData(0);
      const pcm16 = floatTo16BitPCMResampled(input, audioCtx.sampleRate, 24000);
      const b64 = base64FromInt16(pcm16);

      ws.send(JSON.stringify({ type: "input_audio_buffer.append", audio: b64 }));
    };

    source.connect(processor);
    processor.connect(audioCtx.destination);

    setInputSource("mic");
    setIsMicOn(true);
    setAiPhase("listening");
  };

  const stopMic = async () => {
    setIsMicOn(false);

    try {
      processorRef.current?.disconnect();
      sourceNodeRef.current?.disconnect();
    } catch {}
    processorRef.current = null;
    sourceNodeRef.current = null;

    if (audioCtxRef.current) {
      try {
        await audioCtxRef.current.close();
      } catch {}
      audioCtxRef.current = null;
    }

    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }

    if (wsRef.current) {
      try {
        wsRef.current.close();
      } catch {}
      wsRef.current = null;
    }
    arrayxRef.current?.close();
    arrayxRef.current = null;
    setInputSource(null);
    setArrayxStatus("");
    // 発話時間もリセット
    utteranceStartMsRef.current = null;
    // 全部止める
    chatAbortRef.current?.abort();
    ttsAbortRef.current?.abort();
    stopTtsImmediately(); // これで idle/listening は中で整う
    setAiPhase("idle");
  };

  // 接続先パネルから「この入力を張り直して」と頼まれたとき用。stopMic の直後に start* を
  // 呼ぶと、その closure の isMicOn はまだ true のままで start* が何もせず戻るので、
  // stopMic を最後まで待って（途中の await の後で aiPhase を idle に戻すため、先に開始すると
  // 上書きされる）から要求を ref に置き、tick を進めて次の render の effect で開始する。
  const restartInputRef = useRef<"mic" | "arrayx" | null>(null);
  const [restartInputTick, setRestartInputTick] = useState(0);
  const restartInput = async (kind: "mic" | "arrayx") => {
    if (!isMicOn || inputSource !== kind) return;
    await stopMic();
    restartInputRef.current = kind;
    setRestartInputTick((n) => n + 1);
  };
  useEffect(() => {
    const kind = restartInputRef.current;
    if (!kind || isMicOn) return;
    restartInputRef.current = null;
    if (kind === "arrayx") startArrayX();
    else void startMic().catch((e) => setError(String(e?.message ?? e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [restartInputTick, isMicOn]);

  
  const sendTextToChat = (text: string) => {　//todolist から呼ばれる
    const trimmed = text.trim();
    if (!trimmed) return;
    const myTurnId = ++turnIdRef.current;
    latencyByTurnRef.current.set(myTurnId, {});
    setAiPhase("thinking");
    void handleUtteranceFinal(trimmed, myTurnId);
  };

  const submitTextInput = () => {
    const text = textInput.trim();
    if (!text) return;
    setTextInput("");
    sendTextToChat(text);
  };
  const getJstIsoString = (): string => {
    const now = new Date();
    // 'sv' ロケールは 'YYYY-MM-DD HH:mm:ss' 形式 (24時間表記)
    const jstString = now.toLocaleString('sv', { timeZone: 'Asia/Tokyo' });
    // 空白をTに置換し、タイムゾーン+09:00を付与
    return jstString.replace(' ', 'T') + '+09:00';
  };
  /**
   * チャット結果（返答・画像・アバター指示）を画面と音声に流し込む。
   *
   * 通常のターンと、あとから届く文献検索の報告の両方がここを通る。両者で違うのは
   * 「いつ呼ばれるか」だけで、やることは同じなので1箇所にまとめてある。
   */
  /**
   * 舞台指示を取りに行き、届いたら反映する。**待たない**のが要点で、呼び出し側は
   * これを投げたらすぐ TTS に進む。barge-in では stageAbortRef で打ち切る。
   */
  const runStage = (stageId: string | undefined, turnId: number, signal: AbortSignal) => {
    if (!stageId) return;
    const t0 = performance.now();
    void (async () => {
      try {
        const r = await fetch(`/api/stage/${encodeURIComponent(stageId)}`, { signal });
        if (!r.ok) throw new Error(await r.text());
        const data = await r.json();
        const stage: StageResult = {
          image: data.image ?? undefined,
          hideImage: data.hideImage === true,
          motion: data.motion ?? undefined,
          expression: data.expression ?? undefined,
        };
        console.log(
          `[Stage] +${Math.round(performance.now() - t0)}ms motion=${stage.motion ?? "-"} `
            + `expression=${stage.expression ?? "-"} image=${stage.image?.id ?? "-"} `
            + `hide=${stage.hideImage ? "yes" : "no"}`,
        );
        applyStage(stage, turnId);
      } catch (e) {
        if ((e as { name?: string } | null)?.name === "AbortError") return;
        console.warn("[Stage] 取得に失敗（アバターはそのまま）", e);
      }
    })();
  };

  /**
   * 舞台指示（画像・動作・表情）を画面に反映する。
   *
   * 発話より**あと**に呼ばれる。サーバは返答を返した時点で T を走らせたままにし、
   * こちらは先に喋り出しているので、これが届くのは発話の2〜3秒後になる。
   */
  const applyStage = (stage: StageResult, turnId: number) => {
    if (turnId !== turnIdRef.current) return;

    // 画像表示（既に出ているものは閉じてから差し替える）
    if (stage.image) {
      showImage(stage.image);
      // 字幕（会話ログ）側のメッセージにも後付けで図を添える。
      // 発話を始めた時点ではまだどの図か分かっていない。
      stageImageByTurnRef.current.set(turnId, stage.image);
      setMessages((prev) =>
        prev.map((m) => (m.id === `a-${turnId}` ? { ...m, image: stage.image } : m)),
      );
    } else if (displayedImageRef.current) {
      // 新しい画像が来なかったターン。いま出している画像をまだ出しておくか決める。
      imageTurnsRef.current += 1;
      if (stage.hideImage) {
        // モデルが「話題が変わった」と判断した
        hideImage("話題が離れた");
      } else if (imageTurnsRef.current >= IMAGE_MAX_TURNS) {
        // モデルが show_image を呼び忘れたときの安全網
        hideImage(`${IMAGE_MAX_TURNS}ターン経過`);
      }
    }

    // アバター動作
    if (stage.motion) {
      setAvatarMotion(stage.motion);
    }

    // アバター表情
    if (stage.expression) {
      setAvatarExpression(stage.expression);
    }
  };

  /**
   * 返答を喋る。舞台指示は待たない（applyStage が後から追いつく）。
   */
  const speakReply = async (
    chatResult: ChatResult,
    turnId: number,
    ttsAbort: AbortController,
  ) => {
    // TTS を取りに行く前に speaking 表示（ただしこのターンのみ）
    setPhaseSafely(turnId, "speaking");

    if (ttsStreamingEnabled) {
      // --- assistant メッセージを追加（Chat/TTS ms を meta に入れる）---
      const lat2 = latencyByTurnRef.current.get(turnId) ?? {};
      const assistantMsg: ChatMessage = {
        id: `a-${turnId}`,
        role: "assistant",
        content: chatResult.reply,
        // 舞台指示が先に届いていればここで入る。遅れて届いた分は applyStage が足す
        image: stageImageByTurnRef.current.get(turnId),
        meta: { chatMs: lat2.chatMs },// ttsMs はcompletedで入れる
      };
      setMessages((prev) => [...prev, assistantMsg]);
      //
      console.log("Using TTS streaming:", chatResult.reply);
      await playTtsViaSpeechApiStreaming(chatResult.reply, turnId);
      
    } else {// バッチ
  
      // TTS計測
      const ttsT0 = performance.now();
      const audioUrl = await backendTtsToBlobUrl(chatResult.reply, ttsAbort.signal);
      const ttsMs = Math.round(performance.now() - ttsT0);
      if (turnId !== turnIdRef.current) {
        URL.revokeObjectURL(audioUrl);
        return;
      }
      const lat1 = latencyByTurnRef.current.get(turnId) ?? {};
      latencyByTurnRef.current.set(turnId, { ...lat1, ttsMs });
      // --- assistant メッセージを追加（Chat/TTS ms を meta に入れる）---
      const lat2 = latencyByTurnRef.current.get(turnId) ?? {};
      const assistantMsg: ChatMessage = {
        id: `a-${turnId}`,
        role: "assistant",
        content: chatResult.reply,
        // 舞台指示が先に届いていればここで入る。遅れて届いた分は applyStage が足す
        image: stageImageByTurnRef.current.get(turnId),
        meta: { chatMs: lat2.chatMs, ttsMs: lat2.ttsMs },
      };
      setMessages((prev) => [...prev, assistantMsg]);

      // キュー再生
      audioQueueRef.current.push(audioUrl);
      void playQueue(turnId);
    }
    // TODOリストの更新
    setTodoRefreshKey((k) => k + 1);
  };

  // ---- バックグラウンドの文献検索の結果を拾う ----
  //
  // search_articles はサーバ側で「受付」になり、R は待たずに「探しますね」と返す。
  // 検索が終わるとサーバに報告文が溜まるので、こちらが手の空いたときだけ取りに行く。
  // 喋っている最中・考えている最中に割り込ませないのはそのため（取りに行った時点で
  // サーバはジョブを捨てるので、受け取れる状態のときにだけ叩く）。
  const pollInFlightRef = useRef(false);
  const pollPendingSearch = async () => {
    if (pollInFlightRef.current) return;
    if (aiPhaseRef.current === "thinking" || aiPhaseRef.current === "speaking") return;
    if (playingRef.current) return;
    pollInFlightRef.current = true;
    try {
      const turnBefore = turnIdRef.current;
      const q = displayedImageRef.current?.id ?? "";
      const r = await fetch(`/api/chat/pending?displayedImageId=${encodeURIComponent(q)}`);
      if (!r.ok) return;
      const data = await r.json();
      setPendingSearchCount(Number(data.pending ?? 0));
      if (!data.reply) return;
      // 取りに行っているあいだに新しい発話が始まっていたら、そちらを優先する
      if (turnIdRef.current !== turnBefore) {
        console.warn("[search] 報告を受け取ったが新しいターンが始まっているので捨てる");
        return;
      }
      const chatResult: ChatResult = {
        reply: String(data.reply ?? "").trim(),
        stageId: data.stageId ?? undefined,
      };
      // 普通のターンと同じ扱いにする（barge-in で止められるよう turnId を進める）
      const turnId = ++turnIdRef.current;
      const ttsAbort = new AbortController();
      const stageAbort = new AbortController();
      ttsAbortRef.current = ttsAbort;
      stageAbortRef.current = stageAbort;
      console.log("[search] 検索結果の報告:", chatResult.reply);
      runStage(chatResult.stageId, turnId, stageAbort.signal);
      await speakReply(chatResult, turnId, ttsAbort);
      if (turnId === turnIdRef.current) setAiPhase(isMicOn ? "listening" : "idle");
    } catch (e) {
      console.warn("[search] 結果の取得に失敗", e);
    } finally {
      pollInFlightRef.current = false;
    }
  };
  // interval からは常に最新のレンダーの関数を呼ぶ（張りっぱなしにすると
  // isMicOn などを受付時点の値で固定してしまう）
  const pollPendingSearchRef = useRef(pollPendingSearch);
  useEffect(() => {
    pollPendingSearchRef.current = pollPendingSearch;
  });
  useEffect(() => {
    if (pendingSearchCount <= 0) return;
    const t = window.setInterval(() => {
      void pollPendingSearchRef.current();
    }, PENDING_SEARCH_POLL_MS);
    return () => window.clearInterval(t);
  }, [pendingSearchCount]);

  const handleUtteranceFinal = async (utterance: string, turnId: number) => {
    try {
      // 既存の chat/tts をキャンセル（新しい発話が来たら古い処理は止める）
      chatAbortRef.current?.abort();
      ttsAbortRef.current?.abort();
      stageAbortRef.current?.abort();
      const chatAbort = new AbortController();
      const ttsAbort = new AbortController();
      const stageAbort = new AbortController();
      chatAbortRef.current = chatAbort;
      ttsAbortRef.current = ttsAbort;
      stageAbortRef.current = stageAbort;

      setPhaseSafely(turnId, "thinking");
      
      // turnId から sttMs を取り出す ---
      const lat0 = latencyByTurnRef.current.get(turnId) ?? {};

      // ユーザー発話を追記
      let historyForChat: ChatMessage[] = [];
      const userMsg: ChatMessage = {
        id: `u-${turnId}`,
        role: "user",
        content:
          utterance
          + " (Current time: " + getJstIsoString()
          + (lat0.arrayx ? "; " + describeArrayXMeta(lat0.arrayx) : "")
          + ")",
        meta: { sttMs: lat0.sttMs, arrayx: lat0.arrayx },
      };
      setMessages((prev) => {
        historyForChat = [...prev, userMsg];
        return historyForChat;
      });

      // Chat計測
      const chatT0 = performance.now();
      // 即時に historyForChat を使うため ref を使う
      historyForChat = [...messagesRef.current, userMsg];
      const chatResult = await backendChat(historyForChat, chatAbort.signal);
      const chatMs = Math.round(performance.now() - chatT0);
      // turn が古ければ結果を捨てる（既存のガード）
      if (turnId !== turnIdRef.current) return;
      latencyByTurnRef.current.set(turnId, { ...lat0, chatMs });

      // 文献検索を受け付けたターンなら、ここから結果を拾いに行く係が動き出す
      setPendingSearchCount(chatResult.pendingSearch ?? 0);

      // 舞台指示は投げっぱなしにして、すぐ喋り出す。これが分離の目的そのもの。
      runStage(chatResult.stageId, turnId, stageAbort.signal);
      await speakReply(chatResult, turnId, ttsAbort);
    } catch (e: any) {
      if (e?.name === "AbortError") return;
      console.error(e);
      setError("An error occurred during chat/TTS processing.");
      if (turnId === turnIdRef.current && isMicOn) setAiPhase("listening");
    }
  };

  const backendChat = async (history: ChatMessage[], signal: AbortSignal): Promise<ChatResult> => {
    console.log("Sending to backend chat:", history);
    const r = await fetch(`/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        messages: history.map(({ role, content }) => ({ role, content })),
        isEnglishConversation,
        // いま画面に出ている画像。サーバはこれをシステムプロンプトに書き、
        // 「その話題が続いているか」を判断させて hide_image を使えるようにする。
        displayedImageId: displayedImageRef.current?.id ?? null,
      }),
      signal,
    });
    if (!r.ok) throw new Error(await r.text());
    const data = await r.json();
    console.log("Replying to backend chat:", data.reply);
    return {
      reply: String(data.reply ?? "").trim(),
      stageId: data.stageId ?? undefined,
      pendingSearch: Number(data.pendingSearch ?? 0),
    };
  };

  const backendTtsToBlobUrl = async (text: string, signal: AbortSignal) => {
    const r = await fetch(`/api/tts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
      signal,
    });
    if (!r.ok) throw new Error(await r.text());
    const buf = await r.arrayBuffer();
    const blob = new Blob([buf], { type: "audio/mpeg" });
    return URL.createObjectURL(blob);
  };
  const streamingAudioRef = useRef<HTMLAudioElement | null>(null);
  const streamingAbortRef = useRef<AbortController | null>(null);
  const playTtsViaSpeechApiStreaming = async (text: string, turnId: number) => {
    // 前の発話が鳴っていれば止める。**音だけ**を止めること: ここで
    // stopTtsImmediately() を呼ぶと、いま喋ろうとしているターン自身の
    // /api/stage 取得まで abort してしまう（図も形態も永久に来なくなる）。
    stopAudioPlayback();

    const ac = new AbortController();
    streamingAbortRef.current = ac;

    // MediaSource で mp3 を逐次 append して再生
    const audio = new Audio();
    streamingAudioRef.current = audio;
    
    //MediaSource のサポート確認
    // （mp3をMSEで流せるか）
    if (!("MediaSource" in window)) throw new Error("MediaSource not supported");
    if (!MediaSource.isTypeSupported("audio/mpeg")) {
      throw new Error("MSE does not support audio/mpeg on this browser");
    }

    const mediaSource = new MediaSource();
    audio.src = URL.createObjectURL(mediaSource);

    // sourceopen を先に登録（取りこぼし防止）
    await new Promise<void>((resolve, reject) => {
      mediaSource.addEventListener(
        "sourceopen",
        async () => {
          console.log("MSE sourceopen fired");
          try {
            const sb = mediaSource.addSourceBuffer("audio/mpeg");

            console.log("TTS stream send:", text);
            let endpoint = "/api/tts-stream";
            if (!isEnglishConversation) {
              endpoint = "/api/tts-stream2";
            }
            const r = await fetch(endpoint, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ text }),
              signal: ac.signal,
            });
            console.log("TTS stream response:", r.status, r.statusText);

            if (!r.ok) throw new Error(await r.text());
            if (!r.body) throw new Error("No stream body");

            // VOICEVOX のモーラ情報（母音タイムライン）。日本語 TTS のときだけ付く。
            // 無ければ音量のみのリップシンクへフォールバックする。
            const rawTimeline = r.headers.get("X-Vowel-Timeline");
            const spans = decodeVowelTimelineHeader(rawTimeline);
            if (spans) {
              console.log(
                `[tts] 母音タイムライン ${spans.length}件 (${spans[spans.length - 1].end.toFixed(2)}秒)`,
              );
              setLipSyncTimeline({ timeline: spans, audio });
            } else {
              // どこで途切れたのかを一意に言い当てる。
              // X-Tts-Features は「この Express は転送に対応している」目印なので、
              // 無ければ Express が古く、あって X-Vowel-Timeline が無ければ VOICEVOX が古い。
              const hasForwarder = r.headers.get("X-Tts-Features")?.includes("vowel-timeline");
              const upstream = r.headers.get("X-Tts-Server-Features");
              const cause = isEnglishConversation
                ? "英語モードなので OpenAI TTS が使われ、モーラ情報は存在しません（仕様どおり）"
                : !hasForwarder
                  ? "Express が古いプロセスです。再起動してください（node server/server.js）。" +
                    "ポートが埋まっていると起動に失敗して古い方が応答し続けます: ss -lptn 'sport = :8787'"
                  : !upstream
                    ? "VOICEVOX サーバが古いプロセスです。再起動してください（cd voicevox && ./run.sh）。" +
                      "起動時に '[tts_server] 起動完了 features=vowel-timeline' のバナーが出ます。" +
                      "ポートが埋まっていると uvicorn は Address already in use で起動できず、" +
                      "古い方が応答し続けます: ss -lptn 'sport = :5005'"
                    : rawTimeline === null
                      ? "VOICEVOX は対応版ですがタイムライン生成に失敗しています。" +
                        "VOICEVOX 側のログのトレースバックを確認してください"
                      : `ヘッダはあるがデコードに失敗しました (${rawTimeline.length}文字)`;
              console.warn(
                `[tts] 母音タイムラインなし → 音量のみのリップシンクになります\n` +
                  `  原因            : ${cause}\n` +
                  `  endpoint        : ${endpoint}\n` +
                  `  X-Tts-Features  : ${r.headers.get("X-Tts-Features") ?? "(なし)"}（Express 側の目印）\n` +
                  `  X-Tts-Server-Features: ${upstream ?? "(なし)"}（VOICEVOX 側の目印）\n` +
                  `  X-Vowel-Timeline: ${rawTimeline === null ? "(なし)" : `あり(${rawTimeline.length}文字)`}\n` +
                  `  応答ヘッダ一覧   : ${[...r.headers.entries()].map(([k]) => k).join(", ")}`,
              );
              setLipSyncTimeline(null);
            }

            const reader = r.body.getReader();

            const append = (chunk: Uint8Array) =>
              new Promise<void>((res, rej) => {
          	console.log("append>>MSE sourceopen fired");
                const onEnd = () => {
          	  console.log("append>>onEnd");
		  
                  sb.removeEventListener("updateend", onEnd);
                  sb.removeEventListener("error", onErr);
                  res();
                };
                const onErr = () => {
          	  console.log("append>>onEnd");

                  sb.removeEventListener("updateend", onEnd);
                  sb.removeEventListener("error", onErr);
                  rej(new Error("SourceBuffer error"));
                };
                sb.addEventListener("updateend", onEnd, { once: true });
                sb.addEventListener("error", onErr, { once: true });
		console.log("append>>chunk",chunk.length)
                sb.appendBuffer(chunk as BufferSource);
              });
            const prune = async () => {
              console.log("prune fired");
              // SourceBufferが busy なら何もしない（次のタイミングで）
              if (sb.updating) return;

              if (sb.buffered.length === 0) return;

              const current = audio.currentTime;
              const removeEnd = Math.max(0, current - 5); // 再生位置より5秒前まで削る（調整可）

              // bufferedの先頭範囲
              const start = sb.buffered.start(0);

              // 削りすぎ防止：1秒以上溜まっているときだけ削除
              if (removeEnd <= start + 1) return;

              sb.remove(start, removeEnd);

              // remove完了を待つ
              await new Promise<void>((res, rej) => {
                const onEnd = () => {
                  sb.removeEventListener("updateend", onEnd);
                  sb.removeEventListener("error", onErr);
                  res();
                };
                const onErr = () => {
                  sb.removeEventListener("updateend", onEnd);
                  sb.removeEventListener("error", onErr);
                  rej(new Error("SourceBuffer remove error"));
                };
                sb.addEventListener("updateend", onEnd, { once: true });
                sb.addEventListener("error", onErr, { once: true });
              });
            };
            // play は「止めない」：失敗してもストリーム処理は続ける
            audio.play().catch((e) => console.warn("audio.play blocked:", e));

            // captureStream は再生開始直後に渡す。
            // 以前はダウンロード完了後に渡していたため、音量ベースのリップシンクが
            // 再生の終盤まで立ち上がらなかった。トラックが未生成でも
            // Live2DCanvas 側が addtrack を待つので早出しして問題ない。
            setRemoteStream(getMediaStreamFromAudioElement(audio));

            let lastPruneAt = performance.now();
            while (true) {
              if (turnId !== turnIdRef.current) break;
              const { value, done } = await reader.read();
              if (done) break;
              if (value) {
                setAiPhase("speaking");
                console.log("Appended chunk:", value.byteLength);
                await append(value);
                // 一定間隔で prune（例：500msに1回）
                const now = performance.now();
                if (now - lastPruneAt > 500) {
                  await prune();
                  lastPruneAt = now;
                }
              }
            }

            try {
              mediaSource.endOfStream();
            } catch {}

            // 再生終了待ち（任意）
            audio.onended = () => {
              if (turnId === turnIdRef.current) setAiPhase(isMicOn ? "listening" : "idle");
              // 鳴り終わったら口をモーションに返す
              setLipSyncTimeline((cur) => (cur?.audio === audio ? null : cur));
              resolve();
            };
            
            // もし endOfStream 後にすぐ終わらない/鳴らない場合の保険（任意）
            // setTimeout(resolve, 30000);
          } catch (e) {
	    console.log(e)
            reject(e);
          }
        },
        { once: true }
      );

      mediaSource.addEventListener("sourceclose", () => console.log("MSE sourceclose"), { once: true });
      mediaSource.addEventListener("sourceended", () => console.log("MSE sourceended"), { once: true });
    });
    
  };
  const playQueue = async (turnId: number) => {
    if (playingRef.current) return;
    playingRef.current = true;

    try {
      while (audioQueueRef.current.length > 0) {
        // 途中で新ターンになったら再生停止（古いターンの speaking を継続しない）
        if (turnId !== turnIdRef.current) break;

        const url = audioQueueRef.current.shift()!;
        await new Promise<void>((resolve) => {
          const audio = new Audio(url);
          currentAudioRef.current = audio;

          const finish = () => {
            URL.revokeObjectURL(url);
            if (currentAudioRef.current === audio) currentAudioRef.current = null;
            resolve();
          };
          audio.onended = finish;
          audio.onerror = finish;

          void audio.play();
          // この経路（TTS streaming OFF）はストリームを渡していなかったため
          // リップシンクが成立していなかった。ストリーミング経路と同じく渡す。
          // 母音タイムラインは付かない（/api/tts は OpenAI）ので音量ベースになる。
          try {
            setRemoteStream(getMediaStreamFromAudioElement(audio));
          } catch (e) {
            console.warn("captureStream に失敗（リップシンクなしで再生します）:", e);
          }
        });
      }
    } finally {
      playingRef.current = false;

      // turnId が最新のときだけ listening/idle に戻す
      if (turnId === turnIdRef.current) {
        setAiPhase(isMicOn ? "listening" : "idle");
      }
    }
  };

  const latestUserIndex = (() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === "user") return i;
    }
    return -1;
  })();
  const latestAssistantIndex = (() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === "assistant") return i;
    }
    return -1;
  })();
  const latestUserSubtitle =
    partial.trim() ||
    (latestUserIndex >= 0 ? messages[latestUserIndex].content : "") ||
    "";
  const latestAssistantSubtitle =
    latestAssistantIndex >= 0 ? messages[latestAssistantIndex].content : "";
  return (
    <>
      {/* 字幕オーバーレイ: AI は画面上部、ユーザーは画面下部に固定で出す */}
      {subtitleEnabled && latestAssistantSubtitle && (
        <div
          style={{
            ...subtitleLayerStyle,
            // 図の出し入れで落ち着く高さが変わるので、アバターと同じ2プリセット制。
            top: subtitleTops[avatarViewKey],
            // 図が出た瞬間に跳ばず、ユーザー側の字幕と同じ速さで移る
            transition: "top 0.4s ease",
          }}
        >
          <div
            style={{
              ...subtitleBlockStyle(SUBTITLE_BORDER_WIDTH.assistant),
              fontSize: `${subtitleFontSize}rem`,
              color: SUBTITLE_COLOR, // 文字は濃いまま（半透明は skin だけ）
            }}
          >
            {/* 背景・枠・しっぽ。不透明のまま描いてから、まとめて半透明にする */}
            <div
              style={{
                ...subtitleSkinStyle,
                background: SUBTITLE_BG,
                border: `${SUBTITLE_BORDER_WIDTH.assistant}px solid ${SUBTITLE_COLOR}`,
                // しっぽまで含めた形に影を落とす（box-shadow は矩形にしか乗らない）。
                // skin に掛けるので、文字から影が出ることもない。
                filter: "drop-shadow(0 3px 8px rgba(0, 0, 0, 0.35))",
              }}
            >
              {/* しっぽ。曲線なので CSS の三角では描けず SVG にしている */}
              <svg
                width={44}
                height={28}
                viewBox="0 0 44 28"
                aria-hidden
                style={{
                  position: "absolute",
                  // 枠線へ 1px 食い込ませ、しっぽの付け根で下辺の線を塗りで隠す
                  top: `calc(100% - ${SUBTITLE_BORDER_WIDTH.assistant + 1}px)`,
                  left: SUBTITLE_TAIL_LEFT,
                }}
              >
                {/* 塗り: 上端を吹き出しの中まで伸ばして下辺の枠線を消す */}
                <path d={SUBTITLE_TAIL_FILL} fill={SUBTITLE_BG} />
                {/* 枠線: 吹き出しの外側ぶんだけ */}
                <path
                  d={SUBTITLE_TAIL_STROKE}
                  fill="none"
                  stroke={SUBTITLE_COLOR}
                  strokeWidth={SUBTITLE_BORDER_WIDTH.assistant}
                  strokeLinejoin="round"
                />
              </svg>
            </div>
            <div style={subtitleTextStyle}>
              <span style={subtitleTagStyle}>AI</span>
              {latestAssistantSubtitle}
            </div>
          </div>
        </div>
      )}

      {subtitleEnabled && latestUserSubtitle && (
        <div
          style={{
            ...subtitleLayerStyle,
            bottom: panelVisible ? BOTTOM_STACK.userSubtitle.open : BOTTOM_STACK.userSubtitle.closed,
            transition: "bottom 0.4s ease",
          }}
        >
          <div
            style={{
              ...subtitleBlockStyle(SUBTITLE_BORDER_WIDTH.user),
              fontSize: `${subtitleFontSize}rem`,
              color: "#ffffff", // 文字は濃いまま（半透明は skin だけ）
            }}
          >
            {/* ユーザー側: 基本カラー地。しっぽは無いが、半透明の掛け方は AI 側と揃える */}
            <div
              style={{
                ...subtitleSkinStyle,
                background: SUBTITLE_COLOR,
                border: `${SUBTITLE_BORDER_WIDTH.user}px solid ${SUBTITLE_COLOR}`,
                boxShadow: "0 2px 10px rgba(0, 0, 0, 0.35)",
              }}
            />
            <div style={subtitleTextStyle}>
              <span style={subtitleTagStyle}>You</span>
              {latestUserSubtitle.replace(/\s*\(Current time:[^)]*\)\s*$/, "")}
            </div>
          </div>
        </div>
      )}

      {/* Live2D + 背面画像 レイヤー */}
      <div style={{ position: "fixed", top: 0, left: 0, width: "100vw", height: "100vh", pointerEvents: "none", zIndex: 0 }}>
        {/* 壁紙。このレイヤーの一番下（背面画像は zIndex 1、アバターは 2） */}
        <div
          style={{
            position: "absolute",
            inset: 0,
            zIndex: 0,
            backgroundImage: "url(/assets/bg01.png)",
            // 縦長の画像なので、横長の画面では contain だと左右が余る。cover で埋める
            backgroundSize: "cover",
            backgroundPosition: "center",
            backgroundRepeat: "no-repeat",
          }}
        />
        {/* 背面画像 */}
        {displayedImage && (
          <div style={{
            position: "absolute",
            top: "50%",
            right: "5%",
            // translateY(-50%) で縦中央に置いたうえで、デバッグパネルの値ぶん動かす。
            // offsetY は上が正なので符号を反転する。
            transform: `translate(${imageView.offsetX * 50}vw, calc(-50% - ${imageView.offsetY * 50}vh))`,
            maxWidth: `${45 * imageView.scale}vw`,
            maxHeight: `${80 * imageView.scale}vh`,
            zIndex: 1,
          }}>
            {/* key を付けて画像ごとに <img> を作り直す（前の読み込み状態を持ち越さない） */}
            <img
              key={displayedImage.filename}
              src={`/images/${displayedImage.filename}`}
              alt={displayedImage.title}
              style={{
                maxWidth: "100%",
                maxHeight: `${80 * imageView.scale}vh`,
                borderRadius: 12,
                boxShadow: "0 4px 24px rgba(0,0,0,0.6)",
                display: failedImages.has(displayedImage.filename) ? "none" : "block",
              }}
              onError={() => markImageFailed(displayedImage.filename)}
            />
            {failedImages.has(displayedImage.filename) && (
              <div
                style={{
                  padding: "10px 12px",
                  background: "rgba(120,0,0,0.7)",
                  color: "#fff",
                  borderRadius: 8,
                  fontSize: 13,
                }}
              >
                画像を読み込めませんでした: /images/{displayedImage.filename}
              </div>
            )}
            {/* タイトル・掲載先（ref / year）・リンクは画像とは別の枠で出す */}
            {(displayedImage.ref || displayedImage.url) && (
              <div
                style={{
                  marginTop: 8,
                  padding: "8px 10px",
                  background: "rgba(0,0,0,0.62)",
                  borderRadius: 8,
                }}
              >
                <div
                  style={{
                    color: "#fff",
                    fontSize: `${captionFontSize * CAPTION_SCALE.title}rem`,
                    fontWeight: 600,
                    lineHeight: 1.4,
                  }}
                >
                  {displayedImage.title}
                </div>
                {displayedImage.ref && (
                  <div style={{ marginTop: 6, display: "flex", gap: 6, alignItems: "center" }}>
                    <span
                      style={{
                        padding: "2px 8px",
                        borderRadius: 10,
                        background: "#1e88e5",
                        color: "#fff",
                        fontSize: `${captionFontSize * CAPTION_SCALE.ref}rem`,
                        fontWeight: 600,
                        whiteSpace: "nowrap",
                      }}
                    >
                      {displayedImage.ref}
                    </span>
                    {displayedImage.year != null && (
                      <span style={{ color: "#cfe0f2", fontSize: `${captionFontSize * CAPTION_SCALE.ref}rem` }}>
                        {displayedImage.year}
                      </span>
                    )}
                  </div>
                )}
                {displayedImage.url && (
                  <a
                    href={displayedImage.url}
                    target="_blank"
                    rel="noreferrer"
                    style={{
                      display: "block",
                      marginTop: 6,
                      color: "#9ec8f0",
                      fontSize: `${captionFontSize * CAPTION_SCALE.url}rem`,
                      textDecoration: "underline",
                      wordBreak: "break-all",
                      pointerEvents: "auto",
                    }}
                  >
                    {displayedImage.url}
                  </a>
                )}
              </div>
            )}
            <button
              onClick={() => hideImage("手動")}
              style={{
                position: "absolute",
                top: 2,
                right: 2,
                background: "rgba(0,0,0,0.6)",
                color: "#fff",
                border: "none",
                borderRadius: "50%",
                width: 32,
                height: 32,
                cursor: "pointer",
                fontSize: 16,
                pointerEvents: "auto",
                // index.css の button 規則が padding: 0.6em 1.2em（=左右19.2px）を当てており、
                // 32px の丸ボタンには大きすぎて X が中心から外れる。ここで打ち消して
                // flex で中央に置く。lineHeight:1 は行ボックスの余白ぶんのズレ対策。
                boxSizing: "border-box",
                padding: 0,
                lineHeight: 1,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              X
            </button>
          </div>
        )}
        {/* Live2D アバター。描画領域はウィンドウ全体に一致させ、
            画面内のどこに・どの大きさで出すかは ModelConfig.view（投影行列）で決める。 */}
        <div style={{ position: "absolute", inset: 0, zIndex: 2 }}>
          {ClientLive2D
            ? <ClientLive2D
                audioStream={remoteStream}
                lipSync={lipSyncTimeline}
                modelId={avatarModelId}
                form={avatarForm}
                motion={avatarMotion}
                expression={avatarExpression}
                onMotionPhaseChange={setMotionPhase}
                onExpressionPhaseChange={setExpressionPhase}
                viewScale={avatarView.scale}
                viewOffsetX={avatarView.offsetX}
                viewOffsetY={avatarView.offsetY}
                viewKey={avatarViewKey}
                formTransitionSeconds={formTransitionSeconds}
                onFormTransitionAuthored={setAuthoredTransitionSeconds}
              />
            : !disableLive2D && <p style={{ opacity: .7, fontSize: "2rem", padding: 40 }}>Loading Live2D…</p>
          }
        </div>
      </div>

      {/* ロゴ（画面右下）。パネルが開いたら字幕と同じように上へ逃がす */}
      <img
        src="/assets/logo.png"
        alt=""
        style={{
          position: "fixed",
          left: 16,
          bottom: panelVisible ? BOTTOM_STACK.logo.open : BOTTOM_STACK.logo.closed,
          zIndex: 10,
          // 2085x359 のロゴ。幅520px なら高さは約90px（BOTTOM_STACK の計算もこれが前提）
          width: 520,
          height: "auto",
          pointerEvents: "none",
          // 壁紙(bg01)はほぼ白でロゴも濃色文字なので、影は付けずそのまま置く
          transition: "bottom 0.4s ease",
        }}
      />

      {/* パネル表示/非表示トグルボタン */}
      <button
        onClick={() => setPanelVisible((v) => !v)}
        style={{
          position: "fixed",
          bottom: panelVisible ? BOTTOM_STACK.panelButton.open : BOTTOM_STACK.panelButton.closed,
          left: "50%",
          transform: "translateX(-50%)",
          zIndex: 20,
          background: "#333",
          color: "#fff",
          border: "1px solid #555",
          borderRadius: 20,
          padding: "6px 20px",
          cursor: "pointer",
          fontSize: 14,
          transition: "bottom 0.4s ease",
        }}
      >
        {panelVisible ? "Panel ▼" : "Panel ▲"}
      </button>

      <div
        className="card"
        style={{
          maxWidth: 720,
          margin: "0 auto",
          textAlign: "left",
          position: "fixed",
          bottom: 0,
          left: "50%",
          transform: panelVisible ? "translateX(-50%) translateY(0)" : "translateX(-50%) translateY(100%)",
          transition: "transform 0.4s ease",
          zIndex: 10,
          maxHeight: "50vh",
          overflowY: "auto",
          width: "95vw",
          background: "#d0d0d0",
          color: "#222",
          borderRadius: "16px 16px 0 0",
          padding: 16,
          boxShadow: "0 -4px 20px rgba(0,0,0,0.5)",
        }}
      >
        <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 12 }}>
          <input
            type="text"
            value={textInput}
            placeholder="Type text and send"
            onChange={(e) => setTextInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                submitTextInput();
              }
            }}
            style={{
              flex: 1,
              padding: "8px 10px",
              borderRadius: 8,
              border: "1px solid #555",
              background: "#111",
              color: "#fff",
            }}
          />
          <button onClick={submitTextInput} disabled={!textInput.trim()}>
            Send
          </button>
        </div>
        <div style={{ display: "flex", gap: 12, alignItems: "center" }}>
          {!isMicOn ? (
            <>
              <button onClick={() => void startMic()}>🎙️ Start Mic</button>
              <button onClick={startArrayX} title="MicArrayX サーバーの音源別書き起こしを受け取る">
                📡 Start ArrayX
              </button>
            </>
          ) : (
            <button onClick={() => void stopMic()}>■ Stop</button>
          )}
          <span style={{ opacity: 0.8 }}>
            {!isMicOn
              ? "Stopped"
              : inputSource === "arrayx"
                ? `ArrayX: ${arrayxStatus || "connecting…"}`
                : "Listening (server_vad detects pauses)"}
          </span>
          {/* barge-in ON/OFF */}
          <div style={{ marginTop: 12 }}>
            <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <input
                type="checkbox"
                checked={bargeInEnabled}
                onChange={(e) => setBargeInEnabled(e.target.checked)}
              />
              <span>
                Interrupt TTS while speaking (barge-in)
                <strong style={{ marginLeft: 6 }}>
                  {bargeInEnabled ? "ON" : "OFF"}
                </strong>
              </span>
            </label>
          </div>
          {/* TTS ストリーミング ON/OFF */}
          <div style={{ marginTop: 8 }}>
            <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <input
                type="checkbox"
                checked={ttsStreamingEnabled}
                onChange={(e) => setTtsStreamingEnabled(e.target.checked)}
              />
              <span>
                TTS streaming
                <strong style={{ marginLeft: 6 }}>
                  {ttsStreamingEnabled ? "ON" : "OFF"}
                </strong>
              </span>
            </label>
          </div>
          <div style={{ marginTop: 8 }}>
            <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <input
                type="checkbox"
                checked={isEnglishConversation}
                onChange={(e) => setIsEnglishConversation(e.target.checked)}
              />
              <span>
                English conversation
                <strong style={{ marginLeft: 6 }}>
                  {isEnglishConversation ? "ON" : "OFF"}
                </strong>
              </span>
            </label>
          </div>
          {/* 字幕表示 ON/OFF */}
          <div style={{ marginTop: 8 }}>
            <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <input
                type="checkbox"
                checked={subtitleEnabled}
                onChange={(e) => setSubtitleEnabled(e.target.checked)}
              />
              <span>
                Subtitles
                <strong style={{ marginLeft: 6 }}>
                  {subtitleEnabled ? "ON" : "OFF"}
                </strong>
              </span>
            </label>
          </div>
          {/* 字幕フォントサイズ */}
          <div style={{ marginTop: 8 }}>
            <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span>Subtitle size</span>
              <input
                type="range"
                min={0.8}
                max={3}
                step={0.1}
                value={subtitleFontSize}
                onChange={(e) => setSubtitleFontSize(parseFloat(e.target.value))}
                disabled={!subtitleEnabled}
              />
              <strong>{subtitleFontSize.toFixed(1)}rem</strong>
            </label>
          </div>
        </div>
        {/* ---- アバター（モデル / 表情 / モーション）デバッグ操作 ---- */}
        <section
          style={{
            marginTop: 18,
            padding: 12,
            border: "1px solid #aaa",
            borderRadius: 10,
            background: "#e4e4e4",
          }}
        >
          <h2 style={{ margin: 0, fontSize: "1rem" }}>
            {isEnglishConversation ? "Avatar (debug)" : "アバター（デバッグ）"}
          </h2>
          <p style={{ margin: "4px 0 10px", fontSize: 12, opacity: 0.7 }}>
            {isEnglishConversation
              ? "Motion and expression are normally driven by the LLM; these controls override them manually."
              : "モーション・表情は通常 LLM が制御します。ここからは手動で上書きできます。"}
          </p>

          <div style={{ display: "flex", flexWrap: "wrap", gap: 16, marginBottom: 10 }}>
            <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <span>{isEnglishConversation ? "Model" : "モデル"}</span>
              <select
                value={avatarModelId}
                onChange={(e) => setAvatarModelId(e.target.value)}
              >
                {AVATAR_MODELS.map((m) => (
                  <option key={m.id} value={m.id}>
                    {isEnglishConversation ? m.en : m.ja}
                  </option>
                ))}
              </select>
            </label>

            {/* 形態は riken モデルのみ。喜怒哀楽・各ポーズのモーション名が形態ごとに分かれている */}
            {avatarModelConfig.forms && (
              <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <span>{isEnglishConversation ? "Form" : "形態"}</span>
                <select
                  value={avatarForm}
                  onChange={(e) => {
                    console.log(`[Avatar] panel form -> "${e.target.value}"`);
                    setAvatarForm(e.target.value);
                  }}
                >
                  {avatarModelConfig.forms.map((f) => (
                    <option key={f.key} value={f.key}>
                      {isEnglishConversation ? f.en : f.ja}
                    </option>
                  ))}
                </select>
              </label>
            )}

            <button onClick={resetAvatar}>
              {isEnglishConversation ? "Reset" : "リセット"}
            </button>
          </div>

          {/* 形態遷移の長さ。ベンダーの <from>_To_<to> は30本とも同じ実長（7.47秒）で、
              その間は前景レイヤーが遷移に占有されるので、表情や説明ポーズの当て直しも
              ここで決まる長さだけ遅れる。短くすると変身は速いが、あっさり見える。 */}
          {avatarModelConfig.forms && (
            <label
              style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10, flexWrap: "wrap" }}
            >
              <span style={{ minWidth: 92 }}>
                {isEnglishConversation ? "Form change" : "形態変化"}
              </span>
              <input
                type="range"
                min={FORM_TRANSITION_MIN}
                max={FORM_TRANSITION_MAX}
                step={0.1}
                value={formTransitionSeconds ?? authoredTransitionSeconds ?? DEFAULT_FORM_TRANSITION_SECONDS}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  setFormTransitionSeconds(v);
                  saveFormTransitionSeconds(avatarModelId, v);
                }}
                style={{ flex: "1 1 180px" }}
              />
              <span style={{ fontVariantNumeric: "tabular-nums", minWidth: 96 }}>
                {formTransitionSeconds === null
                  ? `${(authoredTransitionSeconds ?? DEFAULT_FORM_TRANSITION_SECONDS).toFixed(2)}s${
                      isEnglishConversation ? " (vendor)" : "（既定）"
                    }`
                  : `${formTransitionSeconds.toFixed(1)}s`}
              </span>
              <button
                disabled={formTransitionSeconds === null}
                onClick={() => {
                  setFormTransitionSeconds(null);
                  saveFormTransitionSeconds(avatarModelId, null);
                }}
              >
                {isEnglishConversation ? "Vendor length" : "既定に戻す"}
              </button>
            </label>
          )}

          {/* 表示位置・大きさ。Cubism の投影行列に渡すのでモデルごとに要調整。
              通常時と画像表示時の2組を並べて出し、どちらも個別に動かせるようにする
              （片方を詰めるために実際にその状態を作らなくてよい）。
              いま効いている側はバッジを基本カラーにして見分ける。 */}
          {([
            { viewKey: "normal", ja: "通常時", en: "Normal" },
            { viewKey: "withImage", ja: "画像表示時", en: "With image" },
          ] as const).map((row) => {
            const active = avatarViewKey === row.viewKey;
            const view = avatarViews[row.viewKey];
            return (
              <div
                key={row.viewKey}
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  gap: 16,
                  marginBottom: 8,
                  fontSize: 13,
                  alignItems: "center",
                  // 効いていない側は少し沈めて、どちらを見ているか迷わないようにする
                  opacity: active ? 1 : 0.65,
                }}
              >
                <span
                  style={{
                    padding: "2px 8px",
                    borderRadius: 10,
                    background: active ? SUBTITLE_COLOR : "#999",
                    color: "#fff",
                    fontSize: 12,
                    fontWeight: 600,
                    whiteSpace: "nowrap",
                    minWidth: 78,
                    textAlign: "center",
                  }}
                >
                  {isEnglishConversation ? row.en : row.ja}
                </span>
                {([
                  { key: "scale", label: isEnglishConversation ? "Size" : "大きさ", min: 0.2, max: 4, step: 0.05 },
                  { key: "offsetX", label: isEnglishConversation ? "X" : "左右", min: -2, max: 2, step: 0.02 },
                  { key: "offsetY", label: isEnglishConversation ? "Y" : "上下", min: -2, max: 2, step: 0.02 },
                ] as const).map((c) => (
                  <label key={c.key} style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <span>{c.label}</span>
                    <input
                      type="range"
                      min={c.min}
                      max={c.max}
                      step={c.step}
                      value={view[c.key]}
                      onChange={(e) =>
                        updateAvatarViews((v) => ({
                          ...v,
                          [row.viewKey]: { ...v[row.viewKey], [c.key]: parseFloat(e.target.value) },
                        }))
                      }
                    />
                    <strong style={{ minWidth: 42 }}>{view[c.key].toFixed(2)}</strong>
                  </label>
                ))}
                {/* AI 側の吹き出しの上端(px)。アバターの一部としてこの行に同居させる。
                    上の3つが Cubism の投影行列なのに対しこれは DOM の `top` なので、
                    値の持ち場所も別（subtitleTops / localStorage の別キー）。
                    同じ行にあるのは「通常時 / 画像表示時」という同じ切り替えで動くからで、
                    判定は上の3つとまったく同じ avatarViewKey を見ている。 */}
                <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <span>{isEnglishConversation ? "Bubble Y" : "吹き出し上下"}</span>
                  <input
                    type="range"
                    min={SUBTITLE_TOP_MIN}
                    max={SUBTITLE_TOP_MAX}
                    step={2}
                    value={subtitleTops[row.viewKey]}
                    onChange={(e) =>
                      updateSubtitleTops((t) => ({
                        ...t,
                        [row.viewKey]: parseFloat(e.target.value),
                      }))
                    }
                    disabled={!subtitleEnabled}
                  />
                  <strong style={{ minWidth: 42 }}>{subtitleTops[row.viewKey]}px</strong>
                </label>
                {/* リセットとコピーはこの行ぜんぶ（枠取り＋吹き出し）を対象にする。
                    同じ行に並べておきながら片方だけ戻る/写るほうが分かりにくい。 */}
                <button
                  onClick={() => {
                    updateAvatarViews((v) => ({
                      ...v,
                      [row.viewKey]: viewsOf(avatarModelConfig)[row.viewKey],
                    }));
                    updateSubtitleTops((t) => ({
                      ...t,
                      [row.viewKey]: DEFAULT_SUBTITLE_TOPS[row.viewKey],
                    }));
                  }}
                >
                  {isEnglishConversation ? "Reset" : "リセット"}
                </button>
                {/* 片方を詰めたらもう片方へ写せるようにしておく（吹き出しも一緒に） */}
                <button
                  onClick={() => {
                    const other = row.viewKey === "normal" ? "withImage" : "normal";
                    updateAvatarViews((v) => ({ ...v, [other]: { ...v[row.viewKey] } }));
                    updateSubtitleTops((t) => ({ ...t, [other]: t[row.viewKey] }));
                  }}
                >
                  {isEnglishConversation ? "Copy to other" : "もう一方へコピー"}
                </button>
              </div>
            );
          })}

          {/* 画像ウィンドウ自身の大きさ・左右・上下。アバターとは別の対象なので行を分ける。
              画像が出ていないときは効かないので薄く沈めておく。 */}
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              gap: 16,
              marginBottom: 8,
              fontSize: 13,
              alignItems: "center",
              opacity: displayedImage ? 1 : 0.65,
            }}
          >
            <span
              style={{
                padding: "2px 8px",
                borderRadius: 10,
                background: displayedImage ? SUBTITLE_COLOR : "#999",
                color: "#fff",
                fontSize: 12,
                fontWeight: 600,
                whiteSpace: "nowrap",
                minWidth: 78,
                textAlign: "center",
              }}
            >
              {isEnglishConversation ? "Image" : "画像"}
            </span>
            {([
              { key: "scale", label: isEnglishConversation ? "Size" : "大きさ", min: 0.2, max: 3, step: 0.05 },
              { key: "offsetX", label: isEnglishConversation ? "X" : "左右", min: -1, max: 1, step: 0.02 },
              { key: "offsetY", label: isEnglishConversation ? "Y" : "上下", min: -1, max: 1, step: 0.02 },
            ] as const).map((c) => (
              <label key={c.key} style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <span>{c.label}</span>
                <input
                  type="range"
                  min={c.min}
                  max={c.max}
                  step={c.step}
                  value={imageView[c.key]}
                  onChange={(e) =>
                    setImageView((v) => ({ ...v, [c.key]: parseFloat(e.target.value) }))
                  }
                />
                <strong style={{ minWidth: 42 }}>{imageView[c.key].toFixed(2)}</strong>
              </label>
            ))}
            {/* キャプション（タイトル・掲載先・URL）の文字サイズ。
                スライダーはタイトルの rem を指定し、掲載先と URL は CAPTION_SCALE の比で従う。 */}
            <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <span>{isEnglishConversation ? "Caption" : "キャプション文字"}</span>
              <input
                type="range"
                min={0.6}
                max={2.5}
                step={0.05}
                value={captionFontSize}
                onChange={(e) => setCaptionFontSize(parseFloat(e.target.value))}
              />
              <strong style={{ minWidth: 52 }}>{captionFontSize.toFixed(2)}rem</strong>
            </label>
            <button
              onClick={() => {
                setImageView(DEFAULT_IMAGE_VIEW);
                setCaptionFontSize(DEFAULT_CAPTION_FONT_SIZE);
              }}
            >
              {isEnglishConversation ? "Reset" : "リセット"}
            </button>
          </div>

          <div style={{ marginBottom: 10 }}>
            <div style={{ fontSize: 12, opacity: 0.8, marginBottom: 4 }}>
              {isEnglishConversation ? "Expression" : "表情 (exp)"}
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {AVATAR_EXPRESSIONS.map((e) => {
                const supported = isExpressionSupported(e.key);
                return (
                  <button
                    key={e.key}
                    onClick={() => pickExpression(e.key)}
                    disabled={!supported}
                    title={supported ? e.key : `${e.key} (not available on this model/form)`}
                    style={avatarDebugButtonStyle(avatarExpression === e.key)}
                  >
                    {isEnglishConversation ? e.en : e.ja}
                  </button>
                );
              })}
            </div>
          </div>

          <div>
            <div style={{ fontSize: 12, opacity: 0.8, marginBottom: 4 }}>
              {isEnglishConversation ? "Motion" : "モーション"}
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {AVATAR_MOTIONS.map((m) => {
                const supported = isMotionSupported(m.key);
                return (
                  <button
                    key={m.key}
                    onClick={() => pickMotion(m.key)}
                    disabled={!supported}
                    title={supported ? m.key : `${m.key} (not available on this model/form)`}
                    style={avatarDebugButtonStyle(avatarMotion === m.key)}
                  >
                    {isEnglishConversation ? m.en : m.ja}
                  </button>
                );
              })}
            </div>
          </div>
        </section>

        <div style={{ marginTop: 16, minHeight: 32 }}>
          {aiPhase === "listening" && (
            <Status label="Listening…" />
          )}

          {aiPhase === "thinking" && (
            <Status label="AI is thinking…" spinning />
          )}

          {aiPhase === "speaking" && (
            <Status label="AI is speaking…" spinning />
          )}

          <div style={{ marginTop: 6, fontSize: 12, opacity: 0.7 }}>
            Motion: <strong>{avatarMotion ?? "none"}</strong> | Phase: <strong>{motionPhase}</strong>
            <br />
            Expression: <strong>{avatarExpression ?? "none"}</strong> | Phase: <strong>{expressionPhase}</strong>
          </div>
        </div>
        {error && (
          <p style={{ color: "red", whiteSpace: "pre-wrap", marginTop: 12 }}>
            Error: {error}
          </p>
        )}

        <section style={{ marginTop: 18 }}>
          <h2>Partial</h2>
          <div style={{ minHeight: 56, padding: 10, border: "1px solid #555", borderRadius: 10, whiteSpace: "pre-wrap" }}>
            {partial || "(waiting for speech)"}
          </div>
        </section>

        <section style={{ marginTop: 18 }}>
          <h2>Final (completed)</h2>
          <div style={{ maxHeight: 180, overflowY: "auto", padding: 10, border: "1px solid #555", borderRadius: 10 }}>
            {finals.length === 0 ? (
              <p>(none yet)</p>
            ) : (
              finals.map((t, i) => (
                <div key={i} style={{ padding: "6px 0", borderBottom: "1px solid #333" }}>
                  {t}
                </div>
              ))
            )}
          </div>
        </section>

        <section style={{ marginTop: 18 }}>
          <h2>Chat</h2>
          <div style={{ maxHeight: 240, overflowY: "auto", padding: 10, border: "1px solid #555", borderRadius: 10, fontSize: "0.9rem" }}>
            {messages.length === 0 ? (
              <p>(none yet)</p>
            ) : (
              messages.map((m, idx) => (
                <div key={idx} style={{ marginBottom: 10, textAlign: m.role === "user" ? "right" : "left" }}>
                  <div style={{ display: "inline-block", padding: "8px 10px", borderRadius: 12, background: m.role === "user" ? "#1e88e5" : "#444", color: "#fff", whiteSpace: "pre-wrap", maxWidth: "92%" }}>
                    <div style={{ fontSize: 12, opacity: 0.8 }}>{m.role === "user" ? "You" : "AI"}</div>
                    {m.content}
                    {m.image && (
                      <img
                        src={`/images/${m.image.filename}`}
                        alt={m.image.title}
                        style={{
                          display: failedImages.has(m.image.filename) ? "none" : "block",
                          marginTop: 6,
                          maxWidth: 200,
                          maxHeight: 150,
                          borderRadius: 6,
                          cursor: "pointer",
                        }}
                        onClick={() => showImage(m.image!)}
                        onError={() => markImageFailed(m.image!.filename)}
                      />
                    )}
                    {m.image?.ref && (
                      <div style={{ fontSize: 11, opacity: 0.85, marginTop: 4 }}>
                        {m.image.ref}
                        {m.image.year != null ? ` ${m.image.year}` : ""}
                      </div>
                    )}
                  </div>
                  
                  {m.meta && (
                  <div style={{ fontSize: 11, opacity: 0.8, marginTop: 6 }}>
                    {m.role === "user" && m.meta.sttMs != null && <span>STT: {m.meta.sttMs}ms</span>}
                    {m.role === "user" && m.meta.arrayx && (
                      <span style={{ marginLeft: 10 }}>
                        ArrayX #{m.meta.arrayx.sourceId}
                        {m.meta.arrayx.azimuthDeg != null && ` az ${Math.round(m.meta.arrayx.azimuthDeg)}°`}
                        {m.meta.arrayx.elevationDeg != null && ` el ${Math.round(m.meta.arrayx.elevationDeg)}°`}
                        {m.meta.arrayx.powerDb != null && ` ${m.meta.arrayx.powerDb.toFixed(1)}dB`}
                      </span>
                    )}
                    {m.role === "assistant" && (
                      <>
                        {m.meta.chatMs != null && <span>Chat: {m.meta.chatMs}ms</span>}
                        {m.meta.ttsMs != null && <span style={{ marginLeft: 10 }}>TTS: {m.meta.ttsMs}ms</span>}
                      </>
                    )}
                  </div>
                )}
                </div>
                
              ))
            )}
          </div>
        </section>

        <TodoPanel
          refreshKey={todoRefreshKey}
          onDueNotification={(text) => sendTextToChat(text)}
          isEnglishConversation={isEnglishConversation}
        />
        {/* ---- 接続先一覧（パネルの一番下。Host/Port の変更と再接続） ---- */}
        <ConnectionsPanel
          isEnglish={isEnglishConversation}
          inputSource={isMicOn ? inputSource : null}
          onRestartInput={(kind) => void restartInput(kind)}
          liveNotes={inputSource === "arrayx" && arrayxStatus ? { arrayx: `ArrayX: ${arrayxStatus}` } : undefined}
        />
      </div>
    </>
  );
}

export default App;

// ---- helpers ----
function floatTo16BitPCMResampled(input: Float32Array, inRate: number, outRate: number): Int16Array {
  if (inRate === outRate) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const s = Math.max(-1, Math.min(1, input[i]));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }
  const ratio = inRate / outRate;
  const newLen = Math.floor(input.length / ratio);
  const out = new Int16Array(newLen);
  for (let i = 0; i < newLen; i++) {
    const idx = i * ratio;
    const idx0 = Math.floor(idx);
    const idx1 = Math.min(idx0 + 1, input.length - 1);
    const frac = idx - idx0;
    const sample = input[idx0] * (1 - frac) + input[idx1] * frac;
    const s = Math.max(-1, Math.min(1, sample));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

function base64FromInt16(int16: Int16Array): string {
  const bytes = new Uint8Array(int16.buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}


// Spinner とステータス表示コンポーネント
function Status({
  label,
  spinning = false,
}: {
  label: string;
  spinning?: boolean;
}) {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
      {spinning && <Spinner />}
      <span style={{ opacity: 0.85 }}>{label}</span>
    </div>
  );
}

function Spinner() {
  return (
    <div
      style={{
        width: 16,
        height: 16,
        border: "2px solid #555",
        borderTopColor: "transparent",
        borderRadius: "50%",
        animation: "spin 1s linear infinite",
      }}
    />
  );
}
