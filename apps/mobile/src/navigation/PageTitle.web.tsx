/**
 * Names the browser's tab after the screen (WCAG 2.2 criterion 2.4.2, SPK-UX-009), which is also what
 * a bookmark and the browser's history show. Metro picks this file on the web only.
 */
import { useNavigationContainerRef } from 'expo-router';
import { useEffect } from 'react';
import { pageTitle } from './page-title';

export function PageTitle() {
  const navigation = useNavigationContainerRef();
  useEffect(() => {
    const show = (options: { title?: unknown } | undefined) => {
      document.title = pageTitle(options?.title);
    };
    const showCurrent = () => show(navigation.getCurrentOptions());
    if (navigation.isReady()) showCurrent();
    const stops = [
      navigation.addListener('state', showCurrent),
      // The event's own options: a screen just opened is not yet among the current ones.
      navigation.addListener('options', (event) => show(event.data.options)),
    ];
    return () => stops.forEach((stop) => stop());
  }, [navigation]);
  return null;
}
