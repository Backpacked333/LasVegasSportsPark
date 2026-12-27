/**
 * The ways into the public schedule and standings, for Explore.
 */
import { useRouter } from 'expo-router';
import { View } from 'react-native';
import { Button } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { Text } from '../../ui/Text';
import { makeStyles, spacing } from '../../ui/theme';
import { useApiQuery } from '../../api/useApiQuery';
import { useApp } from '../../providers/AppProviders';

export const publicRoutes = {
  schedule: '/public/schedule',
  standings: '/public/standings',
} as const;

export const REFRESH_MS = 60_000;

export function useSlug(): string | null {
  return useApp().services.config.organizationSlug ?? null;
}

export function useDirectory(slug: string | null) {
  return useApiQuery({
    path: '/public/{organization}/directory',
    request: { path: { organization: slug ?? '' } },
    enabled: slug !== null,
    staleTime: REFRESH_MS,
  });
}

/**
 * The signed-out Discover screen's way in: shown only when the organization has something
 * public, so a visitor is never sent to an empty page.
 */
export function PublicLinks() {
  const styles = useStyles();
  const router = useRouter();
  const slug = useSlug();
  const directory = useDirectory(slug);
  const data = directory.data;
  if (!data || (data.schedules.length === 0 && data.competitions.length === 0)) return null;
  return (
    <Card testID="public-links" style={styles.links}>
      <Text variant="body">{`See what is on at ${data.organizationName} without signing in.`}</Text>
      <View style={styles.buttons}>
        {data.schedules.length > 0 ? (
          <Button
            label="Today's schedule"
            variant="secondary"
            onPress={() => router.push(publicRoutes.schedule)}
            accessibilityHint="Shows today's schedule by field and time"
          />
        ) : null}
        {data.competitions.length > 0 ? (
          <Button
            label="League standings"
            variant="secondary"
            onPress={() => router.push(publicRoutes.standings)}
            accessibilityHint="Shows the standings of public leagues and tournaments"
          />
        ) : null}
      </View>
    </Card>
  );
}

const useStyles = makeStyles(() => ({
  links: { gap: spacing.md },
  buttons: { gap: spacing.sm },
}));
