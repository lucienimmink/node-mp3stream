export class AuthenticationRequiredError extends Error {}
export class InvalidRequestError extends Error {
  constructor(message = "Invalid request") {
    super(message);
  }
}
export class MediaNotFoundError extends Error {}
export class MediaNotReachableError extends Error {}
export class TargetNotFoundError extends Error {}
export class TargetUnavailableError extends Error {}
export class UnsupportedOperationError extends Error {}
export class UnsupportedMediaError extends Error {}
export class InvalidPositionError extends Error {}
export class CommandTimeoutError extends Error {}
