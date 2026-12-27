// Pure per-field action resolver. No image or DOM access.
import type { Action, Field, FieldActions, FieldMap } from '../types';
import { FIELDS } from '../types';

/**
 * Normalize a display string for equality checks.
 * Trim, collapse whitespace, lowercase, strip degree / minute / second marks and ±.
 */
export function norm(s: string | undefined | null): string {
  if (s == null) return '';
  return String(s)
    .replace(/[°'"±]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export interface ReconcileOptions {
  /** Phone-storage photo: differing fields stay untouched. */
  phoneStorage?: boolean;
  /** No Excel row matched this photo. */
  unmatched?: boolean;
  /** Per-field unparseable value flags (per-field issue-preserved). */
  unparseable?: Partial<Record<Field, boolean>>;
  /** Per-field "no confident token locatable" flags for surgical mode. */
  noConfidentToken?: Partial<Record<Field, boolean>>;
}

export type ReconcileFn = (
  before: FieldMap,
  excel: FieldMap,
  opts?: ReconcileOptions,
) => FieldActions;

/**
 * Core contract:
 *  - blank/absent Excel cell  -> missing-in-excel
 *  - norm(excel) === norm(before) -> matched-unchanged
 *  - phone storage, unmatched row, unparseable, or no confident token -> issue-preserved
 *  - otherwise -> update (Excel .w display text carried verbatim)
 */
export const reconcile: ReconcileFn = (before, excel, opts = {}) => {
  const out = {} as FieldActions;
  for (const f of FIELDS) {
    const raw = excel[f];
    if (raw == null || String(raw).trim() === '') {
      out[f] = 'missing-in-excel';
      continue;
    }
    if (norm(raw) === norm(before[f])) {
      out[f] = 'matched-unchanged';
      continue;
    }
    if (
      opts.phoneStorage ||
      opts.unmatched ||
      opts.unparseable?.[f] ||
      opts.noConfidentToken?.[f]
    ) {
      out[f] = 'issue-preserved';
      continue;
    }
    out[f] = 'update';
  }
  return out;
};

/** Fields whose action is `update`, in canonical order. */
export function updatedFields(actions: FieldActions): Field[] {
  return FIELDS.filter((f) => actions[f] === 'update');
}

/** Fields that are not updated (matched, missing or preserved). */
export function untouchedFields(actions: FieldActions): Field[] {
  return FIELDS.filter((f) => actions[f] !== 'update');
}

/** True when there is nothing to change (no update action). */
export function hasNoUpdates(actions: FieldActions): boolean {
  return FIELDS.every((f) => actions[f] !== 'update');
}

/** Compose the final field map an update render should show. */
export function buildFinalFields(
  before: FieldMap,
  excel: FieldMap,
  actions: FieldActions,
): FieldMap {
  const out: FieldMap = {};
  for (const f of FIELDS) {
    if (actions[f] === 'update') {
      out[f] = excel[f] ? String(excel[f]) : undefined;
    } else if (before[f] != null) {
      out[f] = before[f];
    }
  }
  // Keep excel values that exist even where untouched, so the editor shows them.
  for (const f of FIELDS) {
    if (out[f] == null && excel[f] != null && String(excel[f]).trim() !== '') {
      out[f] = excel[f];
    }
  }
  return out;
}

/** Diff state used by gallery rows. */
export function diffState(action: Action): 'updated' | 'unchanged' | 'kept' | 'kept (blank)' {
  switch (action) {
    case 'update':
      return 'updated';
    case 'matched-unchanged':
      return 'unchanged';
    case 'missing-in-excel':
      return 'kept (blank)';
    default:
      return 'kept';
  }
}

/**
 * Decide whether the original bytes can be returned by reference.
 * Zero update actions and no duplicate/removal box -> untouched photo.
 */
export function shouldReturnOriginal(
  actions: FieldActions,
  hasRemovalBox: boolean,
  keepOriginal: boolean,
): boolean {
  if (keepOriginal) return true;
  if (hasRemovalBox) return false;
  return hasNoUpdates(actions);
}

/** Return the same Uint8Array reference when nothing changed. */
export function passthroughIfUntouched(
  original: Uint8Array,
  actions: FieldActions,
  hasRemovalBox: boolean,
  keepOriginal: boolean,
): Uint8Array {
  if (shouldReturnOriginal(actions, hasRemovalBox, keepOriginal)) return original;
  return original.slice();
}
