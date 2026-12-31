import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { TronWeb } from 'tronweb';
import { DEFAULT_ENERGY_PURCHASE_API_URL, validateTrustedUrl } from './trusted-url.js';
import { validateAddress } from './tronweb.js';

export const ENERGY_PURCHASE_PATHS = {
  config: '/v1/config',
  currentPrice: '/v1/price/current',
  poolHealth: '/v1/pool/health',
  quote: '/v1/price',
  buy: '/v1/consumer/energy/buy',
  history: '/v1/consumer/energy/orders/history',
  order: (id: string | number) => `/v1/consumer/energy/orders/${encodeURIComponent(String(id))}`,
} as const;

export { DEFAULT_ENERGY_PURCHASE_API_URL };

export const ENERGY_PURCHASE_TERMINAL_STATES = ['delivered', 'partial', 'failed', 'expired', 'cancelled', 'refunded'] as const;

const ORDER_TTL_MS = 5 * 60 * 1000;
const PAYMENT_RETRY_TIMEOUT_MS = 2 * 60 * 1000;
const PURCHASE_INTENT_TTL_MS = 15 * 60 * 1000;
const EXPIRED_TX_SAFETY_MARGIN_MS = 60 * 1000;
const DETERMINISTIC_PRE_BROADCAST_CODES = new Set([
  'ADDR_OVERFLOW', 'BAD_REQUEST', 'CONFIG_INVALID', 'DUPLICATE_ORDER', 'EMPTY_RECEIVERS',
  'INVALID_DURATION', 'INVALID_RECEIVERS', 'PAYMENT_CALC_FAILED',
  'POOL_INSUFFICIENT', 'PRICE_MOVED', 'RECEIVER_IS_CONTRACT', 'TX_EXPIRED',
]);
const RISK_MUTATION_LOCK_WAIT_MS = 2_000;
const RISK_MUTATION_LOCK_RETRY_MS = 10;
const RISK_FILE = path.join(os.homedir(), '.justlend-cli', 'energy-payment-risks.json');
const mutationLockWaitBuffer = new Int32Array(new SharedArrayBuffer(4));

export class EnergyPurchaseError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly isBusinessError: boolean;
  readonly retryable: boolean;
  readonly details?: unknown;
  paymentRisk?: PublicEnergyPaymentRisk;

  constructor(code: string, message?: string, options: {
    status?: number;
    isBusinessError?: boolean;
    retryable?: boolean;
    details?: unknown;
    cause?: unknown;
  } = {}) {
    super(message || code, { cause: options.cause });
    this.name = 'EnergyPurchaseError';
    this.code = code;
    this.status = options.status;
    this.isBusinessError = options.isBusinessError === true;
    this.retryable = options.retryable === true;
    this.details = options.details;
  }
}

export interface EnergyPurchaseConfig {
  min_energy: number;
  max_energy: number;
  max_batch_receivers: number;
  energy_presets: number[];
  activation_fee_sun?: number;
  supported_durations: string[];
  payment_address?: string;
  [key: string]: unknown;
}

export interface EnergyPurchaseQuote {
  total_sun: number;
  total_trx?: string;
  payment_address: string;
  [key: string]: unknown;
}

export interface SignedEnergyPurchaseRequest {
  receivers: string[];
  energy_per_receiver: number;
  /** Legacy persisted field from pre-production contract drafts. */
  energy?: number;
  duration: string;
  payer_address: string;
  signed_transaction: {
    txID: string;
    raw_data: Record<string, unknown>;
    raw_data_hex: string;
    signature: string[];
    visible: boolean;
  };
}

export type EnergyPaymentChainStatus = 'unknown' | 'observed' | 'included' | 'solidified';
export type EnergyPaymentChainExecution = 'unknown' | 'success' | 'failed';

export interface EnergyPaymentRisk {
  payerAddress: string;
  signedTxId: string;
  createdAt: number;
  expiresAt: number;
  /** Cryptographic raw_data.expiration from the signed transaction (ms). */
  txExpiration?: number;
  paymentConfirmed: boolean;
  /** FullNode observation first, followed by SolidityNode finality. */
  chainStatus?: EnergyPaymentChainStatus;
  chainExecution?: EnergyPaymentChainExecution;
  networkFingerprint?: string;
  signedRequest?: SignedEnergyPurchaseRequest;
  recoveredOrder?: Record<string, unknown>;
}

export interface PublicEnergyPaymentRisk {
  payerAddress: string;
  signedTxId: string;
  createdAt: number;
  expiresAt: number;
  paymentConfirmed: boolean;
  chainStatus: EnergyPaymentChainStatus;
  chainExecution: EnergyPaymentChainExecution;
  networkFingerprint?: string;
  replayAvailable: boolean;
  recoveredOrderId?: string | number;
  recoveredState?: string;
}

function safePublicOrderId(value: unknown): string | number | undefined {
  if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
  return undefined;
}

function safePublicState(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

export function publicPaymentRisk(risk: EnergyPaymentRisk | PublicEnergyPaymentRisk): PublicEnergyPaymentRisk {
  const anyRisk = risk as any;
  const recovered = anyRisk.recoveredOrder && typeof anyRisk.recoveredOrder === 'object' ? anyRisk.recoveredOrder : undefined;
  const batch = recovered?.batch && typeof recovered.batch === 'object' ? recovered.batch : undefined;
  const recoveredOrderId = safePublicOrderId(batch?.id) ?? safePublicOrderId(recovered?.id) ?? safePublicOrderId(anyRisk.recoveredOrderId);
  const recoveredState = safePublicState(batch?.state) ?? safePublicState(recovered?.state) ?? safePublicState(anyRisk.recoveredState);
  return {
    ...(recoveredOrderId !== undefined ? { recoveredOrderId } : {}),
    ...(recoveredState !== undefined ? { recoveredState } : {}),
    payerAddress: risk.payerAddress,
    signedTxId: risk.signedTxId,
    createdAt: risk.createdAt,
    expiresAt: risk.expiresAt,
    paymentConfirmed: risk.paymentConfirmed === true,
    chainStatus: risk.chainStatus || 'unknown',
    chainExecution: risk.chainExecution || 'unknown',
    networkFingerprint: risk.networkFingerprint,
    replayAvailable: anyRisk.signedRequest ? true : anyRisk.replayAvailable === true,
  };
}

export interface StorageLike {
  list(payerAddress: string): EnergyPaymentRisk[];
  save(risk: EnergyPaymentRisk): void;
  remove(payerAddress: string, signedTxId?: string): void;
  acquirePurchaseIntent(payerAddress: string, createdAt: number, expiresAt: number): string;
  releasePurchaseIntent(payerAddress: string, token: string): void;
  finalizePurchaseIntent?(payerAddress: string, token: string, risk: EnergyPaymentRisk): void;
}

interface PurchaseIntent {
  payerAddress: string;
  token: string;
  pid: number;
  createdAt: number;
  expiresAt: number;
}

interface RiskMutationLock {
  token: string;
  pid: number;
  createdAt: number;
}

function storageError(message: string, cause?: unknown): EnergyPurchaseError {
  return new EnergyPurchaseError('RISK_STORAGE_ERROR', message, { cause });
}

function isNodeError(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException)?.code === code;
}

