import type { ProviderError, ProviderErrorCode } from "./caye.ts"

/** Builds an Error carrying Caye's ProviderError fields so the host can react to it. */
export function providerError(code: ProviderErrorCode, message: string, extra?: Record<string, unknown>): ProviderError {
  return Object.assign(new Error(message), { code, ...(extra ?? {}) }) as ProviderError
}

export function needsAuth(message: string): ProviderError {
  return providerError("needs-auth", message)
}

export function unavailable(message: string): ProviderError {
  return providerError("unavailable", message)
}

/** retry_after is whole seconds (minimum 1) as Caye's ProviderError expects. */
export function rateLimited(retryAfterSeconds: number): ProviderError {
  const seconds = Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0 ? Math.ceil(retryAfterSeconds) : 60
  return providerError("rate-limited", `Nuvio rate limit reached. Try again in ${Math.max(1, seconds)} seconds.`, {
    retry_after: Math.max(1, seconds),
  })
}

export function errorCode(error: unknown): string {
  if (typeof error === "object" && error !== null && typeof (error as { code?: unknown }).code === "string") {
    return (error as { code: string }).code
  }
  return ""
}

/** Host cancellations and deadlines are not upstream failures; let Caye handle them. */
export function isHostInterruption(error: unknown): boolean {
  const code = errorCode(error)
  return code === "cancelled" || code === "deadline" || code === "canceled"
}
