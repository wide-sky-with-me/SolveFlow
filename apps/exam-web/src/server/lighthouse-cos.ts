// Decision: .agents/notes/implemented/storage/2026-12-01-lighthouse-cos-media.md
import { z } from 'zod';
import { imageStream } from './image-stream.js';
import type { ExamStorage } from './storage.js';

export const LighthouseCosConfigSchema = z.strictObject({
    type: z.literal('lighthouse-cos'),
    bucket: z.string().max(63).regex(/^[a-z0-9][a-z0-9-]*-[0-9]+$/),
    region: z.string().max(40).regex(/^[a-z]+(?:-[a-z0-9]+)+$/),
    prefix: z.string().max(255).regex(/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/),
});

export class LighthouseCosStorage implements ExamStorage {
    private readonly base: string;
    private readonly closed = new AbortController();

    constructor(config: z.infer<typeof LighthouseCosConfigSchema>) {
        this.base = `https://${config.bucket}.cos.${config.region}.myqcloud.com/${config.prefix}/`;
    }

    private objectUrl(key: string) {
        if (!/^[a-f0-9-]+\/[a-f0-9-]+\.jpg$/.test(key)) throw new Error('INVALID_OBJECT_KEY');
        return this.base + key;
    }

    private signal(caller?: AbortSignal) {
        return AbortSignal.any([this.closed.signal, AbortSignal.timeout(30000), ...(caller ? [caller] : [])]);
    }

    async verifyAccess() {
        const response = await fetch(this.base + '.solveflow-storage-v1', { method: 'HEAD', redirect: 'error', signal: this.signal() });
        if (response.status !== 200 || response.headers.get('x-cos-meta-solveflow-store') !== 'exam-media-v1') {
            throw new Error('LIGHTHOUSE_COS_PREFIX_UNAVAILABLE');
        }
    }

    async put(key: string, data: Uint8Array) {
        const response = await fetch(this.objectUrl(key), {
            method: 'PUT', body: Buffer.from(data), redirect: 'error', signal: this.signal(),
            headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, no-store' },
        });
        await response.body?.cancel();
        if (!response.ok) throw new Error(`COS_WRITE_FAILED_${response.status}`);
    }

    async stream(key: string, caller?: AbortSignal) {
        const signal = this.signal(caller);
        const response = await fetch(this.objectUrl(key), { redirect: 'error', signal });
        if (response.status !== 200 || !response.body) {
            await response.body?.cancel();
            throw new Error(`COS_READ_FAILED_${response.status}`);
        }
        return imageStream(response.body, signal);
    }

    async get(key: string, caller?: AbortSignal) {
        return new Uint8Array(await new Response(await this.stream(key, caller)).arrayBuffer());
    }

    async remove(key: string) {
        const response = await fetch(this.objectUrl(key), { method: 'DELETE', redirect: 'error', signal: this.signal() });
        await response.body?.cancel();
        if (!response.ok && response.status !== 404) throw new Error(`COS_DELETE_FAILED_${response.status}`);
    }

    close() { this.closed.abort(); }
}
