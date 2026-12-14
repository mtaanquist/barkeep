import type { Request } from "express";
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

// A second count per bar (or for the operator panel), whatever address the
// tries come from. The address can be faked behind some proxies, which would
// reset the first count; this one can't be. Set high enough that a party's
// typos never reach it, low enough that guessing a code is hopeless.
export const ADMIN_ATTEMPTS_PER_BAR = 50;
export const GUEST_ATTEMPTS_PER_BAR = 150;

function limiter(
  max: number,
  {
    windowMs = WINDOW_MS,
    onlyFailures = true,
    keyedBy,
  }: {
    windowMs?: number;
    onlyFailures?: boolean;
    keyedBy?: (req: Request) => string;
  } = {}
): RateLimitRequestHandler {
  return rateLimit({
    windowMs,
    limit: max,
    skipSuccessfulRequests: onlyFailures,
    ...(keyedBy ? { keyGenerator: keyedBy } : {}),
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

/** Which bar a sign-in is for, from the link or the form. */
function barOf(req: Request): string {
  const fromLink = req.params["id"];
  const body = req.body as Record<string, unknown> | undefined;
  return String(fromLink ?? body?.["barId"] ?? "none");
}

/** Wrong bartender codes for one bar, from anywhere. */
export const bartenderLoginsPerBar = (): RateLimitRequestHandler =>
  limiter(ADMIN_ATTEMPTS_PER_BAR, {
    keyedBy: (req) => `bartender:${barOf(req)}`,
  });

/** Wrong operator passwords, from anywhere. There is only one panel. */
export const operatorLoginsOverall = (): RateLimitRequestHandler =>
  limiter(ADMIN_ATTEMPTS_PER_BAR, { keyedBy: () => "operator" });

/** Wrong guest codes and regulars' passwords for one bar, from anywhere. */
export const guestLoginsPerBar = (): RateLimitRequestHandler =>
  limiter(GUEST_ATTEMPTS_PER_BAR, {
    keyedBy: (req) => `guest:${barOf(req)}`,
  });
