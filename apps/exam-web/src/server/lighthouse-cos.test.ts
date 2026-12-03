import { afterEach, expect, it, vi } from 'vitest';
import { LighthouseCosStorage } from './lighthouse-cos.js';

const config = { type: 'lighthouse-cos', bucket: 'exam-1234567890', region: 'ap-shanghai', prefix: 'app/media' } as const;
const key = 'a1/b2.jpg';
const url = 'https://exam-1234567890.cos.ap-shanghai.myqcloud.com/app/media/';
afterEach(() => vi.unstubAllGlobals());

it('checks the provisioned prefix, writes private images, reads and removes the same key', async () => {
    const storage = new LighthouseCosStorage(config);
    const fetcher = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(null, { headers: { 'x-cos-meta-solveflow-store': 'exam-media-v1' } }))
        .mockResolvedValueOnce(new Response(null))
        .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3])))
        .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetcher);
    await storage.verifyAccess();
    await storage.put(key, Uint8Array.of(1, 2, 3));
    expect(await storage.get(key)).toEqual(Uint8Array.of(1, 2, 3));
    await storage.remove(key);
    expect(fetcher.mock.calls.map(([address, init]) => [address, init?.method ?? 'GET', init?.redirect])).toEqual([
        [url + '.solveflow-storage-v1', 'HEAD', 'error'], [url + key, 'PUT', 'error'],
        [url + key, 'GET', 'error'], [url + key, 'DELETE', 'error'],
    ]);
    expect(fetcher.mock.calls[1]?.[1]?.headers).toMatchObject({ 'Cache-Control': 'private, no-store' });
    storage.close();
});

it('rejects a missing marker, denied writes, partial reads and keys outside the media prefix', async () => {
    const storage = new LighthouseCosStorage(config);
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response())
        .mockResolvedValueOnce(new Response(null, { status: 403 }))
        .mockResolvedValueOnce(new Response('partial', { status: 206 }))
        .mockResolvedValueOnce(new Response(null, { status: 403 }))
        .mockResolvedValueOnce(new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', fetcher);
    await expect(storage.verifyAccess()).rejects.toThrow('LIGHTHOUSE_COS_PREFIX_UNAVAILABLE');
    await expect(storage.put(key, Uint8Array.of(1))).rejects.toThrow('COS_WRITE_FAILED_403');
    await expect(storage.get(key)).rejects.toThrow('COS_READ_FAILED_206');
    await expect(storage.remove(key)).rejects.toThrow('COS_DELETE_FAILED_403');
    await storage.remove(key);
    await expect(storage.get('../backups/file.tar')).rejects.toThrow('INVALID_OBJECT_KEY');
    expect(fetcher).toHaveBeenCalledTimes(5);
    storage.close();
});
