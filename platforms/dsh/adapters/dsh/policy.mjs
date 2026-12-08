/** DSH/Xinchi policy; other platforms do not inherit these thresholds. */
/** Threshold names decided with the integrator: warn 75 / prepare 85 / stop 95 / limit 100. */
export const DEFAULT_LIMITS = Object.freeze({
  /** Local model-request count that makes the plugin tell the user to prepare. */
  warn: 75,
  /** Local model-request count at which a safe-boundary summary is taken. */
  prepare: 85,
  /**
   * Requests at which the auto path stops spending requests and falls back to a
   * local summary. Below `stop`, so protection happens before the upstream cap.
   */
  forceLocal: 93,
  /** Local model-request count at which a local fallback summary replaces a model summary. */
  stop: 95,
  /** Local policy scale for the Xinchi integration; not a verified provider quota. */
  limit: 100,
  /** Context-window ratio that only warns; it never triggers a handoff on its own. */
  capacityWarnRatio: 0.6,
  /** Providers allowed to run the automatic (non-clicked) path. */
  autoProviders: Object.freeze(['xinchi']),
  /** Hard cap on a stored summary, in characters. */
  summaryMaxChars: 20000,
  /** Record budget; live work and assigned destination guards are never pruned. */
  maxRecords: 200,
})


/**
 * Fill a partial limits object from the defaults without keeping foreign keys.
 * @param partial - untrusted caller input.
 * @returns frozen limits.
 */
export function normalizeLimits(partial) {
  const source = partial !== null && typeof partial === 'object' ? partial : {}
  const numbers = {}
  for (const key of ['warn', 'prepare', 'stop', 'limit', 'forceLocal']) {
    const value = source[key]
    numbers[key] = Number.isFinite(value) && value > 0 ? Math.max(1, Math.floor(value)) : DEFAULT_LIMITS[key]
  }
  // Keep them strictly ordered even when a caller overrides only some of them.
  numbers.limit = Math.max(4, numbers.limit)
  numbers.stop = Math.max(3, Math.min(numbers.stop, numbers.limit - 1))
  numbers.prepare = Math.max(2, Math.min(numbers.prepare, numbers.stop - 1))
  numbers.warn = Math.max(1, Math.min(numbers.warn, numbers.prepare - 1))
  numbers.forceLocal = Math.min(Math.max(numbers.forceLocal, numbers.prepare), numbers.stop)
  const ratio = Number.isFinite(source.capacityWarnRatio) && source.capacityWarnRatio > 0
    ? source.capacityWarnRatio
    : DEFAULT_LIMITS.capacityWarnRatio
  const providers = Array.isArray(source.autoProviders) && source.autoProviders.length > 0
    ? source.autoProviders.filter(name => typeof name === 'string')
    : [...DEFAULT_LIMITS.autoProviders]
  return Object.freeze({
    ...numbers,
    capacityWarnRatio: ratio,
    autoProviders: Object.freeze(providers),
    summaryMaxChars: Number.isFinite(source.summaryMaxChars) && source.summaryMaxChars > 0
      ? Math.floor(source.summaryMaxChars)
      : DEFAULT_LIMITS.summaryMaxChars,
    maxRecords: Number.isFinite(source.maxRecords) && source.maxRecords > 0
      ? Math.floor(source.maxRecords)
      : DEFAULT_LIMITS.maxRecords,
  })
}

/**
 * Whether the automatic path may run for this provider.
 * @param provider - provider id from the last `request/context`.
 * @param limits - normalized limits.
 */
export function isAutoProvider(provider, limits) {
  return typeof provider === 'string' && limits.autoProviders.includes(provider)
}
