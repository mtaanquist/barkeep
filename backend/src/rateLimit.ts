import rateLimit, { type RateLimitRequestHandler } from "express-rate-limit";

// Slows down password guessing on the sign-in routes. Only *failed* attempts
// count (`skipSuccessfulRequests`), so a whole party signing in for real over
// one shared connection is never turned away — only the guessing is.

const WINDOW_MS = 15 * 60 * 1000;

// Hosts are few people, so a tighter cap on wrong passwords is fine.
export const ADMIN_ATTEMPT_LIMIT = 10;
// A party of guests may all share one home connection, so theirs is looser.
export const GUEST_ATTEMPT_LIMIT = 30;

// Making a bar needs no sign-in, and each one costs two slow password hashes,
// so this counts every attempt. A host makes one or two, not dozens.
export const BAR_CREATION_LIMIT = 5;
const BAR_CREATION_WINDOW_MS = 60 * 60 * 1000;

function limiter(
  max: number,
  { windowMs = WINDOW_MS, onlyFailures = true } = {}
): RateLimitRequestHandler {
  return rateLimit({
    windowMs,
    limit: max,
    skipSuccessfulRequests: onlyFailures,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({
        error: "Too many attempts. Please wait a few minutes and try again.",
      });
    },
  });
}

/** For the bartender and operator sign-ins. */
export const adminLoginLimiter = (): RateLimitRequestHandler =>
  limiter(ADMIN_ATTEMPT_LIMIT);

/** For the guest sign-ins, which a crowd may all come through at once. */
export const guestLoginLimiter = (): RateLimitRequestHandler =>
  limiter(GUEST_ATTEMPT_LIMIT);

/** For making a new bar, which anyone who can reach the site may try. */
export const barCreationLimiter = (): RateLimitRequestHandler =>
  limiter(BAR_CREATION_LIMIT, {
    windowMs: BAR_CREATION_WINDOW_MS,
    onlyFailures: false,
  });
