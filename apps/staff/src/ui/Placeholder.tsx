/**
 * Marks a part of the shell not built yet, so it is never mistaken for a SPK-UX-008 empty state.
 * The inventory ids stay on the element for the people building it (`data-screen-ids`), never as
 * text for the people using it (tour issue 4).
 */
export function Placeholder({
  screenIds,
  title,
  purpose,
}: {
  screenIds: string;
  title: string;
  purpose: string;
}) {
  return (
    <section
      className="placeholder"
      aria-label={`${title}: not built yet`}
      data-screen-ids={screenIds}
    >
      <h3>{title}</h3>
      <p>{purpose}</p>
      <p className="caption">Not built yet.</p>
    </section>
  );
}
