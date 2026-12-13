/**
 * The two rules behind "sign me back in as Guest automatically".
 *
 * The app's sign-in form defaults to the username `Guest` with an empty password. A
 * Jellyfin server with a password-less Guest account accepts that through
 * `/Users/AuthenticateByName`, so the form works even on a server whose `/Users/Public`
 * list is empty — the list is exactly what `authenticateAsGuest` needs, which is why such
 * a server shows the sign-in form to a visitor whose form would have worked.
 *
 * Pressing that form's button in the background is only safe with those default
 * credentials, and only a bounded number of times per server: a server that keeps
 * refusing must not be knocked on forever by a page that keeps failing.
 */

const DEFAULT_GUEST_NAME = 'guest'

/**
 * True only for the credentials the sign-in form ships with: the Guest username and an
 * empty password. Names are compared trimmed and case-insensitively (Jellyfin usernames
 * are); a password — even whitespace — means a visitor typed something, and a background
 * retry must not answer for them.
 */
export function isDefaultGuestCreds(username: string, password: string): boolean {
  if (password.length > 0) {
    return false
  }
  return username.trim().toLowerCase() === DEFAULT_GUEST_NAME
}

export type AutoSignInBudget = {
  /** Attempts spent for this server URL. */
  attempts: (serverUrl: string) => number
  /** Spend one attempt. A spent budget does not grow past the cap. */
  spend: (serverUrl: string) => void
  /** Refill after a sign-in succeeded: a revoked token deserves a re-login, every time. */
  reset: (serverUrl: string) => void
  /** True when no automatic attempt may run for this server URL. */
  exhausted: (serverUrl: string) => boolean
}

/**
 * A per-server attempt budget. It bounds failures, not logins: every success refills it,
 * so a server that revokes tokens on and on keeps getting exactly one re-login per
 * revocation, while a server that refuses Guest spends the cap and goes quiet.
 */
export function createAutoSignInBudget(max: number): AutoSignInBudget {
  const cap = Math.max(1, Math.floor(max))
  const spent = new Map<string, number>()

  const attempts = (serverUrl: string): number => spent.get(serverUrl) ?? 0

  return {
    attempts,
    spend: (serverUrl: string): void => {
      const next = Math.min(cap, attempts(serverUrl) + 1)
      spent.set(serverUrl, next)
    },
    reset: (serverUrl: string): void => {
      spent.set(serverUrl, 0)
    },
    exhausted: (serverUrl: string): boolean => attempts(serverUrl) >= cap,
  }
}