function parsePaymentRisks(raw: string): EnergyPaymentRisk[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw storageError('Energy payment risk file contains invalid JSON; purchases are blocked until it is repaired.', cause);
  }
  if (!Array.isArray(parsed) || !parsed.every((risk): risk is EnergyPaymentRisk => {
    if (!risk || typeof risk !== 'object') return false;
    const candidate = risk as Partial<EnergyPaymentRisk>;
    return typeof candidate.payerAddress === 'string' && candidate.payerAddress.length > 0 &&
      typeof candidate.signedTxId === 'string' && candidate.signedTxId.length > 0 &&
      Number.isSafeInteger(candidate.createdAt) && Number(candidate.createdAt) >= 0 &&
      Number.isSafeInteger(candidate.expiresAt) && Number(candidate.expiresAt) >= 0 &&
      (candidate.txExpiration === undefined || (Number.isSafeInteger(candidate.txExpiration) && Number(candidate.txExpiration) > 0)) &&
      typeof candidate.paymentConfirmed === 'boolean' &&
      (candidate.chainStatus === undefined ||
        ['unknown', 'observed', 'included', 'solidified'].includes(candidate.chainStatus)) &&
      (candidate.chainExecution === undefined ||
        ['unknown', 'success', 'failed'].includes(candidate.chainExecution)) &&
      (candidate.networkFingerprint === undefined ||
        (typeof candidate.networkFingerprint === 'string' && candidate.networkFingerprint.length > 0)) &&
      (candidate.signedRequest === undefined ||
        candidate.signedRequest?.signed_transaction?.txID === candidate.signedTxId);
  })) {
    throw storageError('Energy payment risk file has an invalid schema; purchases are blocked until it is repaired.');
  }
  return parsed;
}

function parsePurchaseIntent(raw: string): PurchaseIntent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw storageError('Energy purchase intent lock contains invalid JSON; purchases remain blocked.', cause);
  }
  const intent = parsed as Partial<PurchaseIntent> | null;
  if (
    !intent || typeof intent !== 'object' || typeof intent.payerAddress !== 'string' ||
    typeof intent.token !== 'string' || intent.token.length === 0 || !Number.isSafeInteger(intent.pid) ||
    !Number.isSafeInteger(intent.createdAt) || !Number.isSafeInteger(intent.expiresAt)
  ) {
    throw storageError('Energy purchase intent lock has an invalid schema; purchases remain blocked.');
  }
  return intent as PurchaseIntent;
}

function parseRiskMutationLock(raw: string): RiskMutationLock {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw storageError('Energy payment risk lock contains invalid JSON; purchases remain blocked.', cause);
  }
  const lock = parsed as Partial<RiskMutationLock> | null;
  if (
    !lock || typeof lock !== 'object' || typeof lock.token !== 'string' || lock.token.length === 0 ||
    !Number.isSafeInteger(lock.pid) || Number(lock.pid) <= 0 ||
    !Number.isSafeInteger(lock.createdAt) || Number(lock.createdAt) < 0
  ) {
    throw storageError('Energy payment risk lock has an invalid schema; purchases remain blocked.');
  }
  return lock as RiskMutationLock;
}

export class FileEnergyPaymentRiskStore implements StorageLike {
  constructor(private readonly filePath = RISK_FILE) {}

  private readAll(): EnergyPaymentRisk[] {
    let raw: string;
    try {
      raw = fs.readFileSync(this.filePath, 'utf8');
    } catch (cause) {
      if (isNodeError(cause, 'ENOENT')) return [];
      throw storageError('Unable to read the energy payment risk file; purchases are blocked.', cause);
    }
    return parsePaymentRisks(raw);
  }

