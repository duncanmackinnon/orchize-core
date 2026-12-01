export function retryDelay(attempt, baseMs) {
  return baseMs * attempt;
}
