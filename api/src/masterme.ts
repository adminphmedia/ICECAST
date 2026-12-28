/** Controls and presets of master_me by Klaus Scheuermann (GPL-3.0, https://github.com/trummerschlunk/master_me), version 1.3.1. The names are those of its LADSPA plugin. */
type Kind = 'bool' | 'int' | 'float'
export const CONTROLS: Record<string, [Kind, number, number]> = {
  target: ['int', -50, -2], input_gain: ['float', -100, 24], phase_l: ['bool', 0, 1], phase_r: ['bool', 0, 1], mono: ['bool', 0, 1],
  dc_blocker: ['bool', 0, 1], stereo_correct: ['bool', 0, 1], gate_bypass: ['bool', 0, 1], gate_threshold: ['float', -90, 0], gate_attack: ['float', 0, 100],
  gate_hold: ['float', 0, 500], gate_release: ['float', 50, 5000], eq_bypass: ['bool', 0, 1], eq_highpass_freq: ['float', 5, 1000], eq_tilt_gain: ['float', -6, 6],
  eq_side_gain: ['float', 0, 12], eq_side_freq: ['float', 200, 5000], eq_side_bandwidth: ['float', 0.5, 4], leveler_bypass: ['bool', 0, 1], leveler_speed: ['int', 0, 100],
  leveler_brake_threshold: ['float', -90, 0], leveler_max: ['float', 0, 60], leveler_max__: ['float', 0, 60], kneecomp_bypass: ['bool', 0, 1], kneecomp_strength: ['int', 0, 100],
  kneecomp_tar_thresh: ['float', -12, 6], kneecomp_attack: ['float', 1, 100], kneecomp_release: ['float', 1, 1000], kneecomp_knee: ['float', 0, 30], kneecomp_link: ['int', 0, 100],
  kneecomp_ff_fb: ['int', 0, 100], kneecomp_makeup: ['float', -10, 10], kneecomp_dry_wet: ['int', 0, 100], mscomp_bypass: ['bool', 0, 1], low_strength: ['int', 0, 100],
  low_tar_thresh: ['float', -12, 12], low_attack: ['float', 0, 100], low_release: ['float', 1, 1000], low_knee: ['float', 0, 30], low_link: ['int', 0, 100],
  low_crossover: ['float', 20, 4000], high_strength: ['int', 0, 100], high_tar_thresh: ['float', -12, 12], high_attack: ['float', 0, 100], high_release: ['float', 1, 1000],
  high_knee: ['float', 0, 30], high_link: ['int', 0, 100], high_crossover: ['float', 5000, 20000], makeup: ['float', -6, 6], limiter_bypass: ['bool', 0, 1],
  limiter_strength: ['int', 0, 100], limiter_tar_thresh: ['float', -12, 12], limiter_attack: ['float', 0, 100], limiter_release: ['float', 1, 400], limiter_knee: ['float', 0, 12],
  limiter_ff_fb: ['int', 0, 100], limiter_makeup: ['float', -10, 10], brickwall_bypass: ['bool', 0, 1], brickwall_ceiling: ['float', -6, 0], brickwall_release: ['float', 5, 100],
}
const base = { target: -14, input_gain: 0, phase_l: false, phase_r: false, mono: false, dc_blocker: true, stereo_correct: false, gate_bypass: true, gate_threshold: -90, gate_attack: 1, gate_hold: 50, gate_release: 500, eq_bypass: false, eq_highpass_freq: 20, eq_tilt_gain: 0, eq_side_gain: 0, eq_side_freq: 600, eq_side_bandwidth: 1, leveler_bypass: false, leveler_speed: 50, leveler_brake_threshold: -20, leveler_max: 30, leveler_max__: 30, kneecomp_bypass: true, kneecomp_strength: 15, kneecomp_tar_thresh: -6, kneecomp_attack: 5, kneecomp_release: 50, kneecomp_knee: 9, kneecomp_link: 60, kneecomp_ff_fb: 50, kneecomp_makeup: 0, kneecomp_dry_wet: 50, mscomp_bypass: false, low_strength: 20, low_tar_thresh: -6, low_attack: 10, low_release: 80, low_knee: 12, low_link: 70, low_crossover: 60, high_strength: 40, high_tar_thresh: -8, high_attack: 0, high_release: 50, high_knee: 12, high_link: 30, high_crossover: 8000, makeup: 1, limiter_bypass: false, limiter_strength: 80, limiter_tar_thresh: 3, limiter_attack: 1, limiter_release: 40, limiter_knee: 3, limiter_ff_fb: 50, limiter_makeup: 0, brickwall_bypass: false, brickwall_ceiling: -1, brickwall_release: 75 }
export const PRESETS: Record<string, Record<string, number | boolean>> = {
  'streaming': { ...base },
  'podcast': { ...base, target: -16 },
  'ebu-r128': { ...base, target: -23, leveler_speed: 40 },
  'speech': { ...base, target: -16, leveler_speed: 40, kneecomp_bypass: false, low_tar_thresh: -5, high_tar_thresh: -7 },
  'music': { ...base, target: -16, dc_blocker: false, gate_attack: 0, gate_release: 430.5, eq_highpass_freq: 5, eq_side_gain: 1, leveler_speed: 20, leveler_brake_threshold: -10, leveler_max: 10, leveler_max__: 10, kneecomp_bypass: false, kneecomp_strength: 20, kneecomp_tar_thresh: -4, kneecomp_attack: 20, kneecomp_release: 340, kneecomp_knee: 6, low_strength: 10, low_tar_thresh: -3, low_attack: 15, low_release: 150, high_strength: 30, high_tar_thresh: -12, high_attack: 8, high_release: 30, limiter_tar_thresh: 6, limiter_attack: 3 },
}
/** Arguments of the operator in the engine's language. */
export function masterMe(m: { preset: string; targetLufs?: number | null; values?: Record<string, number | boolean> }): string {
  const v: Record<string, number | boolean> = { ...(PRESETS[m.preset] ?? PRESETS.streaming!), ...(m.targetLufs ? { target: Math.round(m.targetLufs) } : {}), ...m.values }
  return Object.entries(v).filter(([k]) => k in CONTROLS).map(([k, x]) => { const [t, min, max] = CONTROLS[k]!, n = Math.max(min, Math.min(max, Number(x))); return `${k}=${t === 'bool' ? !!x : t === 'int' ? Math.round(n) : Number.isInteger(n) ? `${n}.` : String(n)}` }).join(', ')
}