  private writeAll(risks: EnergyPaymentRisk[]): void {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
      const temp = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
      try {
        fs.writeFileSync(temp, JSON.stringify(risks, null, 2), { mode: 0o600 });
        fs.renameSync(temp, this.filePath);
      } finally {
        try {
          fs.unlinkSync(temp);
        } catch (cause) {
          if (!isNodeError(cause, 'ENOENT')) throw cause;
        }
      }
    } catch (cause) {
      if (cause instanceof EnergyPurchaseError) throw cause;
      throw storageError('Unable to persist the energy payment risk file; purchases are blocked.', cause);
    }
  }

  private mutationLockPath(): string {
    return `${this.filePath}.mutation.lock`;
  }

  private acquireMutationLock(): string {
    const lockPath = this.mutationLockPath();
    const deadline = Date.now() + RISK_MUTATION_LOCK_WAIT_MS;
    fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });

    for (;;) {
      const token = randomUUID();
      let descriptor: number;
      try {
        descriptor = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
      } catch (cause) {
        if (!isNodeError(cause, 'EEXIST')) {
          throw storageError('Unable to lock the energy payment risk file; purchases are blocked.', cause);
        }
        if (Date.now() >= deadline) {
          throw new EnergyPurchaseError(
            'RISK_STORAGE_BUSY',
            'The energy payment risk file is busy or its previous writer exited unexpectedly; purchases remain blocked.',
            { retryable: true },
          );
        }
        Atomics.wait(mutationLockWaitBuffer, 0, 0, RISK_MUTATION_LOCK_RETRY_MS);
        continue;
      }

      try {
        fs.writeFileSync(descriptor, JSON.stringify({ token, pid: process.pid, createdAt: Date.now() }));
        fs.fsyncSync(descriptor);
        fs.closeSync(descriptor);
      } catch (cause) {
        try { fs.closeSync(descriptor); } catch { /* Preserve the original persistence error. */ }
        try { fs.unlinkSync(lockPath); } catch { /* Best effort after a failed exclusive create. */ }
        throw storageError('Unable to persist the energy payment risk lock; purchases remain blocked.', cause);
      }
      return token;
    }
  }

  private releaseMutationLock(token: string): void {
    const lockPath = this.mutationLockPath();
    let current: RiskMutationLock;
    try {
      current = parseRiskMutationLock(fs.readFileSync(lockPath, 'utf8'));
    } catch (cause) {
      if (cause instanceof EnergyPurchaseError) throw cause;
      throw storageError('Unable to verify the energy payment risk lock; it was preserved.', cause);
    }
    if (current.token !== token) {
      throw storageError('Energy payment risk lock ownership changed; the current lock was preserved.');
    }
    try {
      fs.unlinkSync(lockPath);
    } catch (cause) {
      if (isNodeError(cause, 'ENOENT')) return;
      throw storageError('Unable to release the energy payment risk lock; purchases remain blocked.', cause);
    }
  }

  private mutateAll(mutator: (risks: EnergyPaymentRisk[]) => EnergyPaymentRisk[]): void {
    const token = this.acquireMutationLock();
    try {
      this.mutateAllLocked(mutator);
    } finally {
      this.releaseMutationLock(token);
    }
  }

  /** Apply a risk-file mutation while the caller owns the shared mutation lock. */
  private mutateAllLocked(mutator: (risks: EnergyPaymentRisk[]) => EnergyPaymentRisk[]): void {
    this.writeAll(mutator(this.readAll()));
  }

  private intentPath(payerAddress: string): string {
    return path.join(`${this.filePath}.locks`, `${encodeURIComponent(payerAddress)}.json`);
  }

  private readIntent(lockPath: string): PurchaseIntent {
    try {
      return parsePurchaseIntent(fs.readFileSync(lockPath, 'utf8'));
    } catch (cause) {
      if (cause instanceof EnergyPurchaseError) throw cause;
      throw storageError('Unable to read the energy purchase intent lock; purchases remain blocked.', cause);
    }
  }

  private createIntent(lockPath: string, intent: PurchaseIntent): void {
    let descriptor: number | undefined;
    try {
      descriptor = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
      fs.writeFileSync(descriptor, JSON.stringify(intent));
      fs.fsyncSync(descriptor);
    } catch (cause) {
      if (descriptor !== undefined) {
        try { fs.unlinkSync(lockPath); } catch { /* The failed lock remains fail-closed if cleanup is denied. */ }
      }
      throw cause;
    } finally {
      if (descriptor !== undefined) fs.closeSync(descriptor);
    }
  }

  acquirePurchaseIntent(payerAddress: string, createdAt: number, expiresAt: number): string {
    const lockPath = this.intentPath(payerAddress);
    const intent: PurchaseIntent = { payerAddress, token: randomUUID(), pid: process.pid, createdAt, expiresAt };
    // Stale-intent recovery deletes and recreates the payer marker. It must use
    // the same global critical section as release/finalize, otherwise an old
    // owner can read its own token, a second process can recover the expired
    // marker, and the old owner can then unlink the new marker.
    const mutationToken = this.acquireMutationLock();
    try {
      fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
      try {
        this.createIntent(lockPath, intent);
        return intent.token;
      } catch (cause) {
        if (!isNodeError(cause, 'EEXIST')) throw cause;
      }

      const current = this.readIntent(lockPath);
      if (current.expiresAt > createdAt) {
        throw new EnergyPurchaseError('PAYMENT_IN_PROGRESS', 'Another energy purchase is already active for this payer.');
      }

      try {
        fs.unlinkSync(lockPath);
      } catch (cause) {
        if (!isNodeError(cause, 'ENOENT')) {
          throw cause;
        }
      }
      try {
        this.createIntent(lockPath, intent);
        return intent.token;
      } catch (cause) {
        if (isNodeError(cause, 'EEXIST')) {
          throw new EnergyPurchaseError('PAYMENT_IN_PROGRESS', 'Another energy purchase is already active for this payer.');
        }
        throw cause;
      }
    } catch (cause) {
      if (cause instanceof EnergyPurchaseError) throw cause;
      throw storageError('Unable to acquire the energy purchase intent lock; purchases are blocked.', cause);
    } finally {
      this.releaseMutationLock(mutationToken);
    }
  }

  releasePurchaseIntent(payerAddress: string, token: string): void {
    const lockPath = this.intentPath(payerAddress);
    const mutationToken = this.acquireMutationLock();
    try {
      const current = this.readIntent(lockPath);
      if (current.payerAddress !== payerAddress || current.token !== token) {
        throw storageError('Energy purchase intent lock ownership changed; the lock was not removed.');
      }
      fs.unlinkSync(lockPath);
    } catch (cause) {
      if (cause instanceof EnergyPurchaseError) throw cause;
      throw storageError('Unable to release the energy purchase intent lock; purchases remain blocked.', cause);
    } finally {
      this.releaseMutationLock(mutationToken);
    }
  }

  finalizePurchaseIntent(payerAddress: string, token: string, risk: EnergyPaymentRisk): void {
    const lockPath = this.intentPath(payerAddress);
    const mutationToken = this.acquireMutationLock();
    try {
      const current = this.readIntent(lockPath);
      if (current.payerAddress !== payerAddress || current.token !== token) {
        throw storageError('Energy purchase intent lock ownership changed; no payment risk was published.');
      }
      this.mutateAllLocked((risks) => {
        const remaining = risks.filter(item => !(item.payerAddress === risk.payerAddress && item.signedTxId === risk.signedTxId));
        remaining.push(risk);
        return remaining;
      });
      try {
        fs.unlinkSync(lockPath);
      } catch (cause) {
        throw storageError('Payment risk was persisted but the purchase intent lock could not be released.', cause);
      }
    } finally {
      this.releaseMutationLock(mutationToken);
    }
  }

  list(payerAddress: string): EnergyPaymentRisk[] {
    return this.readAll().filter(risk => risk.payerAddress === payerAddress);
  }

  save(risk: EnergyPaymentRisk): void {
    this.mutateAll((risks) => {
      const remaining = risks.filter(item => !(item.payerAddress === risk.payerAddress && item.signedTxId === risk.signedTxId));
      remaining.push(risk);
      return remaining;
    });
  }

  remove(payerAddress: string, signedTxId?: string): void {
    this.mutateAll(risks => risks.filter(risk =>
      risk.payerAddress !== payerAddress || (signedTxId !== undefined && risk.signedTxId !== signedTxId),
    ));
  }
}

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface EnergyPurchaseClientOptions {
  baseUrl?: string;
  fetch?: FetchLike;
  tronWeb?: InstanceType<typeof TronWeb>;
  storage?: StorageLike;
  requestTimeoutMs?: number;
  paymentRetryIntervalMs?: number;
  paymentRetryTimeoutMs?: number;
  orderPollIntervalMs?: number;
  orderPollTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  networkFingerprint?: string;
}

function resolveBaseUrl(explicit?: string): string {
  const value = explicit || process.env.JUSTLEND_ENERGY_API_URL || DEFAULT_ENERGY_PURCHASE_API_URL;
  return validateTrustedUrl(value, 'energyApiHost');
}

function positiveInteger(value: unknown, label: string): number {
  const numberValue = Number(value);
  if (!Number.isSafeInteger(numberValue) || numberValue <= 0) {
    throw new EnergyPurchaseError('INVALID_AMOUNT', `${label} must be a positive safe integer.`);
  }
  return numberValue;
}

function validateQuoteInput(receivers: string[], energyPerReceiver: number, duration: string, config: EnergyPurchaseConfig): void {
  if (!Array.isArray(receivers) || receivers.length === 0) {
    throw new EnergyPurchaseError('EMPTY_RECEIVERS', 'At least one receiver is required.');
  }
  receivers.forEach((receiver, index) => validateAddress(receiver, `receiver[${index}]`));
  const energy = positiveInteger(energyPerReceiver, 'energyPerReceiver');
  const min = positiveInteger(config?.min_energy, 'config.min_energy');
  const max = positiveInteger(config?.max_energy, 'config.max_energy');
  const maxReceivers = positiveInteger(config?.max_batch_receivers, 'config.max_batch_receivers');
  if (max < min) throw new EnergyPurchaseError('INVALID_RESPONSE', 'API returned max_energy below min_energy.');
  if (energy < min || energy > max) {
    throw new EnergyPurchaseError('INVALID_AMOUNT', `Energy per receiver must be between ${min} and ${max}.`);
  }
  if (receivers.length > maxReceivers) {
    throw new EnergyPurchaseError('ADDR_OVERFLOW', `A maximum of ${maxReceivers} receivers is allowed.`);
  }
  if (!Array.isArray(config.supported_durations) || !config.supported_durations.includes(duration)) {
    throw new EnergyPurchaseError('INVALID_DURATION', 'duration must come from the live supported_durations list.');
  }
}

