export class AdmissionDeniedError extends Error {
  constructor(message, { code = 'admission_denied', details } = {}) {
    super(message);
    this.name = 'AdmissionDeniedError';
    this.code = code;
    this.details = details;
  }
}

export class ExecutionDeniedError extends Error {
  constructor(message, { code = 'execution_denied', details } = {}) {
    super(message);
    this.name = 'ExecutionDeniedError';
    this.code = code;
    this.details = details;
  }
}
