const { checkModel, checkAllModels, formatAlert } = require('../modelHealthService');

function mockList(ids, status = 200) {
  return jest.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    json: async () => ({ data: ids.map((id) => ({ id })) }),
  });
}

describe('modelHealthService', () => {
  const realFetch = global.fetch;
  const envBackup = { ...process.env };
  afterEach(() => {
    global.fetch = realFetch;
    process.env = { ...envBackup };
  });

  test('model id containing "/" is found in the list (not a false "retired")', async () => {
    global.fetch = mockList(['openai/gpt-oss-120b', 'whisper-large-v3-turbo']);
    const r = await checkModel({ provider: 'groq', apiKey: 'k', model: 'openai/gpt-oss-120b' });
    expect(r.status).toBe('ok');
    expect(global.fetch).toHaveBeenCalledWith('https://api.groq.com/openai/v1/models', expect.anything());
  });

  test('model absent from the list is reported missing', async () => {
    global.fetch = mockList(['openai/gpt-oss-120b']);
    const r = await checkModel({ provider: 'groq', apiKey: 'k', model: 'llama-3.3-70b-versatile' });
    expect(r.status).toBe('missing');
  });

  test('rejected key is an error, not missing', async () => {
    global.fetch = mockList([], 401);
    const r = await checkModel({ provider: 'groq', apiKey: 'bad', model: 'openai/gpt-oss-120b' });
    expect(r).toEqual({ status: 'error', detail: 'KEY REJECTED (401)' });
  });

  test('no key → no_key without calling the API', async () => {
    global.fetch = jest.fn();
    const r = await checkModel({ provider: 'openai', apiKey: undefined, model: 'gpt-4o-mini' });
    expect(r.status).toBe('no_key');
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('checkAllModels fetches each provider list once and flags only the retired guild model', async () => {
    delete process.env.SUMM_API_KEY; delete process.env.TRANS_API_KEY; delete process.env.STT_API_KEY;
    delete process.env.SUMM_MODEL; delete process.env.SUMM_PROVIDER;
    global.fetch = mockList(['openai/gpt-oss-120b', 'whisper-large-v3-turbo']);
    const results = await checkAllModels([
      { guild_id: 'g1', summ_api_key: 'k', trans_api_key: 'k', stt_api_key: 'k' },
      { guild_id: 'g2', summ_api_key: 'k', summ_model: 'llama-3.3-70b-versatile' },
    ]);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    const missing = results.filter((r) => r.status === 'missing');
    expect(missing).toEqual([expect.objectContaining({ guild: 'g2', service: 'summarization', model: 'llama-3.3-70b-versatile' })]);

    const alert = formatAlert(results, (id) => (id === 'g2' ? 'My Server' : id));
    expect(alert).toContain('My Server');
    expect(alert).toContain('llama-3.3-70b-versatile');
    expect(alert).toContain('console.groq.com/docs/deprecations');
  });

  test('formatAlert returns null when everything is ok or unchecked', () => {
    expect(formatAlert([{ status: 'ok' }, { status: 'no_key' }])).toBeNull();
  });
});
