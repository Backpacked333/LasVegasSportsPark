import type { Schema } from '@sportspark/api-client';

/** "Field 2, Example Park": where somebody's own work is, the field first (SPK-UX-007). */
export function placeOf(item: {
  activity: Pick<Schema<'WorkspaceAssignment'>['activity'], 'spaces'> & {
    facility?: { name: string } | null;
  };
}): string {
  return [...(item.activity.spaces ?? []), item.activity.facility?.name].filter(Boolean).join(', ');
}