function normalizeConfig(value: Record<string, any>): EnergyPurchaseConfig {
  return {
    ...value,
    max_batch_receivers: value.max_batch_receivers ?? value.max_receivers,
    energy_presets: value.energy_presets ?? value.presets,
    supported_durations: value.supported_durations ?? value.durations,
  } as EnergyPurchaseConfig;
}

function quoteAmount(value: unknown): number {
  const amount = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount <= 0) {
    throw new EnergyPurchaseError('INVALID_RESPONSE', 'Invalid quote amount in SUN.');
  }
  return amount;
}

function sunToTrxString(sun: number): string {
  const value = BigInt(sun);
  const whole = value / 1_000_000n;
  const frac = (value % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole.toString();
}

function normalizeQuote(value: Record<string, unknown>): EnergyPurchaseQuote {
  if (typeof value?.can_fulfill !== 'boolean') {
    throw new EnergyPurchaseError('INVALID_RESPONSE', 'Quote must include a boolean can_fulfill.');
  }
  if (!value.can_fulfill) {
    throw new EnergyPurchaseError('POOL_INSUFFICIENT', 'The live resource pool cannot fulfill this purchase.', {
      details: { maxSingleOrderEnergy: value.max_single_order_energy },
    });
  }
  // Only native TRX transfers are supported. Never substitute a config address for a missing quote payee.
  if (value.payment_route === 'contract') {
    throw new EnergyPurchaseError('ORDER_TEMPORARILY_UNAVAILABLE', 'This quote requires an unsupported contract payment.');
  }
  if (value.payment_route !== undefined && value.payment_route !== 'transfer') {
    throw new EnergyPurchaseError('INVALID_RESPONSE', 'Unknown energy payment route.');
  }
  const payee = value.pay_address === undefined ? value.payment_address : value.pay_address;
  if (payee == null || (typeof payee === 'string' && !payee.trim())) {
    throw new EnergyPurchaseError('ORDER_TEMPORARILY_UNAVAILABLE', 'The quote has no transfer address.');
  }
  const amount = quoteAmount(value.amount_sun === undefined ? value.total_sun : value.amount_sun);
  if ((value.payment_address !== undefined && value.payment_address !== payee) ||
      (value.total_sun !== undefined && quoteAmount(value.total_sun) !== amount)) {
    throw new EnergyPurchaseError('INVALID_RESPONSE', 'Conflicting payment fields in energy quote.');
  }
  if (typeof payee !== 'string') throw new EnergyPurchaseError('INVALID_RESPONSE', 'Invalid quote payment address.');
  try {
    validateAddress(payee, 'quote payment_address');
  } catch (cause) {
    throw new EnergyPurchaseError('INVALID_RESPONSE', 'Invalid quote payment address.', { cause });
  }
  const totalTrx = sunToTrxString(amount);
  return {
    ...value,
    ...(value.amount_trx !== undefined ? { amount_trx: totalTrx } : {}),
    total_sun: amount,
    total_trx: totalTrx,
    payment_address: payee,
  } as EnergyPurchaseQuote;
}

function requestForProductionApi(request: SignedEnergyPurchaseRequest): SignedEnergyPurchaseRequest {
  const energyPerReceiver = request.energy_per_receiver ?? request.energy;
  return {
    ...request,
    energy_per_receiver: energyPerReceiver as number,
    energy: undefined,
  };
}

function normalizeHex(value: unknown): string {
  return typeof value === 'string' ? value.replace(/^0x/i, '').toLowerCase() : '';
}

function isEmptyPlainObject(value: unknown): boolean {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value as Record<string, unknown>).length === 0;
}

interface EnergyTransactionLookup {
  status: EnergyPaymentChainStatus | 'not_found' | 'unavailable';
  execution: EnergyPaymentChainExecution;
  solidifiedChecked?: boolean;
}

function transactionExecution(value: any): EnergyPaymentChainExecution {
  const result = value?.receipt?.result ?? value?.ret?.[0]?.contractRet;
  if (typeof result !== 'string' || !result.trim()) return 'unknown';
  return result.toUpperCase() === 'SUCCESS' ? 'success' : 'failed';
}

function hasTransactionInfo(value: any, txId: string): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (value.id !== undefined) {
    const responseId = normalizeHex(value.id);
    return Boolean(responseId) && responseId === normalizeHex(txId);
  }
  return Boolean(value.receipt || value.blockNumber !== undefined);
}

function isTransactionNotFound(error: unknown): boolean {
  return String((error as Error)?.message || error).toLowerCase().includes('transaction not found');
}

