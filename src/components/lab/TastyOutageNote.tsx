import { TASTY_STATUS_URL } from '@/lib/tasty/outage';

/** What a Tastytrade outage means for the reader; shared by the gamma banner and the flow panel. */
export function TastyOutageNote({ error }: { error: string | null | undefined }) {
  return (
    <>
      <span className="text-bear">{error}</span> This is not a problem with your login or this site. It reconnects by
      itself once Tastytrade is back; check{' '}
      <a href={TASTY_STATUS_URL} target="_blank" rel="noreferrer" className="underline">
        Tastytrade&rsquo;s status page
      </a>
      .
    </>
  );
}
