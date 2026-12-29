jest.mock('dns', () => ({ promises: { lookup: jest.fn() } }));

const dns = require('dns').promises;
const { safeEqual, escapeHtml, isPrivateIp, checkBaseUrlSync, validateBaseUrl, RateLimiter } = require('../security');

describe('safeEqual', () => {
  it('compares strings', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
  });

  it('rejects non-strings', () => {
    expect(safeEqual('abc', null)).toBe(false);
    expect(safeEqual(undefined, undefined)).toBe(false);
  });
});

describe('escapeHtml', () => {
  it('escapes markup characters', () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
  });
});

describe('isPrivateIp', () => {
  it.each(['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1'])(
    '%s is private', (ip) => expect(isPrivateIp(ip)).toBe(true));

  it.each(['8.8.8.8', '1.1.1.1', '172.32.0.1', '2606:4700::1111'])(
    '%s is public', (ip) => expect(isPrivateIp(ip)).toBe(false));
});

describe('checkBaseUrlSync', () => {
  afterEach(() => { delete process.env.ALLOW_PRIVATE_BASE_URLS; });

  it('accepts public https URLs', () => {
    expect(checkBaseUrlSync('https://api.together.xyz/v1')).toBeNull();
  });

  it.each([
    'http://api.example.com/v1',
    'https://localhost:11434/v1',
    'https://169.254.169.254/latest',
    'https://[::1]/v1',
    'https://metadata.google.internal/',
    'https://user:pass@api.example.com/',
    'not a url',
    'file:///etc/passwd',
  ])('rejects %s', (url) => {
    expect(checkBaseUrlSync(url)).toEqual(expect.any(String));
  });

  it('allows private http URLs when ALLOW_PRIVATE_BASE_URLS=true', () => {
    process.env.ALLOW_PRIVATE_BASE_URLS = 'true';
    expect(checkBaseUrlSync('http://localhost:11434/v1')).toBeNull();
    expect(checkBaseUrlSync('file:///etc/passwd')).toEqual(expect.any(String));
  });
});

describe('validateBaseUrl', () => {
  it('rejects hostnames that resolve to private addresses', async () => {
    dns.lookup.mockResolvedValue([{ address: '10.0.0.5', family: 4 }]);
    expect(await validateBaseUrl('https://sneaky.example.com/v1')).toMatch(/private/);
  });

  it('accepts hostnames that resolve to public addresses', async () => {
    dns.lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    expect(await validateBaseUrl('https://api.example.com/v1')).toBeNull();
  });

  it('rejects unresolvable hosts', async () => {
    dns.lookup.mockRejectedValue(new Error('ENOTFOUND'));
    expect(await validateBaseUrl('https://nope.invalid/v1')).toMatch(/resolved/);
  });
});

describe('RateLimiter', () => {
  it('allows up to max requests per window per key', () => {
    const rl = new RateLimiter({ windowMs: 60_000, max: 2 });
    expect(rl.allow('a')).toBe(true);
    expect(rl.allow('a')).toBe(true);
    expect(rl.allow('a')).toBe(false);
    expect(rl.allow('b')).toBe(true);
  });

  it('resets after the window', () => {
    const rl = new RateLimiter({ windowMs: 1000, max: 1 });
    const now = jest.spyOn(Date, 'now').mockReturnValue(0);
    expect(rl.allow('a')).toBe(true);
    expect(rl.allow('a')).toBe(false);
    now.mockReturnValue(1001);
    expect(rl.allow('a')).toBe(true);
    now.mockRestore();
  });
});
