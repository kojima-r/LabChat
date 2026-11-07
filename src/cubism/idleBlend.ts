// 2本の待機ループをクロスフェードさせる重みの状態機械。
//
// riken-live2d-controller 0.1.1 の src/cubism/idleBlend.ts をそのまま移植したもの
// （あちらでは tests/idleBlend.test.ts で単体テストされている）。
// 副作用も Cubism 依存も無いので、ここも純粋関数のまま保つ。
//
// ベンダーは待機ループを 通常用(default_idle) と 五感用(senses_idle) の2本に分けている。
// 0.1.1 ではこの2本を「止めずに常時・同位相で回し」、形態が変わったら senses 側の重みだけを
// 0↔1 へコサイン補間する方式に変わった。切り替え時にループを止めないので位相が跳ばない。

export type IdleBlendState = {
  /** 補間の開始値 */
  from: number;
  /** 現在値（= senses_idle に与える重み 0..1） */
  value: number;
  /** 目標値 */
  target: number;
  /** 補間の経過秒 */
  elapsed: number;
  /** 補間の長さ（秒）。0 なら即座に目標値へ */
  duration: number;
};

/** 補間していない（= value に落ち着いている）状態。 */
export function settledIdleBlend(value: number): IdleBlendState {
  return { from: value, value, target: value, elapsed: 0, duration: 0 };
}

/**
 * 目標値への補間を開始する。
 * duration は呼び出し側が「前景モーションの実長」を渡す想定で、固定値を決め打ちしない
 * （ベンダーが形態遷移モーションに持たせた時間にそのまま合わせる）。
 */
export function beginIdleBlend(state: IdleBlendState, target: number, duration: number): IdleBlendState {
  const clamped = Math.max(0, Math.min(1, target));
  if (clamped === state.value) return settledIdleBlend(clamped);
  return { from: state.value, value: state.value, target: clamped, elapsed: 0, duration: Math.max(0, duration) };
}

/** 1フレーム進める。 */
export function advanceIdleBlend(state: IdleBlendState, deltaSeconds: number): IdleBlendState {
  if (state.value === state.target) return state;
  if (state.duration === 0) return settledIdleBlend(state.target);

  const elapsed = Math.min(state.duration, state.elapsed + Math.max(0, deltaSeconds));
  const progress = elapsed / state.duration;
  // コサインイージング（両端で速度0）
  const eased = 0.5 - 0.5 * Math.cos(Math.PI * progress);
  const value = state.from + (state.target - state.from) * eased;

  return progress >= 1 ? settledIdleBlend(state.target) : { ...state, value, elapsed };
}
