import { describe, expect, it } from 'vitest';
import { ConfigError, loadAppConfig, loadWorkerConfig } from '../../src/config.ts';

const MODEL_SERVER = { MODEL_BASE_URL: 'http://models.example.com/v1', MODEL_NAME: 'example-default' };
const WORKER = { LAB_SHARED_SECRET: 'example-shared-secret-not-real-0000000000', ...MODEL_SERVER };

describe('TRAFFIC_MODELS', () => {
  it('is empty unless set', () => {
    expect(loadAppConfig({}).traffic).toEqual({ models: [] });
    expect(loadAppConfig({ TRAFFIC_MODELS: ' , ' }).traffic).toEqual({ models: [] });
  });

  it('lists model names on the one model server, for the website and the worker', () => {
    const env = { ...MODEL_SERVER, TRAFFIC_MODELS: ' example-small:3b , example/large@q4, example-mid ' };
    expect(loadAppConfig(env).traffic.models).toEqual(['example-small:3b', 'example/large@q4', 'example-mid']);
    expect(loadWorkerConfig({ ...WORKER, TRAFFIC_MODELS: 'a-model,b-model' }).traffic.models).toEqual(['a-model', 'b-model']);
  });

  it('needs MODEL_BASE_URL', () => {
    expect(() => loadAppConfig({ TRAFFIC_MODELS: 'example-small' })).toThrow(/TRAFFIC_MODELS needs MODEL_BASE_URL/);
    expect(() => loadWorkerConfig({ LAB_SHARED_SECRET: WORKER.LAB_SHARED_SECRET, TRAFFIC_MODELS: 'example-small' })).toThrow(ConfigError);
  });

  it.each([
    ['too many', 'a,b,c,d,e,f,g'],
    ['a repeat', 'a,b,a'],
    ['a space in a name', 'good,bad name'],
    ['a name starting with a symbol', '-flag'],
  ])('refuses %s', (_, value) => {
    expect(() => loadAppConfig({ ...MODEL_SERVER, TRAFFIC_MODELS: value })).toThrow(ConfigError);
  });
});
