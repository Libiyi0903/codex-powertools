const weekMs = 7 * 24 * 60 * 60 * 1000

export function weeklyPace(minutes, leftMs, remaining) {
  if (minutes !== 10080 || !(leftMs > 0 && leftMs <= weekMs)) {
    return { reference:null, delta:null }
  }
  const reference = 100 * leftMs / weekMs
  return { reference, delta:remaining - reference }
}
