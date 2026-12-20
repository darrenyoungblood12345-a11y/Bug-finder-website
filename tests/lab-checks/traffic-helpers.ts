import type { TrafficWriter, WriteRequest } from '../../src/lab/traffic.ts';

export interface FakeWriterCall {
  model: string;
  userType: string;
  inputLabel: string;
  field: string;
}

/** Writers that answer instantly with made-up text, recording what they were asked. */
export function fakeWriters(
  names: string[] = ['example-model-a', 'example-model-b'],
  reply: (request: WriteRequest, model: string) => string | Promise<string> = (r, model) => `${r.userType.title} text for ${r.field} from ${model}`,
): { writers: TrafficWriter[]; calls: FakeWriterCall[] } {
  const calls: FakeWriterCall[] = [];
  const writers = names.map((model) => ({
    model,
    async write(request: WriteRequest) {
      calls.push({ model, userType: request.userType.id, inputLabel: request.inputLabel, field: request.field });
      return reply(request, model);
    },
  }));
  return { writers, calls };
}
