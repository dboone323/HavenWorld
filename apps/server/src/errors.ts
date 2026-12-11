export class ItemNotFoundError extends Error {
  constructor(message = 'Item not found') {
    super(message);
    this.name = 'ItemNotFoundError';
  }
}

export class InsufficientFundsError extends Error {
  constructor(message = 'Insufficient funds') {
    super(message);
    this.name = 'InsufficientFundsError';
  }
}

export class InsufficientMaterialsError extends Error {
  constructor(message = 'Insufficient materials for crafting') {
    super(message);
    this.name = 'InsufficientMaterialsError';
  }
}

export class CraftNotReadyError extends Error {
  constructor(message = 'Craft is not yet ready to claim') {
    super(message);
    this.name = 'CraftNotReadyError';
  }
}

/** Extracts a safe error message from an unknown caught value. */
export function getErrorMessage(err: unknown, fallback = 'Unknown error'): string {
  if (err instanceof Error && err.message) {
    return err.message;
  }
  if (
    typeof err === 'object' &&
    err !== null &&
    'message' in err &&
    typeof (err as { message: unknown }).message === 'string'
  ) {
    return (err as { message: string }).message || fallback;
  }
  return fallback;
}

/** Extracts an optional string error code (e.g. Prisma P2003) from an unknown caught value. */
export function getErrorCode(err: unknown): string | undefined {
  if (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    typeof (err as { code: unknown }).code === 'string'
  ) {
    return (err as { code: string }).code;
  }
  return undefined;
}
