// Errors that map to HTTP responses ({error, code[, reason]}).

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /**
     * Optional finer machine-readable cause (claim_rejected / bind_rejected),
     * so clients can show their own translated text instead of `message`.
     */
    readonly reason?: string,
  ) {
    super(message);
  }
}

export const badRequest = (code: string, msg: string) => new ApiError(400, code, msg);

export const UNFUNDED_MESSAGE = "The relay is out of gas money for a moment. Your GNOT is safe in the Flick; try again later.";
/** The relayer/attester key cannot pay gas (insufficient funds in simulation). */
export const unfundedError = () => new ApiError(503, "relay_unfunded", UNFUNDED_MESSAGE);
/** The gnokey queue is full. */
export const busyError = () =>
  new ApiError(503, "busy", "The relay is busy right now. Your GNOT is safe in the Flick; try again in a minute.");
