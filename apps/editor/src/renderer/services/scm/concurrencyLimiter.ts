/**
 * Runs async tasks with a bounded number in flight. Used while hydrating SCM
 * review files (one `git show` per file) and by the HEAD-content cache.
 */
export function createConcurrencyLimiter(limit: number) {
  const safeLimit = Math.max(1, Math.floor(limit))
  let active = 0
  const queue: (() => void)[] = []

  const release = (): void => {
    active--
    const next = queue.shift()
    if (next) next()
  }

  return function run<T>(task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const start = (): void => {
        active++
        task().then(resolve, reject).finally(release)
      }
      if (active < safeLimit) start()
      else queue.push(start)
    })
  }
}
