import { ZodError } from 'zod';

export interface ValidationDetail {
  readonly path: string;
  readonly message: string;
}

export class HttpError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly details?: readonly ValidationDetail[];

  constructor(
    status: number,
    code: string,
    message: string,
    details?: readonly ValidationDetail[],
  ) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.details = details;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export function fromZodError(err: ZodError): HttpError {
  const details: ValidationDetail[] = err.issues.map((issue) => ({
    path: issue.path.map(String).join('.'),
    message: issue.message,
  }));
  return new HttpError(400, 'VALIDATION_ERROR', 'Request validation failed', details);
}
