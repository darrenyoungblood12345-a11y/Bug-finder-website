/** Operator-invoked check of the configured traffic writers. */
import { loadModelConfig, loadTrafficConfig } from '../config.ts';
import { cleanWriting, createTrafficWriters, USER_TYPES } from './traffic.ts';

async function main(): Promise<number> {
  let model: ReturnType<typeof loadModelConfig>;
  let traffic: ReturnType<typeof loadTrafficConfig>;
  try {
    model = loadModelConfig(process.env);
    traffic = loadTrafficConfig(process.env, model);
  } catch {
    // Configuration errors may contain operator-supplied values; never echo them.
    console.error('Traffic preflight: invalid configuration. Check MODEL_* and TRAFFIC_MODELS.');
    return 1;
  }
  if (!model.baseUrl || traffic.models.length === 0) {
    console.error('Traffic preflight: MODEL_BASE_URL and TRAFFIC_MODELS are required.');
    return 1;
  }
  const endpoint = new URL(model.baseUrl);
  if (endpoint.protocol === 'http:' && (model.apiKey || endpoint.username || endpoint.password)) {
    console.error('Warning: HTTP does not provide TLS; protect credentials in transit.');
  }

  const writers = createTrafficWriters(model, traffic.models);
  let allOk = true;
  // The real traffic writer sends requests serially; do the same to avoid loading the model server.
  for (const [index, writer] of writers.entries()) {
    const started = performance.now();
    const signal = AbortSignal.timeout(model.timeoutMs);
    let status = 'error';
    console.log(`Model ${index + 1}: checking`);
    try {
      const reply = await writer.write({ userType: USER_TYPES[0]!, inputLabel: 'Example form', field: 'message', signal });
      status = cleanWriting(reply) ? 'ok' : 'empty';
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (signal.aborted || message === 'The local model did not answer in time') status = 'timeout';
      else if (message === 'The local model could not be reached') status = 'unreachable';
      else if (message === "The local model's reply could not be read") status = 'invalid-response';
      else {
        const code = /^The local model answered with status (\d{3})$/.exec(message)?.[1];
        status = code ? `http-${code}` : 'error';
      }
    }
    console.log(`Model ${index + 1}: ${status} (${Math.round(performance.now() - started)} ms)`);
    if (status !== 'ok') allOk = false;
  }
  return allOk ? 0 : 1;
}

main().then((code) => { process.exitCode = code; }).catch(() => {
  console.error('Traffic preflight: error.');
  process.exitCode = 1;
});
