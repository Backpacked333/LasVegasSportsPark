import type { ChannelProviderPort, ChannelSendRequest, ChannelSendResult } from '../ports';

/**
 * One provider call with an end: at `limitMs` (MESSAGING_SEND_TIMEOUT_MS) the adapter is told to
 * stop and the outcome is `unknown`, whether or not it listens, so a hanging provider can hold
 * neither the batch nor the lease (§4.12). Called outside any transaction (§4.11).
 */
export async function handOver(
  provider: ChannelProviderPort,
  limitMs: number,
  request: ChannelSendRequest,
): Promise<ChannelSendResult> {
  const call = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeUp = new Promise<ChannelSendResult>((resolve) => {
    timer = setTimeout(() => {
      resolve({ outcome: 'unknown', error: `the provider did not answer within ${limitMs} ms` });
      call.abort();
    }, limitMs);
  });
  try {
    return await Promise.race([provider.send(request, call.signal), timeUp]);
  } catch (error) {
    return {
      outcome: 'unknown',
      error: `provider adapter failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}
