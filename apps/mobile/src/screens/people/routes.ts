/**
 * The addresses of a person’s own pages.
 */
import { type Href } from 'expo-router';

/** People routes of the redesign (opaque ids only, §4.14). */
export const peopleRoutes = {
  profile: (personId: string) => ({ pathname: '/people/[id]', params: { id: personId } }) as Href,
  careNotes: (personId: string) =>
    ({ pathname: '/people/[id]/care-notes', params: { id: personId } }) as Href,
  add: () => '/people/new' as Href,
};