function providerFingerprint(tronWeb?: InstanceType<typeof TronWeb>): string {
  const values = [
    (tronWeb?.fullNode as any)?.host,
    (tronWeb?.solidityNode as any)?.host,
    (tronWeb?.eventServer as any)?.host,
  ].filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
  return [...new Set(values.map(value => {
    try {
      const parsed = new URL(value);
      return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/$/, '')}`;
    } catch {
      return value.trim();
    }
  }))].join('|');
}

function consumerBuyMemo(receivers: string[], energy: number, duration: string): string {
  const payload = ['a6-buy-v1', String(energy), duration, ...receivers].join('\0');
  return `a6-buy-v1:${createHash('sha256').update(payload).digest('hex')}`;
}

function attachMemo(tronWeb: InstanceType<typeof TronWeb>, transaction: Record<string, any>, memo: string): Record<string, any> {
  const utils = (tronWeb as any)?.utils?.transaction;
  if (!transaction?.raw_data || typeof utils?.txJsonToPb !== 'function' ||
      typeof utils?.txPbToRawDataHex !== 'function' || typeof utils?.txPbToTxID !== 'function') {
    throw new EnergyPurchaseError('CONFIG_MISSING', 'TronWeb protobuf utilities are required to bind the payment memo safely.');
  }
  const payable: Record<string, any> = {
    ...transaction,
    raw_data: { ...transaction.raw_data, data: Buffer.from(memo, 'utf8').toString('hex') },
  };
  const protobuf = utils.txJsonToPb(payable);
  payable.raw_data_hex = normalizeHex(utils.txPbToRawDataHex(protobuf));
  payable.txID = normalizeHex(utils.txPbToTxID(protobuf));
  if (!payable.txID || !payable.raw_data_hex) {
    throw new EnergyPurchaseError('INVALID_UNSIGNED_TX', 'Unable to derive the memo-bound transaction identity.');
  }
  return payable;
}

function normalizeSignedTransaction(value: unknown, expected: Record<string, any>): Record<string, any> {
  const outer = value as Record<string, any> | undefined;
  const signed = outer?.signedTransaction || outer;
  if (
    !signed || typeof signed.txID !== 'string' || typeof signed.raw_data_hex !== 'string' || !signed.raw_data ||
    !Array.isArray(signed.signature) || signed.signature.length !== 1
  ) {
    throw new EnergyPurchaseError(
      'INVALID_SIGNED_TX',
      'Signer must return one signed TRX transfer with txID, raw_data, and exactly one signature.',
    );
  }
  if (normalizeHex(signed.txID) !== normalizeHex(expected.txID) ||
      normalizeHex(signed.raw_data_hex) !== normalizeHex(expected.raw_data_hex)) {
    throw new EnergyPurchaseError(
      'SIGNED_TX_MISMATCH',
      'Signer returned a transaction that does not match the confirmed payer, recipient, amount, and request memo.',
    );
  }
  return signed;
}

function signedTransactionForWire(signed: Record<string, any>): SignedEnergyPurchaseRequest['signed_transaction'] {
  return {
    txID: normalizeHex(signed.txID),
    raw_data: signed.raw_data,
    raw_data_hex: normalizeHex(signed.raw_data_hex),
    signature: [...signed.signature],
    visible: signed.visible === true,
  };
}

function isCapacityRefusal(status: number, code: string): boolean {
  return status === 503 && (code === 'ORDER_TEMPORARILY_UNAVAILABLE' || code === 'ACTIVATION_BUDGET_LOW');
}

function isPreBroadcastRejection(error: EnergyPurchaseError): boolean {
  const status = Number(error.status);
  return error.isBusinessError && (
    isCapacityRefusal(status, error.code) ||
    (status >= 400 && status < 500 && DETERMINISTIC_PRE_BROADCAST_CODES.has(error.code))
  );
}

export class EnergyPurchaseClient {
  private static readonly activePayers = new Set<string>();
  readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly tronWeb?: InstanceType<typeof TronWeb>;
  private readonly storage: StorageLike;
  private readonly requestTimeoutMs: number;
  private readonly paymentRetryIntervalMs: number;
  private readonly paymentRetryTimeoutMs: number;
  private readonly orderPollIntervalMs: number;
  private readonly orderPollTimeoutMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly networkFingerprint: string;
  private readonly activeIntentTokens = new Map<string, string>();

  constructor(options: EnergyPurchaseClientOptions = {}) {
    this.baseUrl = resolveBaseUrl(options.baseUrl);
    this.fetchImpl = options.fetch || fetch;
    this.tronWeb = options.tronWeb;
    this.storage = options.storage || new FileEnergyPaymentRiskStore();
    this.requestTimeoutMs = options.requestTimeoutMs ?? 8000;
    this.paymentRetryIntervalMs = options.paymentRetryIntervalMs ?? 5000;
    this.paymentRetryTimeoutMs = options.paymentRetryTimeoutMs ?? PAYMENT_RETRY_TIMEOUT_MS;
    this.orderPollIntervalMs = options.orderPollIntervalMs ?? 3000;
    this.orderPollTimeoutMs = options.orderPollTimeoutMs ?? 150000;
    this.sleep = options.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
    this.now = options.now || Date.now;
    const provider = options.networkFingerprint?.trim() || providerFingerprint(this.tronWeb);
    this.networkFingerprint = provider ? `api=${this.baseUrl};provider=${provider}` : '';
  }

  private async request<T>(method: string, apiPath: string, options: {
    body?: unknown;
    token?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  } = {}): Promise<T> {
    const timeout = AbortSignal.timeout(options.timeoutMs ?? this.requestTimeoutMs);
    const signal = options.signal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([options.signal, timeout])
      : options.signal || timeout;
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${apiPath}`, {
        method,
        headers: {
          ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(options.token ? { 'X-Consumer-Order-Token': options.token } : {}),
        },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        // Order tokens and signed payment payloads must never be forwarded to
        // a redirect target that was not checked by validateTrustedUrl.
        redirect: 'error',
        signal,
      });
    } catch (cause) {
      throw new EnergyPurchaseError('NETWORK_ERROR', 'Energy purchase API request returned no response.', {
        retryable: true,
        cause,
      });
    }

    let envelope: { code?: string; msg?: string; data?: T };
    try {
      envelope = await response.json() as typeof envelope;
    } catch (cause) {
      throw new EnergyPurchaseError('INVALID_RESPONSE', 'Energy purchase API returned non-JSON data.', {
        status: response.status,
        retryable: response.status >= 500,
        cause,
      });
    }
    if (!response.ok) {
      const code = typeof envelope.code === 'string' && envelope.code.length > 0
        ? String(envelope.code).toUpperCase()
        : 'HTTP_ERROR';
      // A named refusal is a business result, not an ambiguous gateway outage.
      const refused = isCapacityRefusal(response.status, code);
      throw new EnergyPurchaseError(code, envelope.msg || `Energy purchase API returned HTTP ${response.status}.`, {
        status: response.status,
        isBusinessError: refused || (response.status >= 400 && response.status < 500 && code !== 'HTTP_ERROR'),
        retryable: response.status >= 500 && !refused,
      });
    }
    if (envelope.code !== '0') {
      const business = typeof envelope.code === 'string' && envelope.code.length > 0;
      throw new EnergyPurchaseError(business ? String(envelope.code).toUpperCase() : 'INVALID_RESPONSE', envelope.msg, {
        status: response.status,
        isBusinessError: business,
      });
    }
    return envelope.data as T;
  }

  async getConfig(signal?: AbortSignal): Promise<EnergyPurchaseConfig> {
    return normalizeConfig(await this.request<Record<string, any>>('GET', ENERGY_PURCHASE_PATHS.config, { signal }));
  }

  getCurrentPrice(signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.request('GET', ENERGY_PURCHASE_PATHS.currentPrice, { signal });
  }

  getPoolHealth(signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.request('GET', ENERGY_PURCHASE_PATHS.poolHealth, { signal });
  }

  async quote(input: {
    receivers: string[];
    energyPerReceiver: number;
    duration: string;
    config?: EnergyPurchaseConfig;
    signal?: AbortSignal;
  }): Promise<EnergyPurchaseQuote> {
    const config = input.config || await this.getConfig(input.signal);
    validateQuoteInput(input.receivers, input.energyPerReceiver, input.duration, config);
    const rawQuote = await this.request<Record<string, any>>('POST', ENERGY_PURCHASE_PATHS.quote, {
      body: { receivers: input.receivers, energy_per_receiver: input.energyPerReceiver },
      signal: input.signal,
    });
    return normalizeQuote(rawQuote);
  }

  getOrder(orderId: string | number, token?: string, signal?: AbortSignal): Promise<Record<string, any>> {
    if (String(orderId).length === 0) throw new EnergyPurchaseError('INVALID_ORDER_ID', 'orderId is required.');
    return this.request('GET', ENERGY_PURCHASE_PATHS.order(orderId), { token, signal });
  }

  getHistory(address: string, options: { page?: number; size?: number; signal?: AbortSignal } = {}): Promise<Record<string, any>> {
    validateAddress(address, 'history address');
    const query = new URLSearchParams({ address });
    if (options.size !== undefined) {
      query.set('page', String(positiveInteger(options.page ?? 1, 'page')));
      query.set('size', String(positiveInteger(options.size, 'size')));
    }
    return this.request('GET', `${ENERGY_PURCHASE_PATHS.history}?${query}`, { signal: options.signal });
  }

  getPaymentRisks(payerAddress: string): EnergyPaymentRisk[] {
    validateAddress(payerAddress, 'payerAddress');
    return this.storage.list(payerAddress);
  }

  private async buildAndSignPayment(input: {
    payerAddress: string;
    payAddress: string;
    amountSun: number;
    receivers: string[];
    energyPerReceiver: number;
    duration: string;
    signTransaction: (transaction: Record<string, any>) => Promise<unknown>;
  }): Promise<Record<string, any>> {
    if (!this.tronWeb?.transactionBuilder?.sendTrx) {
      throw new EnergyPurchaseError('CONFIG_MISSING', 'A TronWeb client is required to build the payment.');
    }
    validateAddress(input.payerAddress, 'payerAddress');
    validateAddress(input.payAddress, 'payAddress');
    const amountSun = positiveInteger(input.amountSun, 'amountSun');
    let unsigned = await this.tronWeb.transactionBuilder.sendTrx(input.payAddress, amountSun, input.payerAddress) as Record<string, any>;
    if (unsigned?.raw_data?.expiration && this.tronWeb.transactionBuilder.extendExpiration) {
      const seconds = Math.ceil((this.now() + ORDER_TTL_MS - Number(unsigned.raw_data.expiration)) / 1000);
      if (seconds > 0) {
        try {
          const candidate = { ...unsigned, raw_data: { ...unsigned.raw_data } };
          unsigned = await this.tronWeb.transactionBuilder.extendExpiration(candidate as any, seconds, { txLocal: true }) as Record<string, any>;
        } catch {
          // The shorter node-provided expiration remains a safe fallback.
        }
      }
    }
    unsigned = attachMemo(
      this.tronWeb,
      unsigned,
      consumerBuyMemo(input.receivers, input.energyPerReceiver, input.duration),
    );
    return normalizeSignedTransaction(await input.signTransaction(unsigned), unsigned);
  }

  private async lookupTransaction(txId: string): Promise<EnergyTransactionLookup> {
    const trx = (this.tronWeb as any)?.trx;
    let attempted = 0;
    let unavailable = false;
    let included: EnergyTransactionLookup | null = null;

    if (typeof trx?.getUnconfirmedTransactionInfo === 'function') {
      attempted += 1;
      try {
        const info = await trx.getUnconfirmedTransactionInfo(txId);
        if (hasTransactionInfo(info, txId)) {
          included = { status: 'included', execution: transactionExecution(info) };
        } else if (!isEmptyPlainObject(info)) {
          unavailable = true;
        }
      } catch (error) {
        if (!isTransactionNotFound(error)) unavailable = true;
      }
    }

    let solidifiedChecked = false;
    if (typeof trx?.getTransactionInfo === 'function') {
      attempted += 1;
      try {
        const info = await trx.getTransactionInfo(txId);
        if (hasTransactionInfo(info, txId)) {
          return { status: 'solidified', execution: transactionExecution(info), solidifiedChecked: true };
        }
        if (isEmptyPlainObject(info)) solidifiedChecked = true;
        else unavailable = true;
      } catch (error) {
        if (isTransactionNotFound(error)) solidifiedChecked = true;
        else unavailable = true;
      }
    }

    if (included) return included;

    if (typeof trx?.getTransaction === 'function') {
      attempted += 1;
      try {
        const transaction = await trx.getTransaction(txId);
        if (normalizeHex(transaction?.txID) === normalizeHex(txId)) {
          const execution = transactionExecution(transaction);
          return { status: execution === 'unknown' ? 'observed' : 'included', execution, solidifiedChecked };
        }
        if (transaction != null && !isEmptyPlainObject(transaction)) {
          unavailable = true;
        }
      } catch (error) {
        if (!isTransactionNotFound(error)) unavailable = true;
      }
    }

    return {
      status: attempted === 0 || unavailable ? 'unavailable' : 'not_found',
      execution: 'unknown',
      solidifiedChecked: !unavailable && solidifiedChecked,
    };
  }

  private async lookupSolidifiedBlockTimestamp(): Promise<number | null> {
    const anyWeb = this.tronWeb as any;
    try {
      let block: any = null;
      if (typeof anyWeb?.trx?.getConfirmedCurrentBlock === 'function') {
        block = await anyWeb.trx.getConfirmedCurrentBlock();
      } else if (typeof anyWeb?.solidityNode?.request === 'function') {
        block = await anyWeb.solidityNode.request('walletsolidity/getnowblock');
      }
      const ts = Number(block?.block_header?.raw_data?.timestamp);
      return Number.isSafeInteger(ts) && ts > 0 ? ts : null;
    } catch {
      return null;
    }
  }

  private async isProvenExpiredUnbroadcast(
    risk: EnergyPaymentRisk,
    lookup: EnergyTransactionLookup,
  ): Promise<boolean> {
    if (risk.paymentConfirmed || (risk.chainStatus && risk.chainStatus !== 'unknown')) return false;
    if (lookup.status !== 'not_found' || !lookup.solidifiedChecked) return false;
    const rawExp = risk.txExpiration ?? Number(risk.signedRequest?.signed_transaction?.raw_data?.expiration);
    if (!Number.isSafeInteger(rawExp) || rawExp <= 0) return false;
    const solidifiedTs = await this.lookupSolidifiedBlockTimestamp();
    if (solidifiedTs === null || solidifiedTs <= rawExp + EXPIRED_TX_SAFETY_MARGIN_MS) return false;
    // Re-check absence AFTER establishing solidified block time > expiration + margin (prevents freeze/TOCTOU).
    const confirmedAbsent = await this.lookupTransaction(risk.signedTxId);
    if (confirmedAbsent.status === 'not_found' && confirmedAbsent.solidifiedChecked === true) return true;
    this.recordChainLookup(risk, confirmedAbsent);
    return false;
  }

  private recordChainLookup(risk: EnergyPaymentRisk, lookup: EnergyTransactionLookup): void {
    if (!['observed', 'included', 'solidified'].includes(lookup.status)) return;
    const rank: Record<EnergyPaymentChainStatus, number> = { unknown: 0, observed: 1, included: 2, solidified: 3 };
    if (rank[lookup.status as EnergyPaymentChainStatus] < rank[risk.chainStatus || 'unknown']) return;
    risk.chainStatus = lookup.status as EnergyPaymentChainStatus;
    if (lookup.execution !== 'unknown' || !risk.chainExecution) risk.chainExecution = lookup.execution;
    if (lookup.status === 'solidified' && lookup.execution === 'success') {
      risk.paymentConfirmed = true;
    }
    this.storage.save(risk);
  }

  private historyContainsRisk(history: Record<string, any>, risk: EnergyPaymentRisk): boolean {
    const rows = Array.isArray(history?.rows) ? history.rows : [];
    const recovered = risk.recoveredOrder && typeof risk.recoveredOrder === 'object'
      ? risk.recoveredOrder as Record<string, any>
      : undefined;
    const batch = recovered?.batch && typeof recovered.batch === 'object'
      ? recovered.batch as Record<string, any>
      : undefined;
    const recoveredOrderId = batch?.id ?? recovered?.id;
    const normalize = (value: unknown) => value === undefined || value === null
      ? ''
      : String(value).trim().toLowerCase();
    return rows.some((row: unknown) => {
      if (!row || typeof row !== 'object') return false;
      const item = row as Record<string, unknown>;
      const historyTxId = item.payment_tx_id ?? item.paymentTxId ?? item.tx_id ?? item.txId;
      const historyOrderId = item.order_id ?? item.orderId ?? item.id;
      return Boolean(
        (normalize(historyTxId) && normalize(historyTxId) === normalize(risk.signedTxId)) ||
        (normalize(recoveredOrderId) && normalize(historyOrderId) === normalize(recoveredOrderId)),
      );
    });
  }

  private async resolveRiskFromHistory(risk: EnergyPaymentRisk, signal?: AbortSignal): Promise<boolean> {
    try {
      const history = await this.getHistory(risk.payerAddress, { signal });
      if (!this.historyContainsRisk(history, risk)) return false;
      this.storage.remove(risk.payerAddress, risk.signedTxId);
      return true;
    } catch {
      // History is public but eventually consistent and may be temporarily
      // unavailable. Retain the exact signed request rather than risk a
      // duplicate payment.
      return false;
    }
  }

  private async pollOrder(orderId: string | number, token?: string, signal?: AbortSignal): Promise<Record<string, any> | null> {
    const deadline = this.now() + this.orderPollTimeoutMs;
    let detail: Record<string, any> | null = null;
    while (this.now() < deadline) {
      try {
        detail = await this.getOrder(orderId, token, signal);
        if ((ENERGY_PURCHASE_TERMINAL_STATES as readonly string[]).includes(detail.state)) return detail;
      } catch (error) {
        if (signal?.aborted) throw new EnergyPurchaseError('ABORTED', 'Order polling was aborted.', { cause: error });
        // Payment is already accepted; tolerate transient order-query failures until the deadline.
      }
      await this.sleep(this.orderPollIntervalMs);
    }
    return detail;
  }

  async reconcilePaymentRisks(payerAddress: string): Promise<EnergyPaymentRisk[]> {
    const risks = this.getPaymentRisks(payerAddress);
    for (const risk of risks) {
      if (!risk.networkFingerprint || !risk.signedRequest ||
          !this.networkFingerprint || risk.networkFingerprint !== this.networkFingerprint) {
        continue;
      }
      try {
        risk.recoveredOrder = await this.request<Record<string, unknown>>('POST', ENERGY_PURCHASE_PATHS.buy, {
          body: requestForProductionApi(risk.signedRequest),
        });
        risk.paymentConfirmed = true;
        this.storage.save(risk);
        await this.resolveRiskFromHistory(risk);
      } catch (error) {
        const typed = error as EnergyPurchaseError;
        if (typed.code === 'TX_ALREADY_CLAIMED') {
          risk.paymentConfirmed = true;
          this.storage.save(risk);
          await this.resolveRiskFromHistory(risk);
        } else {
          // Refusing a replay says nothing about the original submission.
          if (isPreBroadcastRejection(typed) && await this.resolveRiskFromHistory(risk)) continue;
          const lookup = await this.lookupTransaction(risk.signedTxId);
          if (lookup.status === 'solidified' && lookup.execution === 'failed' && !risk.paymentConfirmed) {
            this.storage.remove(payerAddress, risk.signedTxId);
          } else if (await this.isProvenExpiredUnbroadcast(risk, lookup)) {
            this.storage.remove(payerAddress, risk.signedTxId);
          } else {
            this.recordChainLookup(risk, lookup);
          }
        }
      }
    }
    return this.storage.list(payerAddress);
  }

  async purchase(input: {
    payerAddress: string;
    receivers: string[];
    energyPerReceiver: number;
    duration: string;
    expectedAmountSun: number;
    expectedPayAddress: string;
    signTransaction: (transaction: Record<string, any>) => Promise<unknown>;
    onState?: (state: string) => void;
    signal?: AbortSignal;
  }): Promise<Record<string, unknown>> {
    validateAddress(input.payerAddress, 'payerAddress');
    if (EnergyPurchaseClient.activePayers.has(input.payerAddress)) {
      throw new EnergyPurchaseError('PAYMENT_IN_PROGRESS', 'Another energy purchase is already active for this payer.');
    }
    EnergyPurchaseClient.activePayers.add(input.payerAddress);
    let intentToken: string | undefined;
    try {
      const createdAt = this.now();
      intentToken = this.storage.acquirePurchaseIntent(
        input.payerAddress,
        createdAt,
        createdAt + PURCHASE_INTENT_TTL_MS,
      );
      this.activeIntentTokens.set(input.payerAddress, intentToken);
      return await this.purchaseWithIntent(input);
    } finally {
      try {
        if (intentToken !== undefined && this.activeIntentTokens.get(input.payerAddress) === intentToken) {
          this.storage.releasePurchaseIntent(input.payerAddress, intentToken);
        }
      } finally {
        if (this.activeIntentTokens.get(input.payerAddress) === intentToken) {
          this.activeIntentTokens.delete(input.payerAddress);
        }
        EnergyPurchaseClient.activePayers.delete(input.payerAddress);
      }
    }
  }

  private async purchaseWithIntent(input: {
    payerAddress: string;
    receivers: string[];
    energyPerReceiver: number;
    duration: string;
    expectedAmountSun: number;
    expectedPayAddress: string;
    signTransaction: (transaction: Record<string, any>) => Promise<unknown>;
    onState?: (state: string) => void;
    signal?: AbortSignal;
  }): Promise<Record<string, unknown>> {
    const existedBeforeReconciliation = this.getPaymentRisks(input.payerAddress);
    const existing = await this.reconcilePaymentRisks(input.payerAddress);
    if (existedBeforeReconciliation.length || existing.length) {
      throw Object.assign(
        new EnergyPurchaseError(
          'PAYMENT_RISK_UNRESOLVED',
          existing[0]?.chainStatus === 'included' || existing[0]?.chainStatus === 'observed'
            ? 'A previous payment is visible on FullNode but is not solidified. Do not sign another payment.'
            : existing[0]?.paymentConfirmed
              ? 'A previous payment was recovered or solidified. Record its order result and resolve the marker before attempting another payment.'
              : 'A previous payment has an unknown result. Reconcile the exact signed request before attempting another payment.',
        ),
        { paymentRisk: publicPaymentRisk(existing[0] || existedBeforeReconciliation[0]) },
      );
    }

    input.onState?.('quoting');
    const config = await this.getConfig(input.signal);
    const durations = Array.isArray(config.supported_durations) ? config.supported_durations.filter(item => typeof item === 'string' && item.trim()) : [];
    if (!durations.includes(input.duration)) {
      throw new EnergyPurchaseError('INVALID_DURATION', 'duration must come from the live /v1/config durations list.');
    }
    const quote = await this.quote({ ...input, config });
    const expectedAmountSun = positiveInteger(input.expectedAmountSun, 'expectedAmountSun');
    if (quote.total_sun !== expectedAmountSun) {
      throw new EnergyPurchaseError('AMOUNT_CHANGED', 'The authoritative quote differs from the exact amount confirmed.', {
        details: { expectedAmountSun: input.expectedAmountSun, amountSun: quote.total_sun },
      });
    }
    validateAddress(input.expectedPayAddress, 'expectedPayAddress');
    if (quote.payment_address !== input.expectedPayAddress) {
      throw new EnergyPurchaseError('PAYMENT_ADDRESS_CHANGED', 'The quoted payment address differs from the confirmed address.');
    }
    if (!this.networkFingerprint) {
      throw new EnergyPurchaseError(
        'NETWORK_FINGERPRINT_REQUIRED',
        'Energy purchase requires a fixed network/provider fingerprint.',
      );
    }

    input.onState?.('signing');
    let signed: Record<string, any>;
    try {
      signed = await this.buildAndSignPayment({
        payerAddress: input.payerAddress,
        payAddress: quote.payment_address,
        amountSun: quote.total_sun,
        receivers: input.receivers,
        energyPerReceiver: input.energyPerReceiver,
        duration: input.duration,
        signTransaction: input.signTransaction,
      });
    } catch (cause) {
      // The callback may have completed wallet signing before its response was
      // lost. Preserve the O_EXCL intent lock until its conservative TTL.
      this.activeIntentTokens.delete(input.payerAddress);
      throw new EnergyPurchaseError(
        'SIGNING_RESULT_UNKNOWN',
        'The signer result is unknown; keep the payer blocked until the intent lock is reviewed.',
        { cause },
      );
    }
    const rawExpiration = Number(signed.raw_data?.expiration);
    const txExpiration = Number.isSafeInteger(rawExpiration) && rawExpiration > 0 ? rawExpiration : undefined;
    const signedDeadline = txExpiration ?? this.now() + ORDER_TTL_MS;
    const retryDeadline = Math.min(signedDeadline, this.now() + this.paymentRetryTimeoutMs);
    const signedRequest: SignedEnergyPurchaseRequest = {
      receivers: [...input.receivers],
      energy_per_receiver: input.energyPerReceiver,
      duration: input.duration,
      payer_address: input.payerAddress,
      signed_transaction: signedTransactionForWire(signed),
    };
    const txId = signedRequest.signed_transaction.txID;
    const risk: EnergyPaymentRisk = {
      payerAddress: input.payerAddress,
      signedTxId: txId,
      createdAt: this.now(),
      expiresAt: signedDeadline,
      ...(txExpiration !== undefined ? { txExpiration } : {}),
      paymentConfirmed: false,
      chainStatus: 'unknown',
      chainExecution: 'unknown',
      networkFingerprint: this.networkFingerprint,
      signedRequest,
    };
    const intentToken = this.activeIntentTokens.get(input.payerAddress);
    if (intentToken && typeof this.storage.finalizePurchaseIntent === 'function') {
      this.activeIntentTokens.delete(input.payerAddress);
      this.storage.finalizePurchaseIntent(input.payerAddress, intentToken, risk);
    } else {
      // Custom stores must make save() durable before returning. The process
      // lock remains held until this call succeeds.
      this.storage.save(risk);
    }

    input.onState?.('submitting');
    let order: Record<string, any> | null = null;
    // After a lost response, even a definitive rejection only applies to the retry.
    for (let firstAttempt = true; !order; firstAttempt = false) {
      this.storage.save(risk);
      try {
        order = await this.request('POST', ENERGY_PURCHASE_PATHS.buy, {
          body: signedRequest,
          signal: input.signal,
        });
      } catch (error) {
        const typed = error as EnergyPurchaseError;
        if (typed.isBusinessError) {
          if (typed.code === 'TX_ALREADY_CLAIMED') {
            risk.paymentConfirmed = true;
            this.storage.save(risk);
            typed.paymentRisk = publicPaymentRisk(risk);
          } else if (firstAttempt && isPreBroadcastRejection(typed)) {
            this.storage.remove(input.payerAddress, txId);
          } else {
            typed.paymentRisk = publicPaymentRisk(risk);
          }
          throw typed;
        }
        if (this.now() >= retryDeadline) {
          const lookup = await this.lookupTransaction(txId);
          if (['observed', 'included', 'solidified'].includes(lookup.status)) {
            if (lookup.status === 'solidified' && lookup.execution === 'failed') {
              this.storage.remove(input.payerAddress, txId);
              throw new EnergyPurchaseError(
                'PAYMENT_FAILED_ON_CHAIN',
                'The signed payment failed in a solidified block and was not accepted as payment.',
                { cause: typed, details: { txId, chainStatus: lookup.status, chainExecution: lookup.execution } },
              );
            }
            this.recordChainLookup(risk, lookup);
            if (lookup.execution === 'failed') {
              throw Object.assign(
                new EnergyPurchaseError(
                  'PAYMENT_RESULT_UNKNOWN',
                  'FullNode reports a failed execution, but the block is not solidified. Do not sign another payment yet.',
                  { cause: typed, details: { txId, chainStatus: lookup.status, chainExecution: lookup.execution } },
                ),
                { paymentRisk: publicPaymentRisk(risk) },
              );
            }
            return {
              ok: true,
              orderId: null,
              txHash: txId,
              state: 'pending',
              reconciliationRequired: true,
              observedOnChain: true,
              confirmedOnChain: lookup.status === 'solidified',
              chainStatus: lookup.status,
              chainExecution: lookup.execution,
            };
          }
          throw Object.assign(
            new EnergyPurchaseError(
              'PAYMENT_RESULT_UNKNOWN',
              'Payment result is unknown. Do not create another signed payment until this risk is reconciled.',
              { cause: typed },
            ),
            { paymentRisk: publicPaymentRisk(risk) },
          );
        }
        await this.sleep(this.paymentRetryIntervalMs);
        continue;
      }
      if (!order || typeof order !== 'object' || Array.isArray(order)) {
        throw Object.assign(
          new EnergyPurchaseError('INVALID_RESPONSE', 'Energy purchase response is missing an order payload.'),
          { paymentRisk: publicPaymentRisk(risk) },
        );
      }
    }

    const batch = order.batch && typeof order.batch === 'object' ? order.batch : undefined;
    const payment = order.payment && typeof order.payment === 'object' ? order.payment : undefined;
    const orderId = batch?.id ?? order.id;
    const accessToken = batch?.access_token ?? order.access_token;
    risk.recoveredOrder = order;
    risk.paymentConfirmed = true;
    this.storage.save(risk);
    if (!((typeof orderId === 'string' && orderId.trim()) || Number.isSafeInteger(orderId))) {
      throw Object.assign(
        new EnergyPurchaseError('INVALID_RESPONSE', 'Energy purchase response is missing an order id.'),
        { paymentRisk: publicPaymentRisk(risk) },
      );
    }
    const txHash = payment?.tx_hash || order.tx_id || order.payment_tx_id || txId;
    const acceptedState = batch?.state || order.state || 'pending';
    const canPoll = typeof accessToken === 'string' && accessToken.length > 0 &&
      !ENERGY_PURCHASE_TERMINAL_STATES.includes(acceptedState);
    if (canPoll) input.onState?.('delivering');
    const detail = canPoll ? await this.pollOrder(orderId, accessToken, input.signal) : null;
    const state = detail?.state || acceptedState;
    const reconciled = await this.resolveRiskFromHistory(risk, input.signal);
    if (state === 'failed' || state === 'expired') {
      throw new EnergyPurchaseError('DELIVERY_FAILED', 'Payment was accepted but energy delivery failed.', {
        details: { orderId, txHash, state, detail, reconciliationRequired: !reconciled },
      });
    }
    return {
      ok: true,
      orderId,
      txHash,
      state,
      detail,
      reconciliationRequired: !reconciled,
    };
  }
}
