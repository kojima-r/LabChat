// 画面への収め方（投影行列の scale / offsetX / offsetY）を時間をかけて動かす状態機械。
//
// 通常時と論文ウィンドウ表示時でアバターの大きさ・左右・上下を出し分けているが、
// その切り替えをそのまま代入すると画が1フレームで飛ぶ。形態遷移にベンダーの
// モーションが付いたので、カメラ側だけ瞬間移動なのが目立つ。
//
// idleBlend.ts と同じ方針で、副作用も Cubism 依存も持たない純粋関数にしてある
// （`ViewTransform` だけは型として借りる）。イージングも同じコサイン（両端で速度0）。

import type { ViewTransform } from "./CubismLive2DModel";

export type ViewTweenState = {
  /** 補間の開始値 */
  from: ViewTransform;
  /** 現在値（描画に渡す値） */
  value: ViewTransform;
  /** 目標値 */
  target: ViewTransform;
  /** 補間の経過秒 */
  elapsed: number;
  /** 補間の長さ（秒）。0 なら即座に目標値へ */
  duration: number;
};

/**
 * 画像ウィンドウの開閉にあわせてカメラを動かす時間（秒）。
 *
 * 形態遷移モーション（7.47秒）には**あわせない**。画像ウィンドウ自体は即座に出るので、
 * カメラがそれに追いつくのに7秒かけると、その間ずっとアバターと画像の位置関係が
 * 崩れたままになる。カメラワークとして自然に見える範囲の短い時間にする。
 */
export const VIEW_TWEEN_SECONDS = 0.6;

export function sameViewTransform(a: ViewTransform, b: ViewTransform): boolean {
  return a.scale === b.scale && a.offsetX === b.offsetX && a.offsetY === b.offsetY;
}

/** 補間していない（= value に落ち着いている）状態。 */
export function settledViewTween(value: ViewTransform): ViewTweenState {
  return { from: value, value, target: value, elapsed: 0, duration: 0 };
}

/** 目標値への補間を開始する。duration が 0 以下なら即座に移る。 */
export function beginViewTween(
  state: ViewTweenState,
  target: ViewTransform,
  duration: number,
): ViewTweenState {
  if (duration <= 0 || sameViewTransform(state.value, target)) return settledViewTween(target);
  return { from: state.value, value: state.value, target, elapsed: 0, duration };
}

/** 1フレーム進める。 */
export function advanceViewTween(state: ViewTweenState, deltaSeconds: number): ViewTweenState {
  if (state.duration === 0) return state;

  const elapsed = Math.min(state.duration, state.elapsed + Math.max(0, deltaSeconds));
  const progress = elapsed / state.duration;
  // コサインイージング（両端で速度0）
  const eased = 0.5 - 0.5 * Math.cos(Math.PI * progress);
  if (progress >= 1) return settledViewTween(state.target);

  const lerp = (a: number, b: number) => a + (b - a) * eased;
  return {
    ...state,
    elapsed,
    value: {
      scale: lerp(state.from.scale, state.target.scale),
      offsetX: lerp(state.from.offsetX, state.target.offsetX),
      offsetY: lerp(state.from.offsetY, state.target.offsetY),
    },
  };
}
