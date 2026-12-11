/** Expected, user-presentable failures (as opposed to bugs). `status` mirrors the HTTP semantics. */
export class AppError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}
