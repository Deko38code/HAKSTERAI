/* cpuAlarm.js — the CPU load alarm: when to stop and fix the box, and when it is
 * light enough to work again.
 *
 * Owner, 2026-11-30: "and when u work add cpu warning alarm to know when to fix
 * high loads cpu etc or when to work light".
 *
 * Two outputs come from one reading, and they can never disagree because both
 * are computed here from the same numbers:
 *
 *   cpuLevel()     one of hot / busy / light / ok / unknown — the headline
 *   cpuBadge()     the short flag the header row carries (⚠ CPU HOT / ◔ busy /
 *                  ✓ light), so the state is visible at a glance while working
 *   cpuAlarmText()the full, measured sentence the transcript carries once when
 *                  the box crosses in or out of hot — the actual alarm
 *
 * The load side is not decoration: on this box a high load with an idle CPU is
 * iowait (disk), and load average counts uninterruptible tasks, so `load1` per
 * core catches the case a CPU percentage alone would call "light" (§40.5, the
 * same distinction the memory bar draws).
 *
 * Nothing here guesses (§10, §13): a value that was not measured is left out of
 * the sentence rather than rendered as a zero, and a machine with no reading at
 * all is `unknown`, which draws no badge and raises no alarm. Where Windows has
 * no real load average, useHostStats already reports null and only the CPU
 * percentage is judged.
 *
 * Hysteresis + confirmation keep it from crying wolf: entering hot takes a
 * higher reading than leaving it (85 % / 1.0× cores in, 65 % / 0.8× out), and
 * the hook that drives this module requires the state to hold for more than one
 * sample before anything is said (`confirmSamples`), so a one-second spike is
 * smoothed away instead of announced.
 */

export const CPU_ALARM = Object.freeze({
  // Enter hot at these readings; leave hot only below the *cool* ones.
  hotPct: 85,
  coolPct: 65,
  hotLoadRatio: 1.0,   // load1 / cores
  coolLoadRatio: 0.8,
  // Busy is a warning colour in the header, never a transcript alarm.
  busyPct: 60,
  busyLoadRatio: 0.7,
  // Light means "clear to work": low CPU and a low load share, both true.
  lightPct: 30,
  lightLoadRatio: 0.5,
  // Consecutive samples a new state must hold before it is announced.
  confirmSamples: 2,
  // Two hot alarms never land closer together than this (belt and braces —
  // the transition check already prevents repeats without a crossing).
  alarmCooldownMs: 60_000,
});

const num = (v) => {
  const n = Number(v);
  return v == null || !Number.isFinite(n) ? null : n;
};

/** Is this reading hot? `prevLevel` is only used to apply the exit thresholds,
 *  so a box sitting at 70 % after being hot is not called cool on a dip. */
export function isHot(host, prevLevel = null) {
  const cpu = num(host && host.cpuPct);
  const load1 = num(host && host.load1);
  const cores = num(host && host.cores);
  const ratio = load1 != null && cores != null && cores > 0 ? load1 / cores : null;
  const wasHot = prevLevel === 'hot';
  const hotCpu = cpu != null && cpu >= (wasHot ? CPU_ALARM.coolPct : CPU_ALARM.hotPct);
  const hotLoad = ratio != null && ratio >= (wasHot ? CPU_ALARM.coolLoadRatio : CPU_ALARM.hotLoadRatio);
  return hotCpu || hotLoad;
}

/** The state this reading is in: hot / busy / light / ok / unknown. */
export function cpuLevel(host, prevLevel = null) {
  const cpu = num(host && host.cpuPct);
  const load1 = num(host && host.load1);
  const cores = num(host && host.cores);
  const ratio = load1 != null && cores != null && cores > 0 ? load1 / cores : null;
  if (cpu == null && ratio == null) return 'unknown';
  if (isHot(host, prevLevel)) return 'hot';
  if ((cpu != null && cpu >= CPU_ALARM.busyPct) || (ratio != null && ratio >= CPU_ALARM.busyLoadRatio)) return 'busy';
  if ((cpu == null || cpu <= CPU_ALARM.lightPct) && (ratio == null || ratio <= CPU_ALARM.lightLoadRatio)) return 'light';
  return 'ok';
}

/** The short flag the header row carries. `null` for ok/unknown — a header that
 *  always shouts is a header nobody reads. */
export function cpuBadge(level) {
  switch (level) {
    case 'hot':
      return { glyph: '⚠', label: 'CPU HOT', fg: 'red', bold: true, text: '⚠ CPU HOT' };
    case 'busy':
      return { glyph: '◔', label: 'busy', fg: 'yellow', bold: false, text: '◔ busy' };
    case 'light':
      return { glyph: '✓', label: 'light', fg: 'green', bold: false, text: '✓ light' };
    default:
      return null;
  }
}

/** One measured sentence, for the transcript. Only figures that exist are in
 *  it. `kind` is 'hot' (the alarm) or 'cooled' (the all-clear). */
export function cpuAlarmText(kind, host) {
  const cpu = num(host && host.cpuPct);
  const load1 = num(host && host.load1);
  const cores = num(host && host.cores);
  const bits = [];
  if (cpu != null) bits.push(`CPU ${Math.round(cpu)}%`);
  if (load1 != null) {
    bits.push(cores != null
      ? `load ${load1.toFixed(2)} on ${cores} core${cores === 1 ? '' : 's'}`
      : `load ${load1.toFixed(2)}`);
  }
  const reading = bits.length ? bits.join(' · ') : 'CPU load';
  if (kind === 'hot') {
    return `⚠ ${reading} — hold heavy work until it cools`;
  }
  if (kind === 'cooled') {
    return `✓ ${reading} — cooled, light, clear to work`;
  }
  return '';
}

export default cpuLevel;
